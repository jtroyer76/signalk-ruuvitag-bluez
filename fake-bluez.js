// Test helper: an in-process stand-in for dbus-daemon + bluetoothd.
//
// Listens on 127.0.0.1 and speaks the real D-Bus wire protocol (SASL
// handshake, marshalled messages) using the same library the plugin uses.
// Point DBUS_SYSTEM_BUS_ADDRESS at `fake.address` and an unmodified
// scanner.js connects to it, so the tests exercise the real D-Bus client
// stack (transport, handshake, marshalling, introspection XML parsing)
// without BlueZ, root or Linux. It implements only what scanner.js calls,
// and broadcasts signals to every client instead of honouring match rules
// (it does record them, for assertions).
//
// Not a test itself; not shipped (package.json "files").

'use strict'

const net = require('node:net')
const { PassThrough } = require('node:stream')
const { Message, Variant, MessageType } = require('@particle/dbus-next')
const { unmarshalMessages } = require('@particle/dbus-next/lib/message')
const { marshallMessage, messageToJsFmt } = require('@particle/dbus-next/lib/marshall-compat')

const DBUS = 'org.freedesktop.DBus'
const BLUEZ_UNIQUE_NAME = ':1.7'
const ADAPTER_PATH = '/org/bluez/hci0'
const DEVICE1 = 'org.bluez.Device1'

const XML_HEADER =
  '<!DOCTYPE node PUBLIC "-//freedesktop//DTD D-BUS Object Introspection 1.0//EN"\n' +
  '"http://www.freedesktop.org/standards/dbus/1.0/introspect.dtd">\n'

// Trimmed from `busctl introspect org.bluez / --xml-interface` on BlueZ 5.82.
const ROOT_XML = `${XML_HEADER}<node>
  <interface name="org.freedesktop.DBus.Introspectable">
    <method name="Introspect"><arg name="xml" type="s" direction="out"/></method>
  </interface>
  <interface name="org.freedesktop.DBus.ObjectManager">
    <method name="GetManagedObjects"><arg name="objects" type="a{oa{sa{sv}}}" direction="out"/></method>
    <signal name="InterfacesAdded"><arg name="object" type="o"/><arg name="interfaces" type="a{sa{sv}}"/></signal>
    <signal name="InterfacesRemoved"><arg name="object" type="o"/><arg name="interfaces" type="as"/></signal>
  </interface>
  <node name="org"/>
</node>`

// Trimmed from `busctl introspect org.bluez /org/bluez/hci0 --xml-interface`.
const ADAPTER_XML = `${XML_HEADER}<node>
  <interface name="org.freedesktop.DBus.Introspectable">
    <method name="Introspect"><arg name="xml" type="s" direction="out"/></method>
  </interface>
  <interface name="org.bluez.Adapter1">
    <method name="StartDiscovery"></method>
    <method name="SetDiscoveryFilter"><arg name="properties" type="a{sv}" direction="in"/></method>
    <method name="StopDiscovery"></method>
    <method name="RemoveDevice"><arg name="device" type="o" direction="in"/></method>
    <method name="GetDiscoveryFilters"><arg name="filters" type="as" direction="out"/></method>
    <property name="Address" type="s" access="read"></property>
    <property name="Powered" type="b" access="readwrite"></property>
    <property name="Discovering" type="b" access="read"></property>
  </interface>
  <interface name="org.freedesktop.DBus.Properties">
    <method name="Get"><arg name="interface" type="s" direction="in"/><arg name="name" type="s" direction="in"/><arg name="value" type="v" direction="out"/></method>
    <method name="Set"><arg name="interface" type="s" direction="in"/><arg name="name" type="s" direction="in"/><arg name="value" type="v" direction="in"/></method>
    <method name="GetAll"><arg name="interface" type="s" direction="in"/><arg name="properties" type="a{sv}" direction="out"/></method>
    <signal name="PropertiesChanged"><arg name="interface" type="s"/><arg name="changed_properties" type="a{sv}"/><arg name="invalidated_properties" type="as"/></signal>
  </interface>
</node>`

const mfgVariant = (manufacturerData) => {
  const dict = {}
  for (const [id, payload] of Object.entries(manufacturerData)) {
    dict[id] = new Variant('ay', Buffer.from(payload))
  }
  return new Variant('a{qv}', dict)
}

const deviceProps = (dev) => {
  const props = { Address: new Variant('s', dev.address) }
  if (dev.rssi != null) props.RSSI = new Variant('n', dev.rssi)
  if (dev.manufacturerData) props.ManufacturerData = mfgVariant(dev.manufacturerData)
  return props
}

const devicePath = (address) => `${ADAPTER_PATH}/dev_${address.replace(/:/g, '_')}`

