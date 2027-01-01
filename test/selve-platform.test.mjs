import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import process from 'node:process';
import { test } from 'node:test';
import initialize from '../dist/index.js';
import { SelvePlatform } from '../dist/selve-platform.js';
import { USBRfService } from '../dist/util/usb-rf.service.js';
import { commandResult, successfulResultFor } from './fixtures/command-result.mjs';

const require = createRequire(import.meta.url);
const root = dirname(require.resolve('homebridge'));
const { HomebridgeAPI } = await import(pathToFileURL(join(root, 'api.js')));
const { PlatformAccessory } = await import(pathToFileURL(join(root, 'platformAccessory.js')));
const { BridgeService } = await import(pathToFileURL(join(root, 'bridgeService.js')));
const log = { debug() {}, info() {}, warn() {}, error() {} };
const config = { platform: 'selve', usbPort: '/dev/mock', shutters: [{name: 'Bedroom', device: 0, showStop: true}] };

const requestUpdate = USBRfService.prototype.requestUpdate;

function setup(t, settings = config, cached = []) {
  const api = new HomebridgeAPI();
  const calls = { registered: [], updated: [], removed: [], requested: [], errors: [], warnings: [], usb: [] };
  t.mock.method(USBRfService.prototype, 'requestUpdate', async function (device) {
    calls.requested.push(device);
    calls.usb.push(this);
  });
  for (const [method, key] of [['registerPlatformAccessories', 'registered'], ['updatePlatformAccessories', 'updated'], ['unregisterPlatformAccessories', 'removed']]) {
    t.mock.method(api, method, (...args) => {
      if (method !== 'updatePlatformAccessories') {
        assert.deepEqual(args.slice(0, 2), ['homebridge-selve', 'selve']);
      }
      const accessories = args.at(-1);
      for (const accessory of accessories) {
        accessory._associatedPlugin = 'homebridge-selve';
        accessory._associatedPlatform = 'selve';
      }
      calls[key].push(...accessories);
    });
  }
  const platform = new SelvePlatform({ ...log, error: (...args) => calls.errors.push(args.join(' ')), warn: message => calls.warnings.push(message) }, settings, api);
  for (const accessory of cached) { platform.configureAccessory(accessory); }
  t.after(() => api.emit('shutdown'));
  return {api, platform, calls, launch: () => api.emit('didFinishLaunching')};
}
function restore(accessory) {
  return PlatformAccessory.deserialize(JSON.parse(JSON.stringify(PlatformAccessory.serialize(accessory))));
}

test('registers the full plugin identifier with the unchanged alias', () => {
  initialize({registerPlatform(...args) { assert.deepEqual(args, ['homebridge-selve', 'selve', SelvePlatform]); }});
});

for (const alias of ['selve', 'homebridge-selve.selve']) {
  test(`matches Homebridge's static loader UUID for ${alias}`, t => {
    const { api, calls, launch } = setup(t, {...config, platform: alias});
    assert.equal(calls.requested.length, 0, 'USB is untouched before launch');
    launch();
    const [accessory] = calls.registered;
    // Exercise Homebridge's own legacy loader, not a duplicate UUID formula.
    const legacy = BridgeService.prototype.createHAPAccessory.call({}, {getPluginIdentifier: () => 'homebridge-selve'}, {
      getServices: () => [new api.hap.Service.WindowCovering('Bedroom')],
    }, 'Bedroom', alias);
    assert.equal(accessory.UUID, legacy.UUID);
    assert.deepEqual(calls.requested, [0]);
    api.emit('shutdown');
    assert.equal(calls.usb[0].eventEmitter.listenerCount('shutdown'), 0);
  });
}

