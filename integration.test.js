// Integration tests: the real D-Bus client library and the unmodified
// scanner.js / index.js, talking over a socket to fake-bluez.js, a stand-in
// for dbus-daemon + bluetoothd that speaks the real wire protocol.
//
// Covers what scanner.test.js's object-level fake can't: the library's
// transport, handshake, marshalling (a{qv} manufacturer data) and
// introspection XML parsing, on whatever Node version runs the tests, plus
// recovery from real connection loss. It is still not BlueZ: bluetoothd's
// own behaviour needs the on-device checks in README.md.
//
// Run with: node integration.test.js

'use strict'

const assert = require('node:assert/strict')
const { FakeBluez, devicePath } = require('./fake-bluez')
const { BluezScanner } = require('./scanner')
const { decode, RUUVI_MANUFACTURER_ID: RUUVI } = require('./decoder')
const createPlugin = require('./index')

const TAG = 'C2:64:6B:F3:E6:EB'
const TAG_ID = 'c2646bf3e6eb'
// Real RAWv2 frame from this tag: 14.895 °C, 63.605 %, 102037 Pa,
// accel (964, 204, -32) mg, 2.911 V.
const FRAME = Buffer.from('050ba36362cb4503c400ccffe0a3f678a39dc2646bf3e6eb', 'hex')
const ruuviAd = (payload = FRAME, rssi = -55) => ({ rssi, manufacturerData: { [RUUVI]: payload } })

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function waitFor(predicate, what, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await sleep(10)
  }
}

// Let in-flight messages cross the socket and be dispatched.
const settle = () => sleep(50)

function quietLogger() {
  const log = { debug: [], info: [], error: [] }
  return {
    log,
    logger: {
      debug: (m) => log.debug.push(m),
      info: (m) => log.info.push(m),
      error: (m) => log.error.push(m),
    },
  }
}

// A FakeBluez on a free port, with the system bus address pointed at it.
async function fakeBluez(opts) {
  const fake = await new FakeBluez(opts).listen()
  process.env.DBUS_SYSTEM_BUS_ADDRESS = fake.address
  return fake
}

async function startedScanner(fakeOpts) {
  const fake = await fakeBluez(fakeOpts)
  const { log, logger } = quietLogger()
  const scanner = new BluezScanner({ manufacturerId: RUUVI, logger })
  const adverts = []
  scanner.on('advertisement', (a) => adverts.push(a))
  await scanner.start()
  return { fake, scanner, adverts, log }
}

const tests = []
const t = (name, fn) => tests.push({ name, fn })
const cleanups = []
const finallyDo = (fn) => cleanups.push(fn)

// --- scanner over the wire ---

t('start: LE discovery with DuplicateData, one PropertiesChanged rule', async () => {
  const { fake, scanner } = await startedScanner()
  finallyDo(() => fake.close())
  assert.equal(fake.discoveryFilter.Transport.value, 'le')
  assert.equal(fake.discoveryFilter.DuplicateData.value, true)
  assert.equal(fake.discovering, true)
  const propsRules = fake.matchRules.filter((r) => r.includes("member='PropertiesChanged'"))
  assert.equal(propsRules.length, 1)
  assert.match(propsRules[0], /path_namespace='\/org\/bluez'/)
  await scanner.stop()
})

t('advertisement: manufacturer data arrives as a Buffer and decodes', async () => {
  const { fake, scanner, adverts } = await startedScanner({ devices: [{ address: TAG, rssi: -60 }] })
  finallyDo(() => fake.close())
  fake.advertise(TAG, ruuviAd())
  await waitFor(() => adverts.length === 1, 'advertisement')
  const a = adverts[0]
  assert.equal(a.address, TAG)
  assert.equal(a.rssi, -55)
  assert.ok(Buffer.isBuffer(a.manufacturerData))
  assert.deepEqual(a.manufacturerData, FRAME)
  const d = decode(a.manufacturerData)
  assert.equal(d.temperature, 14.895)
  assert.equal(d.pressure, 102037)
  await scanner.stop()
})

