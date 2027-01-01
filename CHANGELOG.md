#### 4.2.0 (2027-01-01)

* Confirm every move and Stop with the motor's own radio result. If a motor doesn't confirm within three seconds and its reported movement doesn't either, Home shows a failure instead of assuming success. Moves are never sent again automatically.
* Send Stop ahead of waiting moves. It cancels waiting moves for the same shutter. If USB drops out for a moment while a Stop is waiting, that Stop can still fail, and Home then shows an error.
* Keep Home in sync when position updates get lost. The plugin checks the position after each command. A shutter that can't be confirmed shows "No Response" and is checked every 30 seconds until it reports its position again.
* Fix obstruction detection. Real obstructions could be missed, and a lost sensor could be shown as one.
* Log one warning per USB outage instead of one per shutter. The next warning appears only after the gateway has delivered valid shutter data again.
* Add a short USB trace to gateway fault logs, and log failed commands and slow Stops. See [USB diagnostics](README.md#usb-diagnostics).
* Update fast-xml-parser to 5.12.2.
* No configuration changes are needed.

Thanks to @cojoj (#50, #53, #55, #56).

#### 4.1.0 (2026-12-24)

* Add optional ventilation calibration per shutter. Selecting the shared ventilation percentage (10% by default) recalls each motor's own Position 1, so one Apple Home scene can open the ventilation gaps on all of them. Calibrated positions are kept across restarts.
* Add optional custom names for the Position 1, Position 2 and Stop buttons.
* Both features are off by default. Existing configurations keep their behavior and no configuration changes are needed.

Thanks to @cojoj (#49).

#### 4.0.1 (2026-12-22)

* Declare HomeKit (HAP) support and link to the plugin homepage in Homebridge.
* Fix the settings schema so Homebridge can validate the existing required fields. No configuration changes are needed.

#### 4.0.0 (2026-12-22)

* **Breaking:** migrate to a dynamic platform, with one Selve platform per Homebridge process. Existing multi-gateway setups must move gateways to separate child bridges or instances before upgrading; moving bridges requires re-pairing and may require rebuilding scenes and automations.
* Preserve accessory identities for unchanged single-gateway setups. Skip invalid shutter entries without disabling valid shutters or removing cached accessories. If a name repeats, the first valid entry is used.
* Remove cached shutters that are no longer configured. This includes the last one: Config UI X omits `shutters` when it is deleted, so a complete Selve block without `shutters` removes all cached Selve shutters on restart. Keep the list when editing `config.json` by hand.
* Report failed movement and button commands to HomeKit as communication errors.

#### 3.0.0 (2026-09-21)

* Require Node.js 22.12+, 24 or 26 and Homebridge 1.8+ or 2.x; Node.js 26 requires Homebridge 2.3+. Switch to ES modules and SerialPort 13.
* Recover status automatically after USB failures or missed replies, with bounded retry backoff.
* Fix serial frame buffering, drain ordering, cancelled writes, target rollback and momentary button resets.
* Preserve accessory identities and support up to 64 shutters without listener warnings.
* Add compatibility and regression tests and refresh dependencies.

#### 2.2.4 (2022-09-26)

##### Chores

*  Update eslint ([3ddef0e5](https://github.com/tfohlmeister/homebridge-selve/commit/3ddef0e5a9b18d032149a9363f2e1c104feb3b5c))
*  Dependency update ([66f1c7d4](https://github.com/tfohlmeister/homebridge-selve/commit/66f1c7d4c337b698b3bed6b1e46f0bbc909dcdc1))
*  Cleanup ([962b3f1d](https://github.com/tfohlmeister/homebridge-selve/commit/962b3f1d990d78ca54424b306c1d23c4af1e272f))
*  Updated to node 14 ([d3264a7d](https://github.com/tfohlmeister/homebridge-selve/commit/d3264a7dcefe684c024bb2fc86c212eba932b98c))

##### New Features

*  Added serial number to info service. Closes [#17](https://github.com/tfohlmeister/homebridge-selve/pull/17) ([8c35abbc](https://github.com/tfohlmeister/homebridge-selve/commit/8c35abbc02e48fdc1b41870a98631c3591cedf36))

#### 2.2.3 (2022-06-16)

##### Chores

*  Dependency update ([66f1c7d4](https://github.com/tfohlmeister/homebridge-selve/commit/66f1c7d4c337b698b3bed6b1e46f0bbc909dcdc1))
*  Cleanup ([962b3f1d](https://github.com/tfohlmeister/homebridge-selve/commit/962b3f1d990d78ca54424b306c1d23c4af1e272f))
*  Updated to node 14 ([d3264a7d](https://github.com/tfohlmeister/homebridge-selve/commit/d3264a7dcefe684c024bb2fc86c212eba932b98c))

#### 2.2.2 (2021-10-28)

##### Chores

*  Cleanup ([962b3f1d](https://github.com/tfohlmeister/homebridge-selve/commit/962b3f1d990d78ca54424b306c1d23c4af1e272f))
*  Updated to node 14 ([d3264a7d](https://github.com/tfohlmeister/homebridge-selve/commit/d3264a7dcefe684c024bb2fc86c212eba932b98c))

#### 2.2.1 (2020-11-17)

##### Bug Fixes

*  Give more time fire multiple commands ([2ba23f68](https://github.com/tfohlmeister/homebridge-selve/commit/2ba23f68b210373c9b276a6a7d53a55f267d6195))

#### 2.2.0 (2020-10-28)

##### New Features

*  Node 14 support ([3f12e88c](https://github.com/tfohlmeister/homebridge-selve/commit/3f12e88ce826c292b61dde6ec10011805c36b333))

#### 2.1.2 (2020-09-03)

#### 2.1.1 (2020-08-16)

#### 2.1.0 (2020-08-16)

##### Other Changes

* tfohlmeister/homebridge-selve ([12d714bd](https://github.com/tfohlmeister/homebridge-selve/commit/12d714bd689e1105bc0158cd2319268d3f7b5f32))

#### 2.0.0 (2020-07-22)

Breaking changes: This plugin is now a platform plugin. Please check README on how to update your config or use [Homebridge Config UI X](https://github.com/oznu/homebridge-config-ui-x).

##### Bug Fixes

*  version script ([c3945ea7](https://github.com/tfohlmeister/homebridge-selve/commit/c3945ea79d6d15b04bf8b53f6d7f2f16865d3c78))
*  Version script for publishing ([aa5cda36](https://github.com/tfohlmeister/homebridge-selve/commit/aa5cda36ef2445e932d6b258da8d21af0ae0f4dd))

##### Other Changes

* tfohlmeister/homebridge-selve ([e07ca0d4](https://github.com/tfohlmeister/homebridge-selve/commit/e07ca0d46614e0fd23c1b3d066dae39739e470f2))
* tfohlmeister/homebridge-selve ([5777a483](https://github.com/tfohlmeister/homebridge-selve/commit/5777a483cf90dfc84ab1c95faff6872010e967d9))
*  Reworked status callback ([df64b037](https://github.com/tfohlmeister/homebridge-selve/commit/df64b03739016e5f9f006da9b289fbdc8ecbd0c9))
* tfohlmeister/homebridge-selve ([65df0681](https://github.com/tfohlmeister/homebridge-selve/commit/65df0681c9009a84e3741d43988b84eae0a259e1))

#### 1.1.1 (2020-07-20)

##### Other Changes

* tfohlmeister/homebridge-selve ([9786c780](https://github.com/tfohlmeister/homebridge-selve/commit/9786c780ac031888f95fe2b4edb76496d6556695))

#### 1.1.0 (2020-07-20)

* (feature) Experimental support for intermediate positions

##### Other Changes

* tfohlmeister/homebridge-selve ([9786c780](https://github.com/tfohlmeister/homebridge-selve/commit/9786c780ac031888f95fe2b4edb76496d6556695))

#### 1.0.2 (2020-05-02)

##### Bug Fixes

*  version script ([9db617c5](https://github.com/tfohlmeister/homebridge-selve/commit/9db617c52277cde49eadb306ac15ffaed7dd95b9))

#### 1.0.1 (2020-05-02)

##### Bug Fixes

*  Version script for publishing ([88c2e38f](https://github.com/tfohlmeister/homebridge-selve/commit/88c2e38fc7de9e25a9f111e1bbaeb67877a87a27))
*  Reworked status callback ([0c7ccfc1](https://github.com/tfohlmeister/homebridge-selve/commit/0c7ccfc107cbfbd3a9e7be49172bacb069d57650))
