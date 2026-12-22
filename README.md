# signalk-ruuvitag-bluez

A SignalK plugin that publishes [RuuviTag](https://ruuvi.com/) environmental
data — temperature, humidity, pressure, acceleration, RSSI, battery
voltage — by talking to **BlueZ over DBus** instead of opening raw HCI
sockets.

It is a drop-in alternative to
[`signalk-ruuvitag-plugin`](https://github.com/vokkim/signalk-ruuvitag-plugin)
(by Mikko Vesikkala / @vokkim) for the same hardware, with the same
SignalK paths, designed to coexist with other BlueZ users such as
[`signalk-victron-ble`](https://github.com/stefanor/signalk-victron-ble).

## Why a different plugin?

The original plugin uses `node-ruuvitag`, which uses `noble`, which opens
a raw HCI socket. That has three painful consequences on a typical
boat-Pi:

- **Conflicts with other BlueZ clients** — only one process can own the
  HCI socket. If `signalk-victron-ble` is running (it uses BlueZ via
  DBus), you can't also run the original Ruuvi plugin and vice-versa.
- **Privileged Docker** — the SignalK container needs
  `privileged: true`, `network_mode: host`, *and* `setcap
  cap_net_raw,cap_net_admin+eip` baked into the image.
- **Fragility** — adapter-state desync between BlueZ and noble shows up
  as scans that silently stop working after a kernel/BlueZ update.

This plugin does none of that. BlueZ is the single owner of the radio,
the plugin is one of many DBus clients reading advertisement data, and
the only Docker requirement is mounting `/var/run/dbus` into the SignalK
container.

## Requirements

- Signal K Node Server 2.x
- **Node.js 22 or 24** (LTS). Node.js 20 still works and is tested in CI, but
  it is end-of-life and npm prints a harmless `EBADENGINE` warning for one
  dependency (`sax`) on install.
- Linux with BlueZ ≥ 5.50 (`bluetoothctl --version`) and `bluetoothd`
  running. The reference platform is Raspberry Pi OS Trixie (64-bit).
  Nothing in the plugin is architecture- or distribution-specific, so other
  Linux systems with BlueZ and a D-Bus system bus (e.g. Bookworm, 32-bit
  Raspberry Pi OS) should behave the same.
- No compiler or build tools: the plugin and its dependencies are plain
  JavaScript, with no native addons and no install scripts.

## Install

From the Signal K Appstore: search for `signalk-ruuvitag-bluez`, install,
and restart Signal K.

Or manually, as the user that runs Signal K (no `sudo`):

```
cd ~/.signalk
npm install signalk-ruuvitag-bluez
# restart Signal K, e.g. sudo systemctl restart signalk
```

## Permissions

The plugin needs nothing beyond access to BlueZ on the D-Bus system bus.
It does not need root, `setcap`, raw HCI sockets or extra capabilities.
Signal K should run as an ordinary user.

To check access, run this as the user that runs Signal K:

```
busctl --system call org.bluez / org.freedesktop.DBus.ObjectManager GetManagedObjects | head -c 200; echo
```

Output that starts with `a{oa{sa{sv}}}` means the plugin will work. An
`Access denied` error means your system's D-Bus policy for BlueZ doesn't
admit that user. Debian and Raspberry Pi OS admit members of the
`bluetooth` group, so the one-time fix there is:

```
sudo usermod -aG bluetooth <signalk-user>
# log out/in or restart the Signal K service
```

If the adapter is powered off, the plugin powers it on. That uses the
same permission, and fails if the radio is blocked by rfkill (see
Troubleshooting).

## Configure

Open the SignalK admin UI → **Server → Plugin Config → RuuviTag Plugin (BlueZ)**.

The list is populated dynamically: each tag appears in the config only
*after* its first advertisement has been received. For each tag, set:

- **Enabled** — publish SignalK deltas for this tag
- **Source name** — used as `$source` label and in the
  `electrical.batteries.<name>.voltage` path. Letters and digits, 1–12
  chars.
- **Location** — used as `environment.<location>.*`. Dot-separated, e.g.
  `inside.salon` or `outside.cockpit`. (If `location` starts with
  `outside.`, humidity is published as `humidity` rather than
  `relativeHumidity`, matching the SignalK convention for outdoor
  sensors.)

## SignalK paths emitted

Per tag, with `<location>` and `<name>` from the config above:

| Path | Unit | Source |
| --- | --- | --- |
| `environment.<location>.temperature` | K | RAWv2 / RAWv1 |
| `environment.<location>.relativeHumidity` (or `humidity` if outside) | ratio (0–1) | RAWv2 / RAWv1 |
| `environment.<location>.pressure` | Pa | RAWv2 / RAWv1 |
| `environment.<location>.accelerationX/Y/Z` | g | RAWv2 / RAWv1 |
| `environment.<location>.rssi` | dBm | BlueZ |
| `electrical.batteries.<name>.voltage` | V | RAWv2 / RAWv1 |

A path is omitted if the tag reported the field as "not measured"
(per-field `0xFFFF` / `0x8000` sentinels in the Ruuvi spec).

**SignalK metadata** (units + descriptions) is emitted with the first
delta for each tag, so the admin UI can display unit conversions
(`K → °F`, `Pa → inHg`, …) and downstream consumers like InfluxDB
get correctly-labelled series even when the location string isn't a
SignalK standard one. Metadata is re-emitted whenever the plugin is
restarted (which SignalK does automatically when you save plugin
config).

## Migration from signalk-ruuvitag-plugin

Tag IDs are intentionally compatible: lowercase MAC without colons
(e.g. `c2646bf3e6eb`). Copy the `tags` block of your existing
`plugin-config-data` over and just rename the plugin id from `ruuvitag`
to `signalk-ruuvitag-bluez`. Paths and `$source` labels keep the same
shape; the source label changes from `ruuvitag.<name>` to
`signalk-ruuvitag-bluez.<name>`, so rules / dashboards filtering on
`$source` need that one rename.

You can run both plugins side-by-side during the cutover (BlueZ-DBus
and HCI-via-noble can in fact coexist on a host where the original
already works, though that's the situation we're trying to leave).
For a clean cutover, disable the old plugin first.

## Docker

The reason this plugin exists. Add to your SignalK container:

```yaml
services:
  signalk:
    # ...your existing config...
    volumes:
      - /var/run/dbus:/var/run/dbus    # required: DBus socket
    # NOT NEEDED with this plugin:
    # privileged: true
    # network_mode: host
    # cap_add: [NET_ADMIN]
```

Why the DBus mount alone is enough: Docker containers run as **root**
by default, and DBus identifies the caller by host-side UID via
`SO_PEERCRED` on the socket. BlueZ's default DBus policy
(`/etc/dbus-1/system.d/bluetooth.conf` on Debian/Raspbian) allows
root to call all `org.bluez` methods. No polkit rule, no group
membership, no capabilities.

If you run the SignalK container as a non-root user, the in-container
UID needs to either match a host user that's in the `bluetooth` group,
or you need a custom DBus policy granting that UID. For most boat-Pi
deployments (single-user, root in container), the mount-only setup is
the right answer.

## Coexistence

`signalk-victron-ble` and this plugin running on the same Pi at the
same time is the supported configuration — both are DBus clients,
BlueZ delivers each advertisement to every subscribed client, and there
is no contention.

`bluetoothctl scan on` from the same shell also works and is a useful
debugging move.

## Recovery

Once it has started, the plugin supervises its own BlueZ connection:

- If the D-Bus connection fails (for example dbus-daemon restarts), it
  reconnects with backoff (1 s, 2 s, 4 s … up to 30 s) until BlueZ answers
  again.
- If no RuuviTag advertisement arrives for 60 s after at least one was
  seen, it assumes discovery has stalled (bluetoothd restart, adapter
  reset) and restarts it. All tags being out of range looks the same, so
  this isn't reported as an error: the message only appears with the
  plugin's debug log on.

Starting is different. If BlueZ can't be reached when the plugin starts
(Signal K starting, or the plugin config being saved), the plugin fails to
start and shows the error in the admin UI instead of hanging. It doesn't
retry a failed start by itself: once the cause is fixed, save the plugin
config or restart Signal K.

## Troubleshooting

Turn on the plugin's debug log (Server → Plugin Config → *Enable debug
log*) to see connection and discovery messages in the server log.

The prefix in the log tells you whether you need to act. After
`reconnect failed:` the plugin keeps retrying and recovers by itself once
the cause is gone. After `failed to start scanner:` it has given up: fix
the cause, then save the plugin config or restart Signal K.

| Symptom | Cause and fix |
| --- | --- |
| `TypeError: util.isError is not a function` in `usocket/index.js` | Version 1.1.0 or earlier on Node.js 23+. Update the plugin; versions after 1.1.0 no longer use `usocket`. |
| `connect ENOENT /var/run/dbus/system_bus_socket` | No D-Bus system bus where the plugin can see it. On a host, check `systemctl status dbus`. In Docker, mount `/var/run/dbus` (see [Docker](#docker)). |
| `Access denied` / `org.freedesktop.DBus.Error.AccessDenied` | The Signal K user may not talk to BlueZ. See [Permissions](#permissions). |
| `The name org.bluez was not provided by any .service files` | `bluetoothd` isn't running: `sudo systemctl enable --now bluetooth`. |
| `No BlueZ adapter found. Is bluetoothd running?` | BlueZ is running but has no controller. Check `bluetoothctl list` and `rfkill list`; on a Pi, make sure Bluetooth isn't disabled with `dtoverlay=disable-bt` in `config.txt`. |
| `org.bluez.Error.Blocked` or `Failed` when powering on | The radio is soft-blocked: `sudo rfkill unblock bluetooth`. |
| `no answer from BlueZ over D-Bus within 30s` | `bluetoothd` is hung: `sudo systemctl restart bluetooth`. See above for whether the plugin then recovers by itself. |
| No tags appear in the plugin config | Check that `bluetoothctl scan on` shows the tags. Tags appear only after their first advertisement. The plugin decodes Ruuvi data formats 5 (RAWv2) and 3 (RAWv1). |
| Tags appear but no data in Signal K | Tick **Enabled** for the tag and save. |
| Data stops after `systemctl restart bluetooth` | It resumes within about 60 s (the stall watchdog). If it doesn't, please open an issue with the debug log. |

## Migrating from 1.1.x

Nothing to configure: plugin id, configuration, Signal K paths, units and
`$source` labels are unchanged. Update the plugin and restart Signal K.

Under the hood, the D-Bus library changed from `dbus-next` (unmaintained)
to its maintained fork [`@particle/dbus-next`](https://github.com/particle-iot/node-dbus-next),
which has the same API. This removes the native `usocket` addon (and with it
the Node.js 24 crash, the node-gyp build at install time and all `npm audit`
findings). If you patched `node_modules/usocket` by hand as a workaround,
that patch is no longer needed: the updated plugin doesn't load `usocket`.

## Tests

```
npm test
```

No physical tags or Bluetooth hardware needed:

- `decoder.test.js`: the canonical Ruuvi spec vector, real captured frames,
  invalid-value sentinels, RAWv1, and malformed or truncated payloads.
- `index.test.js`: Signal K delta and metadata building (paths, unit
  conversions) and config handling.
- `scanner.test.js`: scanner signal routing and reconnect supervision
  against an object-level fake bus.
- `integration.test.js`: the real D-Bus client library, `scanner.js` and
  the plugin talking over a socket to `fake-bluez.js`, an in-process stand-in
  for dbus-daemon + bluetoothd. It covers adapter availability,
  connection loss and recovery, malformed advertisements, and plugin
  start/stop.

These can't reproduce BlueZ itself. After changes to `scanner.js`, also
check on a Linux host with `bluetoothd` (see [AGENTS.md](AGENTS.md#testing)).

## Credit

Forked from
[`vokkim/signalk-ruuvitag-plugin`](https://github.com/vokkim/signalk-ruuvitag-plugin)
by Mikko Vesikkala (MIT). The schema shape, config conventions, SignalK
path layout, and unit conversions are all directly from that project —
this fork swaps the `node-ruuvitag` (noble/HCI) backend for BlueZ-via-DBus
using [`@particle/dbus-next`](https://github.com/particle-iot/node-dbus-next)
(a maintained fork of [`dbus-next`](https://github.com/dbusjs/node-dbus-next)), and adds
in-tree Ruuvi RAWv1 / RAWv2 decoders.

## License

MIT (see `LICENSE`). Original `signalk-ruuvitag-plugin` is also MIT.