t('other manufacturers, RSSI-only updates and unknown devices are ignored', async () => {
  const { fake, scanner, adverts } = await startedScanner({ devices: [{ address: TAG, rssi: -60 }] })
  finallyDo(() => fake.close())
  fake.advertise(TAG, { rssi: -50, manufacturerData: { 0x004c: Buffer.from([2, 21, 0, 1]) } }) // Apple iBeacon
  fake.advertise(TAG, { rssi: -51 })
  fake.advertise('AA:BB:CC:DD:EE:FF', ruuviAd()) // no InterfacesAdded seen for it
  await settle()
  assert.equal(adverts.length, 0)
  assert.equal(scanner.devices.get(devicePath(TAG)).rssi, -51)
  await scanner.stop()
})

t('devices added at runtime are reported; removed devices are not', async () => {
  const { fake, scanner, adverts } = await startedScanner()
  finallyDo(() => fake.close())
  fake.addDevice({ address: TAG, rssi: -70 })
  await settle()
  fake.advertise(TAG, ruuviAd())
  await waitFor(() => adverts.length === 1, 'advertisement from added device')
  fake.removeDevice(TAG)
  await settle()
  fake.advertise(TAG, ruuviAd())
  await settle()
  assert.equal(adverts.length, 1)
  assert.equal(scanner.devices.size, 0)
  await scanner.stop()
})

t('BlueZ device churn adds no match rules on the bus', async () => {
  const { fake, scanner } = await startedScanner()
  finallyDo(() => fake.close())
  const rulesBefore = fake.matchRules.length
  const addMatchBefore = fake.callsTo('AddMatch').length
  for (let i = 0; i < 200; i++) {
    fake.addDevice({ address: TAG, rssi: -70 })
    fake.removeDevice(TAG)
  }
  await settle()
  assert.equal(fake.callsTo('AddMatch').length, addMatchBefore)
  assert.equal(fake.matchRules.length, rulesBefore)
  await scanner.stop()
})

t('adapter availability: an unpowered adapter is powered on', async () => {
  const { fake, scanner } = await startedScanner({ powered: false })
  finallyDo(() => fake.close())
  assert.equal(fake.powered, true)
  assert.equal(fake.callsTo('Set').length, 1)
  await scanner.stop()
})

t('adapter availability: no adapter rejects start() and releases the connection', async () => {
  const fake = await fakeBluez({ adapter: false })
  finallyDo(() => fake.close())
  const scanner = new BluezScanner({ manufacturerId: RUUVI, logger: quietLogger().logger })
  await assert.rejects(scanner.start(), /No BlueZ adapter found/)
  await waitFor(() => fake.clients.size === 0, 'connection closed')
  await scanner.stop()
})

t('adapter availability: bluetoothd not running rejects start()', async () => {
  const fake = await fakeBluez({ bluez: false })
  finallyDo(() => fake.close())
  const scanner = new BluezScanner({ manufacturerId: RUUVI, logger: quietLogger().logger })
  await assert.rejects(scanner.start(), /org\.bluez/)
  await scanner.stop()
})

t('no D-Bus socket: start() rejects instead of hanging', async () => {
  const fake = await fakeBluez()
  await fake.close() // nothing listens on the address any more
  const scanner = new BluezScanner({ manufacturerId: RUUVI, logger: quietLogger().logger })
  await assert.rejects(scanner.start(), /ECONNREFUSED/)
  assert.equal(scanner.reconnecting, false)
  await scanner.stop()
})

t('discovery already started by another client is not an error', async () => {
  const { fake, scanner } = await startedScanner({ startDiscoveryError: 'org.bluez.Error.InProgress' })
  finallyDo(() => fake.close())
  assert.equal(scanner.established, true)
  await scanner.stop()
})

t('recovery: connection reset reconnects and data resumes', async () => {
  const { fake, scanner, adverts, log } = await startedScanner({ devices: [{ address: TAG }] })
  finallyDo(() => fake.close())
  fake.dropClients({ reset: true })
  await waitFor(() => fake.connections === 2 && scanner.established, 'reconnect', 5000)
  assert.match(log.error.join('\n'), /dbus error/)
  assert.match(log.info.join('\n'), /reconnected to BlueZ/)
  assert.equal(fake.discovering, true)
  fake.advertise(TAG, ruuviAd())
  await waitFor(() => adverts.length === 1, 'advertisement after reconnect')
  await scanner.stop()
})