test('restores cached services and handlers without duplicating accessories or commands', async t => {
  const first = setup(t);
  first.launch();
  const cached = restore(first.calls.registered[0]);
  first.api.emit('shutdown');
  const covering = cached.getService(first.api.hap.Service.WindowCovering);
  const stop = cached.getServiceById(first.api.hap.Service.Switch, '3');
  const second = setup(t, config, [cached]);
  second.launch();
  assert.deepEqual(second.calls.registered, []);
  assert.deepEqual(second.calls.updated, [cached]);
  assert.equal(cached.getService(second.api.hap.Service.WindowCovering), covering);
  assert.equal(cached.getServiceById(second.api.hap.Service.Switch, '3'), stop);
  const [usb] = second.calls.usb;
  usb.eventEmitter.emit('0', {CurrentPosition: 47, PositionState: 2, ObstructionDetected: false});
  assert.equal(await covering.getCharacteristic(second.api.hap.Characteristic.CurrentPosition).handleGetRequest(), 47);
  let stopped = 0;
  usb.sendStop = async () => { stopped++; };
  await stop.getCharacteristic(second.api.hap.Characteristic.On).handleSetRequest(true);
  assert.equal(stopped, 1);
  assert.equal(await stop.getCharacteristic(second.api.hap.Characteristic.On).handleGetRequest(), false);
});

test('renaming cached buttons keeps their identities, commands and Home overrides', async t => {
  const shutter = {...config.shutters[0], showIntermediate1: true, showIntermediate2: true};
  const first = setup(t, {...config, shutters: [shutter]});
  first.launch();
  const {Service, Characteristic} = first.api.hap;
  const buttons = tile => ['1', '2', '3'].map(id => tile.getServiceById(Service.Switch, id));
  const cached = restore(first.calls.registered[0]);
  first.api.emit('shutdown');
  const originals = buttons(cached);
  const defaults = ['Bedroom Position 1', 'Bedroom Position 2', 'Bedroom Stop'];
  assert.deepEqual(originals.map(button => button.displayName), defaults);
  assert.ok(originals.every(button => !button.testCharacteristic(Characteristic.ConfiguredName)));

  const named = {...shutter, intermediate1Name: ' Wentylacja ', intermediate2Name: 'Dzień', stopName: 'Stop'};
  const second = setup(t, {...config, shutters: [named]}, [cached]);
  second.launch();
  const expected = ['Wentylacja', 'Dzień', 'Stop'];
  const commands = [];
  const [usb] = second.calls.usb;
  usb.sendMoveIntermediatePosition = async (device, pos) => commands.push([device, pos]);
  usb.sendStop = async device => commands.push([device, 'stop']);
  for (const [i, button] of buttons(cached).entries()) {
    assert.equal(button, originals[i]);
    assert.equal(button.displayName, expected[i]);
    assert.equal(button.getCharacteristic(Characteristic.Name).value, expected[i]);
    assert.equal(button.getCharacteristic(Characteristic.ConfiguredName).value, expected[i]);
    await button.getCharacteristic(Characteristic.On).handleSetRequest(true);
  }
  assert.deepEqual(commands, [[0, 1], [0, 2], [0, 'stop']]);
  await originals[1].getCharacteristic(Characteristic.ConfiguredName).handleSetRequest('Góra');
  const restored = restore(cached);
  second.api.emit('shutdown');
  const third = setup(t, {...config, shutters: [
    {...named, intermediate1Name: 'Wietrzenie', intermediate2Name: 'Daytime', stopName: '   '},
  ]}, [restored]);
  third.launch();
  const [vent, day, stop] = buttons(restored);
  assert.equal(vent.getCharacteristic(Characteristic.ConfiguredName).value, 'Wietrzenie');
  assert.equal(day.getCharacteristic(Characteristic.Name).value, 'Daytime');
  assert.equal(day.getCharacteristic(Characteristic.ConfiguredName).value, 'Góra');
  assert.equal(stop.displayName, defaults[2]);
  assert.equal(stop.getCharacteristic(Characteristic.Name).value, defaults[2]);
  assert.equal(stop.testCharacteristic(Characteristic.ConfiguredName), false);
});

