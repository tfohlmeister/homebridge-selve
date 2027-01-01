# Selve Roller Shutter Accessory
[![Verified by Homebridge](https://img.shields.io/badge/_-verified-blueviolet?color=%23491F59&style=flat&logoColor=%23FFFFFF&logo=homebridge)](https://github.com/homebridge/homebridge/wiki/Verified-Plugins)
[![Compatibility](https://github.com/tfohlmeister/homebridge-selve/actions/workflows/ci.yml/badge.svg)](https://github.com/tfohlmeister/homebridge-selve/actions/workflows/ci.yml)
[![CodeQL](https://github.com/tfohlmeister/homebridge-selve/actions/workflows/codeql-analysis.yml/badge.svg)](https://github.com/tfohlmeister/homebridge-selve/actions/workflows/codeql-analysis.yml)

Exposes up to 64 roller shutters using a Selve USB-RF module paired with Selve Commeo receivers.

Version 4 supports Homebridge `^1.8.0 || ^2.0.0` and Node.js `^22.12.0 || ^24.0.0 || ^26.0.0`. Node.js 26 requires Homebridge 2.3 or newer. Older Node.js and Homebridge versions are no longer supported, and the plugin now uses ES modules.

When upgrading, back up your Homebridge configuration and keep the existing shutter names and device IDs to preserve your HomeKit setup.

**Breaking change in 4.0.0:** the dynamic platform supports one Selve
platform per Homebridge process. Before upgrading a multi-gateway setup, put
each gateway in a separate [child bridge](https://github.com/homebridge/homebridge/wiki/Child-Bridges)
or Homebridge instance. Otherwise, only the first gateway loads. Moving shutters
to another bridge requires re-pairing and may require rebuilding scenes and
automations. Back up Homebridge first.

## Maintenance
The 2023 deprecation notice has been lifted and the project is open for contributions again. I moved my own setup to [Home Assistant](https://home-assistant.io) and no longer run the plugin day to day, so maintenance is handed over to contributors who do. Issues and pull requests are welcome.


## Setup
1. Pair roller shutters and USB-RF Gateway using the official Selve tools
2. Once paired, use [Homebridge Config UI X](https://github.com/oznu/homebridge-config-ui-x) to setup your config and skip the following steps.
3. Manual setup: Update your `config.json` and add "Selve" as a new platform. Make sure you set the `usbPort` to the corresponding path of the usb dongle on your system (typically something like `/dev/ttyUSB0` on Linux machines). Also make sure the system user running homebridge has read and write access to this device.
4. Add as many `shutters` to the config as you have. Each shutter has a `name`, a `device` (the same ActorID (0-63) that was used in the tools app during pairing), and optional parameters to show virtual buttons for intermediate positions.

Config UI X omits `shutters` when you delete the last shutter. In a Selve block with
a valid `name` and `usbPort`, omitting `shutters` or setting it to `[]` removes all cached
Selve shutters on restart. Keep the list when editing `config.json` by hand.

**Example config.json:**

```JSON
"platforms": [
  {
    "name": "Selve",
    "platform": "selve",
    "usbPort": "/dev/ttyUSB0",
    "shutters": [
        {
            "name": "Livingroom",
            "device": 4
        }
    ]
  }
]
```

### Align ventilation on selected shutters (optional)

Check that **Position 1** opens just the ventilation gaps on each shutter you
want to calibrate. In Homebridge, leave **Ventilation position (%)** at **10**
and turn on **Enable ventilation calibration** for those shutters only. Save
and restart Homebridge. This leaves the motors and their presets untouched.

For example, to try one window and one door, set `"ventilationPercent": 10`
at platform level and edit the matching entries in your existing `shutters`
list. Keep the other entries in place.

```json
[
  { "name": "Window", "device": 0, "enableVentilation": true },
  { "name": "Door", "device": 1, "enableVentilation": true },
  { "name": "Other window", "device": 2 }
]
```

1. Start with the selected shutters stopped and away from ventilation. Set them to **10%** in Home.
   The plugin recalls each motor's Position 1, even if its button is hidden.
   Position 2 remains independent and never changes the calibration.
2. Let the shutters finish moving. Look for `Learned ventilation` for each device
   in the Homebridge log. The gateway must confirm Position 1 for that motor
   and report a moving target and a matching stop. If moves overlap or a
   confirmation is missing, let the shutter stop away from ventilation and try again.
3. Each learned position now reads as **10%**, including after remote moves.
   The slider scales separately below and above that point. Fully closed and
   fully open stay at **0%** and **100%**. A stopped shutter within 0.1% of
   its upper limit can round to **100%**. Other percentages may still give
   slightly different physical openings. Values near 1% or 99% leave less
   slider precision on one side of ventilation.

Shutters with calibration off keep the original linear slider, even if they
were calibrated previously. If several tiles share a motor, every tile for
that motor must opt in.

Homebridge caches the raw position per motor. Changing the shared percentage
(1–99) reuses the calibration. After reprogramming Position 1, recall it again
from Home to update the calibration. Without a verified move, the previous
calibration or the original linear scale stays in use.

### Show and name shutter buttons (optional)

Each shutter can show buttons for Position 1, Position 2 and Stop. These are
momentary switches that turn off after sending their command. They work with
or without ventilation calibration.

In Homebridge, enable the buttons you want and enter a name beside each one.
Custom names appear without a shutter prefix. A blank name restores the
original label, such as `Livingroom Position 1`. Naming a hidden button leaves
it hidden. For example, a single entry in `shutters` could look like this.

```JSON
{
  "name": "Livingroom",
  "device": 4,
  "showIntermediate1": true,
  "intermediate1Name": "Ventilation",
  "showIntermediate2": true,
  "intermediate2Name": "Daytime",
  "showStop": true,
  "stopName": "Stop"
}
```

Keep the shutter's `name` unchanged when renaming buttons. Save and restart
Homebridge. Apple Home may retain a name you previously set there. If a
button still shows its old label, open the shutter's settings in Home,
choose **Accessories**, then open the individual button's settings to edit
its name.

## USB diagnostics

For a failed command or a slow Stop, check the Homebridge log. `queued` measures
the wait before the USB write and `elapsed` measures time since that write.
`overlap=true` means an earlier Stop was still awaiting a result when the next
Stop went out. `timeout recovered` means the plugin could confirm the Stop
without a definitive result for that press. It does not resend the command.

An anonymous USB fault during Stop requires a matching motor result within
the original three-second deadline. A stopped position or an acknowledgement
alone cannot clear it. If several shutters could own a rejection, each needs
its own confirmation. Home may report a communication failure if replies
are lost, even when the shutter has stopped.

For other unacknowledged commands, a status read less than six seconds old
can also explain a gateway fault. `readAge` shows the age of the newest
potentially unanswered read. Each reply accounts for one read.

An alert during a move is shown immediately. If the shutter reports stopped,
the plugin keeps the first three scheduled status checks available in case
motion starts late. Once it moves, normal travel checks resume.

Command diagnostics and gateway faults each log up to five entries per 30 seconds.
The first entry in each group includes the last 12 USB trace events.

## Plugin Development

Use the Node.js 24 LTS version in `.node-version` and pnpm 12 (`devEngines.packageManager` in `package.json`); pnpm switches to the 12.x release recorded in `pnpm-lock.yaml` on its own.

```sh
pnpm install --frozen-lockfile
pnpm check
```

`pnpm watch` uses `.homebridge-dev/config.json`. Give this test bridge a separate identity and stop other instances using the same USB gateway.
Build an installable package with `pnpm build && pnpm pack`.

See [CONTRIBUTING.md](CONTRIBUTING.md) for the compatibility matrix, coverage,
dependency maintenance and the staged release process.