t('recovery: clean close is caught by the liveness watchdog', async () => {
  const { fake, scanner, adverts } = await startedScanner({ devices: [{ address: TAG }] })
  finallyDo(() => fake.close())
  fake.dropClients({ reset: false }) // dbus-next reports no error for this
  await settle()
  assert.equal(scanner.reconnecting, false)
  scanner._onLivenessTimeout() // what the 60 s timer does
  await waitFor(() => fake.connections === 2 && scanner.established, 'reconnect', 8000)
  fake.advertise(TAG, ruuviAd())
  await waitFor(() => adverts.length === 1, 'advertisement after reconnect')
  await scanner.stop()
})

t('recovery: retries with backoff while bluetoothd is down', async () => {
  const { fake, scanner, log } = await startedScanner()
  finallyDo(() => fake.close())
  fake.bluez = false
  fake.dropClients({ reset: true })
  await waitFor(() => log.error.some((m) => /reconnect failed/.test(m)), 'failed reconnect', 5000)
  assert.equal(scanner.established, false)
  assert.equal(scanner.reconnectDelay, 2000)
  fake.bluez = true
  await waitFor(() => scanner.established, 'reconnect after bluetoothd is back', 5000)
  assert.equal(scanner.reconnecting, false)
  await scanner.stop()
})

t('stop: stops discovery, closes the connection, leaves no timers', async () => {
  const { fake, scanner } = await startedScanner({ devices: [{ address: TAG }] })
  finallyDo(() => fake.close())
  fake.advertise(TAG, ruuviAd()) // arms the liveness timer
  await settle()
  assert.notEqual(scanner.livenessTimer, null)
  await scanner.stop()
  assert.equal(fake.callsTo('StopDiscovery').length, 1)
  assert.equal(fake.discovering, false)
  await waitFor(() => fake.clients.size === 0, 'connection closed')
  assert.equal(scanner.livenessTimer, null)
  assert.equal(scanner.reconnectTimer, null)
  assert.equal(scanner.bus, null)
})

// --- plugin (index.js) over the wire ---

function fakeApp() {
  const app = { deltas: [], statuses: [], errors: [], logged: [] }
  app.handleMessage = (id, delta) => app.deltas.push({ id, delta })
  app.setPluginStatus = (m) => app.statuses.push(m)
  app.setPluginError = (m) => app.errors.push(m)
  app.debug = () => {}
  app.error = (m) => app.logged.push(m)
  return app
}

const valueDeltas = (app) => app.deltas.filter((d) => d.delta.updates[0].values)
const metaDeltas = (app) => app.deltas.filter((d) => d.delta.updates[0].meta)
const valueOf = (delta, path) => {
  const v = delta.updates[0].values.find((x) => x.path === path)
  return v && v.value
}

t('plugin: a new tag is registered disabled and publishes nothing', async () => {
  const fake = await fakeBluez({ devices: [{ address: TAG }] })
  finallyDo(() => fake.close())
  const app = fakeApp()
  const plugin = createPlugin(app)
  await plugin.start({})
  assert.equal(app.statuses.at(-1), 'scanning')
  fake.advertise(TAG, ruuviAd())
  await waitFor(() => plugin.schema().properties[TAG_ID], 'tag in schema')
  assert.equal(app.deltas.length, 0)
  await plugin.stop()
})

t('plugin: an enabled tag publishes meta, then values with unchanged paths and units', async () => {
  const fake = await fakeBluez({ devices: [{ address: TAG }] })
  finallyDo(() => fake.close())
  const app = fakeApp()
  const plugin = createPlugin(app)
  await plugin.start({ [TAG_ID]: { enabled: true, name: 'salon', location: 'inside.salon' } })
  fake.advertise(TAG, ruuviAd(FRAME, -55))
  await waitFor(() => valueDeltas(app).length === 1, 'values delta')

  assert.ok(app.deltas[0].delta.updates[0].meta, 'meta is sent before values')
  assert.equal(metaDeltas(app).length, 1)
  const { id, delta } = valueDeltas(app)[0]
  assert.equal(id, 'signalk-ruuvitag-bluez')
  assert.equal(delta.updates[0].$source, 'signalk-ruuvitag-bluez.salon')
  assert.equal(valueOf(delta, 'environment.inside.salon.temperature'), 288.045) // K
  assert.equal(valueOf(delta, 'environment.inside.salon.relativeHumidity'), 0.63605) // ratio
  assert.equal(valueOf(delta, 'environment.inside.salon.pressure'), 102037) // Pa
  assert.equal(valueOf(delta, 'environment.inside.salon.accelerationX'), 0.964) // g
  assert.equal(valueOf(delta, 'environment.inside.salon.rssi'), -55) // dBm
  assert.equal(valueOf(delta, 'electrical.batteries.salon.voltage'), 2.911) // V

  fake.advertise(TAG, ruuviAd(FRAME, -56))
  await waitFor(() => valueDeltas(app).length === 2, 'second values delta')
  assert.equal(metaDeltas(app).length, 1, 'meta is sent once')
  await plugin.stop()
})