test('new button names are per shutter and independent of visibility and calibration', t => {
  const { api, calls, launch } = setup(t, {...config, shutters: [
    {name: 'Door', device: 1, showIntermediate1: true, intermediate1Name: 'Wentylacja', stopName: 'Stop'},
    {name: 'Window', device: 2, showIntermediate1: true, intermediate1Name: 'Noc', enableVentilation: true},
    {name: 'Office', device: 3, showIntermediate1: true, intermediate1Name: 42, showStop: true, stopName: 'x'.repeat(65)},
  ]});
  launch();
  const [door, window, office] = calls.registered;
  const button = (tile, id) => tile.getServiceById(api.hap.Service.Switch, id);
  assert.equal(button(door, '1').displayName, 'Wentylacja');
  assert.equal(button(door, '3'), undefined);
  assert.equal(button(window, '1').displayName, 'Noc');
  assert.equal(button(office, '1').displayName, 'Office Position 1');
  assert.equal(button(office, '3').displayName, 'Office Stop');
});

test('adds/removes configured shutters and reconciles optional buttons after restart', t => {
  const first = setup(t, {...config, shutters: [...config.shutters, {name: 'Office', device: 63}]});
  first.launch();
  const cached = first.calls.registered.map(restore);
  first.api.emit('shutdown');
  const second = setup(t, {...config, shutters: [{name: 'Bedroom', device: 0, showIntermediate1: true}, {name: 'New', device: 4}]}, cached);
  second.launch();
  assert.deepEqual(second.calls.removed.map(a => a.displayName), ['Office']);
  assert.deepEqual(second.calls.registered.map(a => a.displayName), ['New']);
  assert.equal(cached[0].getServiceById(second.api.hap.Service.Switch, '3'), undefined);
  assert.ok(cached[0].getServiceById(second.api.hap.Service.Switch, '1'));
});

test('renaming a shutter on a full bridge publishes its replacement on the first restart', t => {
  const first = setup(t);
  first.launch();
  const cached = restore(first.calls.registered[0]);
  first.api.emit('shutdown');
  const next = setup(t, {...config, shutters: [{name: 'Renamed', device: 0}]}, [cached]);
  const {Accessory, Bridge, uuid} = next.api.hap;
  const bridge = new Bridge('Full bridge', uuid.generate('bridge'));
  for (let i = 0; i < 148; i++) {
    bridge.addBridgedAccessory(new Accessory(`Other ${i}`, uuid.generate(`other:${i}`)));
  }
  bridge.addBridgedAccessory(cached._associatedHAPAccessory);
  next.api.unregisterPlatformAccessories.mock.mockImplementation((plugin, platform, accessories) => {
    bridge.removeBridgedAccessories(accessories.map(a => a._associatedHAPAccessory));
  });
  next.api.registerPlatformAccessories.mock.mockImplementation((plugin, platform, accessories) => {
    bridge.addBridgedAccessories(accessories.map(a => a._associatedHAPAccessory));
  });
  next.launch();
  assert.deepEqual(next.calls.errors, []);
  assert.equal(bridge.bridgedAccessories.length, 149);
  assert.equal(bridge.bridgedAccessories.at(-1).displayName, 'Renamed');
});

test('an explicit empty array removes cached shutters without opening USB', t => {
  const first = setup(t); first.launch();
  const cached = restore(first.calls.registered[0]);
  first.api.emit('shutdown');
  const second = setup(t, {...config, shutters: []}, [cached]); second.launch();
  assert.deepEqual(second.calls.removed, [cached]);
  assert.deepEqual(second.calls.requested, []);
});