class FakeBluez {
  // adapter:      false simulates bluetoothd with no controller.
  // bluez:        false simulates dbus-daemon up but bluetoothd not running.
  // powered:      initial Adapter1.Powered.
  // startDiscoveryError: D-Bus error name StartDiscovery replies with.
  // devices:      [{ address, rssi, manufacturerData: { [id]: Buffer } }]
  constructor({ adapter = true, bluez = true, powered = true, startDiscoveryError = null, devices = [] } = {}) {
    this.adapter = adapter
    this.bluez = bluez
    this.powered = powered
    this.startDiscoveryError = startDiscoveryError
    this.devices = new Map()
    for (const d of devices) this.devices.set(devicePath(d.address), { ...d })
    this.calls = []
    this.matchRules = []
    this.discovering = false
    this.discoveryFilter = null
    this.clients = new Set()
    this.connections = 0
    this.server = net.createServer((socket) => this._onConnection(socket))
  }

  async listen() {
    await new Promise((resolve) => this.server.listen(0, '127.0.0.1', resolve))
    this.address = `tcp:host=127.0.0.1,port=${this.server.address().port}`
    return this
  }

  async close() {
    for (const c of this.clients) c.socket.destroy()
    await new Promise((resolve) => this.server.close(resolve))
  }

  callsTo(member) {
    return this.calls.filter((c) => c.member === member)
  }

  // --- BlueZ-side events, broadcast to every connected client ---

  addDevice(dev) {
    const path = devicePath(dev.address)
    this.devices.set(path, { ...dev })
    this._broadcast('/', 'org.freedesktop.DBus.ObjectManager', 'InterfacesAdded', 'oa{sa{sv}}',
      () => [path, { [DEVICE1]: deviceProps(dev) }])
    return path
  }

  removeDevice(address) {
    const path = devicePath(address)
    this.devices.delete(path)
    this._broadcast('/', 'org.freedesktop.DBus.ObjectManager', 'InterfacesRemoved', 'oas',
      () => [path, [DEVICE1]])
  }

  // One received advertisement: PropertiesChanged on the device object, as
  // BlueZ sends it with DuplicateData=true.
  advertise(address, { manufacturerData, rssi } = {}) {
    const path = devicePath(address)
    const dev = this.devices.get(path)
    if (dev) Object.assign(dev, { manufacturerData, rssi })
    this._broadcast(path, 'org.freedesktop.DBus.Properties', 'PropertiesChanged', 'sa{sv}as', () => {
      const changed = {}
      if (rssi != null) changed.RSSI = new Variant('n', rssi)
      if (manufacturerData) changed.ManufacturerData = mfgVariant(manufacturerData)
      return [DEVICE1, changed, []]
    })
  }

  // Simulate losing the bus connection. reset=true sends a TCP RST, which
  // the client sees as a socket error (ECONNRESET); reset=false is a clean
  // close, which dbus-next does not report as an error at all.
  dropClients({ reset = true } = {}) {
    for (const c of this.clients) {
      if (reset && c.socket.resetAndDestroy) c.socket.resetAndDestroy()
      else c.socket.destroy()
    }
  }

  // --- wire protocol ---

  _onConnection(socket) {
    this.connections++
    const client = { socket, serial: 1, name: `:1.${100 + this.connections}` }
    this.clients.add(client)
    socket.on('close', () => this.clients.delete(client))
    socket.on('error', () => {})

    const messages = new PassThrough()
    unmarshalMessages(messages, (raw) => this._onMessage(client, new Message(messageToJsFmt(raw))), {})

    // SASL: a NUL byte, then CRLF-terminated lines until BEGIN; everything
    // after BEGIN is the message stream.
    let pending = Buffer.alloc(0)
    let authenticated = false
    socket.on('data', (chunk) => {
      if (authenticated) {
        messages.write(chunk)
        return
      }
      pending = Buffer.concat([pending, chunk])
      for (;;) {
        const eol = pending.indexOf('\r\n')
        if (eol < 0) return
        const line = pending.subarray(0, eol).toString('ascii').replace(/^\0/, '')
        pending = pending.subarray(eol + 2)
        if (line.startsWith('AUTH ')) {
          socket.write('OK 00112233445566778899aabbccddeeff\r\n')
        } else if (line === 'BEGIN') {
          authenticated = true
          if (pending.length) messages.write(pending)
          pending = null
          return
        } else {
          socket.write('ERROR\r\n')
        }
      }
    })
  }

  _send(client, msg) {
    if (client.socket.destroyed) return
    msg.serial = client.serial++
    const [data] = marshallMessage(msg)
    client.socket.write(data)
  }