t('plugin: malformed advertisements are dropped without breaking the stream', async () => {
  const fake = await fakeBluez({ devices: [{ address: TAG }] })
  finallyDo(() => fake.close())
  const app = fakeApp()
  const plugin = createPlugin(app)
  await plugin.start({ [TAG_ID]: { enabled: true, name: 'salon', location: 'inside.salon' } })
  for (const bad of [
    Buffer.from('99aabbccdd', 'hex'), // unknown data format
    FRAME.subarray(0, 10), // truncated RAWv2
    Buffer.from('03641a', 'hex'), // truncated RAWv1
    Buffer.alloc(0), // empty payload
  ]) {
    fake.advertise(TAG, ruuviAd(bad))
  }
  await settle()
  assert.equal(app.deltas.length, 0)
  assert.equal(app.errors.length, 0)
  fake.advertise(TAG, ruuviAd())
  await waitFor(() => valueDeltas(app).length === 1, 'valid delta after malformed ones')
  await plugin.stop()
})

t('plugin: start failure is reported to Signal K and rethrown', async () => {
  const fake = await fakeBluez({ adapter: false })
  finallyDo(() => fake.close())
  const app = fakeApp()
  const plugin = createPlugin(app)
  await assert.rejects(plugin.start({}), /No BlueZ adapter found/)
  assert.match(app.errors.join('\n'), /No BlueZ adapter found/)
  await plugin.stop()
  assert.equal(app.statuses.at(-1), 'stopped')
})

t('plugin: stop/start (config save) gives one stream and re-sends meta', async () => {
  const fake = await fakeBluez({ devices: [{ address: TAG }] })
  finallyDo(() => fake.close())
  const app = fakeApp()
  const plugin = createPlugin(app)
  const config = { [TAG_ID]: { enabled: true, name: 'salon', location: 'inside.salon' } }
  await plugin.start(config)
  fake.advertise(TAG, ruuviAd())
  await waitFor(() => valueDeltas(app).length === 1, 'first delta')

  await plugin.stop()
  assert.equal(app.statuses.at(-1), 'stopped')
  assert.equal(fake.discovering, false)
  await plugin.start(config)
  await waitFor(() => fake.clients.size === 1, 'old connection closed')

  fake.advertise(TAG, ruuviAd())
  await waitFor(() => valueDeltas(app).length === 2, 'delta after restart')
  await settle()
  assert.equal(valueDeltas(app).length, 2, 'no doubled readings')
  assert.equal(metaDeltas(app).length, 2, 'meta re-sent after restart')
  await plugin.stop()
})

// --- runner ---

// An unhandled rejection or exception from the D-Bus stack is a failure
// even if every assertion passed (on Node 15+ it would crash Signal K).
const stray = []
process.on('unhandledRejection', (e) => stray.push(`unhandled rejection: ${e && e.stack || e}`))
process.on('uncaughtException', (e) => stray.push(`uncaught exception: ${e && e.stack || e}`))

// A test awaiting a promise that never settles (a D-Bus call on a dead
// connection) empties the event loop, and Node exits 0 before the summary.
// Count that as a failure instead of a silent pass.
let current = null
process.on('exit', () => {
  if (current === null) return
  console.error(`FAIL  ${current}`)
  console.error('      never finished: it awaited a promise that never settles')
  process.exitCode = 1
})

let failed = 0
;(async () => {
  for (const { name, fn } of tests) {
    current = name
    try {
      await fn()
      console.log(`ok    ${name}`)
    } catch (e) {
      console.error(`FAIL  ${name}`)
      console.error(`      ${e.message}`)
      failed++
    } finally {
      while (cleanups.length) await cleanups.pop()()
    }
  }
  current = null
  await settle()
  for (const s of stray) {
    console.error(`FAIL  ${s}`)
    failed++
  }
  console.log(`\n${tests.length - failed}/${tests.length} passed`)
  process.exit(failed ? 1 : 0)
})()