for (const platform of ['selve', 'homebridge-selve.selve']) {
  test(`deleting the last shutter in Config UI X removes its cached accessory on restart (${platform})`, t => {
    const saved = {platform, name: 'Selve', usbPort: '/dev/mock'};
    const first = setup(t, {...saved, shutters: config.shutters});
    first.launch();
    const cached = restore(first.calls.registered[0]);
    first.api.emit('shutdown');

    const next = setup(t, saved, [cached]);
    next.launch();
    assert.equal(next.calls.removed.length, 1);
    assert.equal(next.calls.removed[0], cached);
    assert.deepEqual(next.calls.registered, []);
    assert.deepEqual(next.calls.requested, []);
  });
}

const invalidConfigs = [null, {}, {usbPort: 3, shutters: []}, {usbPort: ' ', shutters: []}, {usbPort: '/dev/mock'},
  {...config, shutters: {}}, {...config, name: 'Selve', shutters: null},
  {platform: 'selve', usbPort: '/dev/mock'}, {platform: 'selve', name: 'Selve', usbPort: ' '},
  {name: 'Selve', usbPort: '/dev/mock'}, {platform: 'selve', name: ' ', usbPort: '/dev/mock'}];
for (const [index, settings] of invalidConfigs.entries()) {
  test(`invalid configuration ${index} retains cached accessories, rejects control, and never touches USB`, async t => {
    const first = setup(t); first.launch();
    const cached = restore(first.calls.registered[0]); first.api.emit('shutdown');
    const next = setup(t, settings, [cached]); next.launch();
    assert.deepEqual(next.calls.requested, []);
    assert.deepEqual(next.calls.removed, []);
    assert.deepEqual(next.calls.updated, []);
    assert.equal(next.calls.errors.length + next.calls.warnings.length, 1);
    const { Characteristic, Service, HAPStatus } = next.api.hap;
    const current = cached.getService(Service.WindowCovering).getCharacteristic(Characteristic.CurrentPosition);
    const target = cached.getService(Service.WindowCovering).getCharacteristic(Characteristic.TargetPosition);
    const stop = cached.getServiceById(Service.Switch, '3').getCharacteristic(Characteristic.On);
    for (const characteristic of [current, target, stop]) {
      await assert.rejects(characteristic.handleGetRequest(), error => error === HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }
    await assert.rejects(target.handleSetRequest(50));
    await assert.rejects(stop.handleSetRequest(true));
  });
}

for (const [label, entries] of [
  ['invalid first', [{name: 'Bedroom', device: '1'}, ...config.shutters]],
  ['invalid last', [...config.shutters, {name: 'Bedroom', device: '1'}]],
  ['different motors', [...config.shutters, {name: 'Bedroom', device: 1}]],
  ['same motor', [...config.shutters, {name: 'Bedroom', device: 0}]],
]) {
  test(`repeated name (${label}) keeps the first valid motor, other shutters and cached identities`, async t => {
    const first = setup(t, {...config, shutters: [...config.shutters, {name: 'Old', device: 3}]});
    first.launch();
    const cached = first.calls.registered.map(restore);
    first.api.emit('shutdown');
    const next = setup(t, {...config, shutters: [...entries, {name: 'Office', device: 2}]}, cached);
    next.launch();
    assert.deepEqual(next.calls.requested, [0, 2]);
    assert.deepEqual(next.calls.updated, [cached[0]]);
    assert.deepEqual(next.calls.registered.map(a => a.displayName), ['Office']);
    assert.deepEqual(next.calls.removed, []);
    assert.equal(next.calls.errors.length, 1);
    assert.match(next.calls.errors[0], /Skipping shutters\[\d\].*Bedroom.*(duplicate name|device must)/);
    const [usb] = next.calls.usb;
    const stop = t.mock.method(usb, 'sendStop', async () => {});
    await cached[0].getServiceById(next.api.hap.Service.Switch, '3').getCharacteristic(next.api.hap.Characteristic.On).handleSetRequest(true);
    assert.deepEqual(stop.mock.calls.map(call => call.arguments), [[0]]);
  });
}

test('two tiles for one motor share status and send one command per action without disabling other motors', async t => {
  const first = setup(t, {...config, shutters: [...config.shutters, {name: 'Alias', device: 0}, {name: 'Old', device: 1}]});
  first.launch();
  const cached = first.calls.registered.map(restore);
  first.api.emit('shutdown');
  const next = setup(t, {...config, shutters: [...config.shutters, {name: 'Alias', device: 0}, {name: 'Office', device: 2}]}, cached);
  next.launch();
  assert.deepEqual(next.calls.updated.map(a => a.displayName), ['Bedroom', 'Alias']);
  assert.deepEqual(next.calls.registered.map(a => a.displayName), ['Office']);
  assert.deepEqual(next.calls.removed.map(a => a.displayName), ['Old']);
  assert.match(next.calls.warnings[0], /Alias.*device ID 0/);
  const [usb] = next.calls.usb;
  const {Service, Characteristic} = next.api.hap;
  const tiles = [...next.calls.updated, ...next.calls.registered].map(a => a.getService(Service.WindowCovering));
  const moves = [];
  usb.sendMovePosition = async (device, position) => { moves.push([device, position]); };
  for (const [device, position] of [[0, 47], [2, 80]]) {
    usb.eventEmitter.emit(String(device), {CurrentPosition: position, PositionState: 2, ObstructionDetected: false});
  }
  assert.deepEqual(await Promise.all(tiles.map(tile => tile.getCharacteristic(Characteristic.CurrentPosition).handleGetRequest())), [47, 47, 80]);
  for (const [i, tile] of tiles.entries()) {
    await tile.getCharacteristic(Characteristic.TargetPosition).handleSetRequest(50 + i);
  }
  assert.deepEqual(moves, [[0, 50], [0, 51], [2, 52]]);
});

test('a shared motor does not override cache protection for malformed entries', t => {
  const first = setup(t, {...config, shutters: [...config.shutters, {name: 'Office', device: 2}]});
  first.launch();
  const cached = first.calls.registered.map(restore);
  first.api.emit('shutdown');
  const next = setup(t, {...config, shutters: [
    {name: 'Office', device: '2'}, ...config.shutters, {name: 'Alias', device: 0},
  ]}, cached);
  next.launch();
  assert.deepEqual(next.calls.removed, []);
  assert.deepEqual(next.calls.updated, [cached[0]]);
  assert.deepEqual(next.calls.registered.map(a => a.displayName), ['Alias']);
});

test('catches initialization failures, retains the cache, and stops USB recovery', async t => {
  const first = setup(t); first.launch();
  const cached = restore(first.calls.registered[0]); first.api.emit('shutdown');
  const next = setup(t, config, [cached]);
  t.mock.method(next.api, 'updatePlatformAccessories', () => { throw new Error('Storage unavailable'); });
  assert.doesNotThrow(next.launch);
  assert.match(next.calls.errors[0], /Storage unavailable/);
  assert.deepEqual(next.calls.removed, []);
  await assert.rejects(next.calls.usb[0].sendStop(0), /shut down/);
});

test('does not start after shutdown', t => {
  const next = setup(t); next.api.emit('shutdown'); next.launch();
  assert.deepEqual(next.calls.requested, []);
});

test('unsupported Node 26/Homebridge combination logs an error without touching USB', t => {
  const descriptor = Object.getOwnPropertyDescriptor(process.versions, 'node');
  try {
    Object.defineProperty(process.versions, 'node', {value: '26.8.2'});
    const next = setup(t);
    t.mock.method(next.api, 'versionGreaterOrEqual', () => false);
    assert.doesNotThrow(next.launch);
    assert.match(next.calls.errors[0], /Node.js 26 requires Homebridge 2.3.0/);
    assert.deepEqual(next.calls.requested, []);
  } finally {
    Object.defineProperty(process.versions, 'node', descriptor);
  }
});

test('a repeated launch event does not duplicate USB requests or accessories', t => {
  const next = setup(t); next.launch(); next.launch();
  assert.deepEqual(next.calls.requested, [0]);
  assert.equal(next.calls.registered.length, 1);
});

const invalidShutters = [null, {}, {device: 0}, {name: ' ', device: 1}, {name: 'Bad', device: '1'},
  {name: 'Bad', device: NaN}, {name: 'Bad', device: -1}, {name: 'Bad', device: 64}, {name: 'Bad', device: 0.5}];
for (const [index, invalidShutter] of invalidShutters.entries()) {
  test(`malformed shutter ${index} leaves valid shutters working and retains every cached accessory`, async t => {
    const first = setup(t, {...config, shutters: [...config.shutters, {name: 'Bad', device: 1}, {name: 'Old', device: 2}]});
    first.launch();
    const cached = first.calls.registered.map(restore); first.api.emit('shutdown');
    const settings = {...config, shutters: [...config.shutters, invalidShutter]};
    const next = setup(t, settings, cached); next.launch();
    assert.deepEqual(next.calls.requested, [0]);
    assert.deepEqual(next.calls.updated, [cached[0]]);
    assert.deepEqual(next.calls.registered, []);
    assert.deepEqual(next.calls.removed, [], 'Do not prune even an omitted accessory while settings are incomplete');
    assert.equal(next.calls.errors.length, 1);
    assert.match(next.calls.errors[0], /Skipping shutters\[1\].*(name|device) must/);
    if (invalidShutter?.name === 'Bad') { assert.match(next.calls.errors[0], /Bad/); }
    const {Service, Characteristic, HAPStatus} = next.api.hap;
    next.calls.usb[0].eventEmitter.emit('0', {CurrentPosition: 47, PositionState: 2, ObstructionDetected: false});
    assert.equal(await cached[0].getService(Service.WindowCovering).getCharacteristic(Characteristic.CurrentPosition).handleGetRequest(), 47);
    for (const accessory of cached.slice(1)) {
      await assert.rejects(accessory.getService(Service.WindowCovering).getCharacteristic(Characteristic.CurrentPosition).handleGetRequest(),
        error => error === HAPStatus.SERVICE_COMMUNICATION_FAILURE);
      await assert.rejects(accessory.getService(Service.WindowCovering).getCharacteristic(Characteristic.TargetPosition).handleSetRequest(50));
    }
  });
}

test('all malformed entries retain the cache without opening USB', t => {
  const first = setup(t); first.launch();
  const cached = first.calls.registered.map(restore); first.api.emit('shutdown');
  const next = setup(t, {...config, shutters: [{name: 'Bedroom', device: '0'}]}, cached); next.launch();
  assert.deepEqual(next.calls.requested, []);
  assert.deepEqual(next.calls.updated, []);
  assert.deepEqual(next.calls.removed, []);
});

test('correcting a malformed entry restores it and permits intentional removal again', t => {
  const first = setup(t, {...config, shutters: [...config.shutters, {name: 'Office', device: 3}, {name: 'Removed', device: 5}]});
  first.launch();
  let cached = first.calls.registered.map(restore); first.api.emit('shutdown');
  const partial = setup(t, {...config, shutters: [...config.shutters, {name: 'Office', device: '3'}]}, cached); partial.launch();
  assert.deepEqual(partial.calls.removed, []);
  cached = cached.map(restore); partial.api.emit('shutdown');
  const fixed = setup(t, {...config, shutters: [...config.shutters, {name: 'Office', device: 3}]}, cached); fixed.launch();
  assert.deepEqual(fixed.calls.requested, [0, 3]);
  assert.deepEqual(fixed.calls.updated.map(a => a.displayName), ['Bedroom', 'Office']);
  assert.deepEqual(fixed.calls.removed.map(a => a.displayName), ['Removed']);
});

for (const [option, subtype] of [['showStop', '3'], ['showIntermediate1', '1'], ['showIntermediate2', '2']]) {
  test(`${option} preserves legacy truthy/falsy settings without disabling shutters`, t => {
    for (const value of ['true', 'false', 1, 0, null]) {
      const settings = {...config, shutters: [{name: 'Bedroom', device: 0, [option]: value}]};
      const next = setup(t, settings); next.launch();
      assert.deepEqual(next.calls.requested, [0]);
      assert.deepEqual(next.calls.errors, []);
      assert.equal(next.calls.warnings.length, 1);
      assert.ok(next.calls.warnings[0].includes(option));
      assert.match(next.calls.warnings[0], /shutters\[0\].*Bedroom.*legacy/);
      assert.equal(!!next.calls.registered[0].getServiceById(next.api.hap.Service.Switch, subtype), !!value);
      assert.equal(settings.shutters[0][option], value, 'Do not mutate the supplied config');
      next.api.emit('shutdown');
    }
  });
}

test('legacy string button flags keep cached switches and their identities', t => {
  const first = setup(t); first.launch();
  const cached = restore(first.calls.registered[0]); first.api.emit('shutdown');
  const stop = cached.getServiceById(first.api.hap.Service.Switch, '3');
  const next = setup(t, {...config, shutters: [{name: 'Bedroom', device: 0, showStop: 'true'}]}, [cached]); next.launch();
  assert.deepEqual(next.calls.requested, [0]);
  assert.deepEqual(next.calls.removed, []);
  assert.equal(cached.getServiceById(next.api.hap.Service.Switch, '3'), stop);
});

test('only opted-in shutters recall Position 1 at 10% and learn their own calibration across restarts', async t => {
  const { SerialPort } = await import('serialport');
  let receive;
  const writes = [];
  t.mock.method(SerialPort.prototype, 'open', function (done) { receive = this.emit.bind(this, 'data'); done(); });
  let failure;
  t.mock.method(SerialPort.prototype, 'write', (xml, done) => {
    writes.push(xml);
    done();
    if (xml.includes('command.device')) { receive(failure ?? successfulResultFor(xml)); }
  });
  t.mock.method(SerialPort.prototype, 'drain', done => done());
  const settings = {...config, shutters: [
    {name: 'Window', device: 0, enableVentilation: true},
    {name: 'Door', device: 1, enableVentilation: true},
    {name: 'Other window', device: 2},
  ]};
  const first = setup(t, settings);
  first.launch();
  const { Service, Characteristic } = first.api.hap;
  const current = accessory => accessory.getService(Service.WindowCovering).getCharacteristic(Characteristic.CurrentPosition);
  const target = accessory => accessory.getService(Service.WindowCovering).getCharacteristic(Characteristic.TargetPosition);
  const event = (id, status, value, goal = 0) => {
    const ints = [id, status, value, goal, 32].map(n => `<int>${n}</int>`).join('');
    receive(`<methodCall><methodName>selve.GW.event.device</methodName><array>${ints}</array></methodCall>`);
  };
  const tiles = first.calls.registered;
  assert.deepEqual(writes, []);
  await Promise.all(tiles.map(tile => target(tile).handleSetRequest(10)));
  const positions = [57671, 52428];
  for (const [id, tile] of tiles.slice(0, 2).entries()) {
    assert.ok(writes[id].includes(`<int>${id}</int><int>3</int><int>1</int><int>0</int>`));
    event(id, 3, 20000, positions[id]);
    event(id, 1, positions[id]);
    assert.equal(await current(tile).handleGetRequest(), 10);
    assert.equal(await target(tile).handleGetRequest(), 10);
  }
  assert.ok(writes[2].includes('<int>2</int><int>7</int><int>1</int><int>58981</int>'));
  event(2, 3, 20000, positions[1]);
  event(2, 1, positions[1]);
  assert.equal(await current(tiles[2]).handleGetRequest(), 20);
  assert.equal(await target(tiles[2]).handleGetRequest(), 20);
  assert.deepEqual(first.calls.updated, tiles.slice(0, 2));
  await target(tiles[0]).handleSetRequest(50);
  event(0, 2, 43000, 32040);
  failure = commandResult([], [0]);
  await assert.rejects(target(tiles[0]).handleSetRequest(10), e => e === first.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  failure = undefined;
  event(0, 2, 32300, 32040);
  event(0, 1, 32040, 32040);
  const cached = tiles.map(restore);
  first.api.emit('shutdown');

  const next = setup(t, {...settings, ventilationPercent: 5}, cached);
  next.launch();
  await target(cached[0]).handleSetRequest(100);
  for (const [id, tile] of cached.slice(0, 2).entries()) {
    event(id, 1, 0);
    assert.equal(current(tile).value, 100);
    await requestUpdate.call(next.calls.usb[0], id);
    const ints = [id, 1, positions[id], 0, 32].map(n => `<int>${n}</int>`).join('');
    receive(`<methodResponse><array><string>selve.GW.device.getValues</string>${ints}</array></methodResponse>`);
    assert.equal(await current(tile).handleGetRequest(), 5);
    assert.equal(target(tile).value, 5);
  }
  next.api.emit('shutdown');

  const changed = setup(t, {...settings, ventilationPercent: 10, shutters: [
    {name: 'Window', device: 2, enableVentilation: true},
    {name: 'Door', device: 1, enableVentilation: false},
  ]}, cached.slice(0, 2).map(restore));
  changed.launch();
  await target(changed.calls.updated[1]).handleSetRequest(10);
  assert.ok(writes.at(-1).includes('<int>1</int><int>7</int><int>1</int><int>58981</int>'));
  event(2, 1, positions[0]);
  assert.equal(current(changed.calls.updated[0]).value, 12);
  event(1, 1, positions[1]);
  assert.equal(current(changed.calls.updated[1]).value, 20);
});

test('a new alias retains calibration after the original tile is removed', t => {
  const original = {name: 'Office', device: 4, enableVentilation: true};
  const alias = {...original, name: 'Window'};
  const first = setup(t, {...config, shutters: [original]});
  first.launch();
  const cached = restore(first.calls.registered[0]);
  cached.context.ventilation = {device: 4, preset: 1, position: 57534};
  first.api.emit('shutdown');

  const second = setup(t, {...config, shutters: [alias, original]}, [cached]);
  second.launch();
  const copy = restore(second.calls.registered[0]);
  second.api.emit('shutdown');

  let reading;
  t.mock.method(USBRfService.prototype, 'setVentilation', (device, calibration) => {
    reading = calibration.toHome(57534);
  });
  const last = setup(t, {...config, shutters: [alias]}, [restore(cached), copy]);
  last.launch();
  assert.equal(reading, 10);
});

test('shared motors require every tile to opt in and malformed settings never enable calibration', t => {
  const configured = [];
  t.mock.method(USBRfService.prototype, 'setVentilation', (device, calibration) => {
    configured.push([device, calibration.percent]);
  });
  const { calls, launch } = setup(t, {...config, ventilationPercent: 15, shutters: [
    {name: 'Window', device: 0, enableVentilation: true},
    {name: 'Window alias', device: 0},
    {name: 'Door', device: 1, enableVentilation: true},
    {name: 'Door alias', device: 1, enableVentilation: true},
    {name: 'Other window', device: 2, enableVentilation: 'true'},
    {name: 'Other door', device: 3},
    {name: 'Other door alias', device: 3, enableVentilation: true},
  ]});
  launch();
  assert.deepEqual(configured, [[1, 15]]);
  assert.ok(calls.warnings.some(message => message.includes('enableVentilation must be a boolean')));
  assert.equal(calls.warnings.filter(message => message.includes('Ventilation disabled')).length, 2);
});

test('out-of-range ventilation settings leave the default slider active', async t => {
  const { calls, launch } = setup(t, {...config, ventilationPercent: 100});
  launch();
  assert.match(calls.warnings[0], /ventilationPercent/);
  assert.deepEqual(calls.requested, [0]);
});
