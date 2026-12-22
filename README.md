# Selve Roller Shutter Accessory
[![Compatibility](https://github.com/tfohlmeister/homebridge-selve/actions/workflows/ci.yml/badge.svg)](https://github.com/tfohlmeister/homebridge-selve/actions/workflows/ci.yml)
[![CodeQL](https://github.com/tfohlmeister/homebridge-selve/actions/workflows/codeql-analysis.yml/badge.svg)](https://github.com/tfohlmeister/homebridge-selve/actions/workflows/codeql-analysis.yml)

Exposes up to 64 roller shutters using a Selve USB-RF module paired with Selve Commeo receivers.

Version 3 supports Homebridge `^1.8.0 || ^2.0.0` and Node.js `^22.12.0 || ^24.0.0 || ^26.0.0`. Node.js 26 requires Homebridge 2.3 or newer. Older Node.js and Homebridge versions are no longer supported, and the plugin now uses ES modules.

When upgrading, back up your Homebridge configuration and keep the existing shutter names and device IDs to preserve your HomeKit setup.

**Upcoming 4.0.0 breaking change:** the dynamic platform supports one Selve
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

### Add virtual buttons to move to saved intermediate positions (optional)

You can add up to two virtual buttons to move your shutters to predefined, saved intermediate positions (position 1 or 2). At the moment this plugin can't detect whether the current position is an intermediate position or not, so it simply turns off the virtual button immediately after turning it on and triggering the command.

To add the buttons, simply add `showIntermediate1` and/or `showIntermediate2` to the config:

```JSON
"platforms": [
  {
    "name": "Selve",
    "platform": "selve",
    "usbPort": "/dev/ttyUSB0",
    "shutters": [
        {
            "name": "Livingroom",
            "device": 4,
            "showIntermediate1": true,
            "showIntermediate2": true
        }
    ]
  }
]
```

### Add a virtual button to stop any movement (optional)

You can add another virtual button for stopping any current movement. Simply add `showStop` to any shutter in your config, in the same style as above.
```JSON
...
"showStop": true,
...

```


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