  // marshallMessage() rewrites msg.body in place, so build one per client.
  _broadcast(path, iface, member, signature, makeBody) {
    for (const client of this.clients) {
      const msg = Message.newSignal(path, iface, member, signature, makeBody())
      msg.sender = BLUEZ_UNIQUE_NAME
      this._send(client, msg)
    }
  }

  _reply(client, call, signature = '', body = [], sender = BLUEZ_UNIQUE_NAME) {
    const msg = Message.newMethodReturn(call, signature, body)
    msg.sender = sender
    msg.destination = client.name
    this._send(client, msg)
  }

  _error(client, call, name, text, sender = BLUEZ_UNIQUE_NAME) {
    const msg = Message.newError(call, name, text)
    msg.sender = sender
    msg.destination = client.name
    this._send(client, msg)
  }

  _onMessage(client, msg) {
    if (msg.type !== MessageType.METHOD_CALL) return
    this.calls.push({ destination: msg.destination, path: msg.path, interface: msg.interface, member: msg.member, body: msg.body })
    if (msg.destination === DBUS) return this._onDaemonCall(client, msg)
    if (msg.destination !== 'org.bluez' || !this.bluez) {
      return this._error(client, msg, `${DBUS}.Error.ServiceUnknown`,
        `The name ${msg.destination} was not provided by any .service files`, DBUS)
    }
    return this._onBluezCall(client, msg)
  }

  _onDaemonCall(client, msg) {
    switch (msg.member) {
      case 'Hello':
        return this._reply(client, msg, 's', [client.name], DBUS)
      case 'AddMatch':
        this.matchRules.push(msg.body[0])
        return this._reply(client, msg, '', [], DBUS)
      case 'RemoveMatch': {
        const i = this.matchRules.indexOf(msg.body[0])
        if (i >= 0) this.matchRules.splice(i, 1)
        return this._reply(client, msg, '', [], DBUS)
      }
      case 'GetNameOwner':
        if (msg.body[0] === 'org.bluez' && this.bluez) return this._reply(client, msg, 's', [BLUEZ_UNIQUE_NAME], DBUS)
        return this._error(client, msg, `${DBUS}.Error.NameHasNoOwner`, 'no owner', DBUS)
      default:
        return this._error(client, msg, `${DBUS}.Error.UnknownMethod`, `unknown method ${msg.member}`, DBUS)
    }
  }

  _onBluezCall(client, msg) {
    const key = `${msg.interface}.${msg.member}`
    const onAdapter = msg.path === ADAPTER_PATH && this.adapter
    switch (key) {
      case 'org.freedesktop.DBus.Introspectable.Introspect':
        if (msg.path === '/') return this._reply(client, msg, 's', [ROOT_XML])
        if (onAdapter) return this._reply(client, msg, 's', [ADAPTER_XML])
        break
      case 'org.freedesktop.DBus.ObjectManager.GetManagedObjects':
        if (msg.path === '/') return this._reply(client, msg, 'a{oa{sa{sv}}}', [this._managedObjects()])
        break
      case 'org.freedesktop.DBus.Properties.Get':
        if (onAdapter && msg.body[0] === 'org.bluez.Adapter1' && msg.body[1] === 'Powered') {
          return this._reply(client, msg, 'v', [new Variant('b', this.powered)])
        }
        break
      case 'org.freedesktop.DBus.Properties.Set':
        if (onAdapter && msg.body[0] === 'org.bluez.Adapter1' && msg.body[1] === 'Powered') {
          this.powered = msg.body[2].value
          return this._reply(client, msg)
        }
        break
      case 'org.bluez.Adapter1.SetDiscoveryFilter':
        if (onAdapter) {
          this.discoveryFilter = msg.body[0]
          return this._reply(client, msg)
        }
        break
      case 'org.bluez.Adapter1.StartDiscovery':
        if (onAdapter) {
          if (this.startDiscoveryError) {
            return this._error(client, msg, this.startDiscoveryError, 'In Progress') // BlueZ's text
          }
          this.discovering = true
          return this._reply(client, msg)
        }
        break
      case 'org.bluez.Adapter1.StopDiscovery':
        if (onAdapter) {
          this.discovering = false
          return this._reply(client, msg)
        }
        break
    }
    return this._error(client, msg, `${DBUS}.Error.UnknownMethod`, `${key} on ${msg.path}`)
  }

  _managedObjects() {
    const objects = {}
    if (this.adapter) {
      objects[ADAPTER_PATH] = {
        'org.bluez.Adapter1': {
          Address: new Variant('s', '00:11:22:33:44:55'),
          Powered: new Variant('b', this.powered),
        },
      }
    }
    for (const [path, dev] of this.devices) objects[path] = { [DEVICE1]: deviceProps(dev) }
    return objects
  }
}

module.exports = { FakeBluez, devicePath, ADAPTER_PATH }
