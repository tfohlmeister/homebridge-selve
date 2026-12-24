import assert from 'node:assert/strict';
import { test } from 'node:test';
import Ajv from 'ajv';
import config from '../config.schema.json' with { type: 'json' };
import pkg from '../package.json' with { type: 'json' };

test('Homebridge can link to the plugin homepage', () => {
  assert.match(pkg.homepage, /^https:\/\//);
});

test('the settings form defaults to 10% and requires explicit per-shutter opt-in', () => {
  const validate = new Ajv({useDefaults: true}).compile(config.schema);
  const settings = {name: 'Selve', usbPort: '/dev/mock', shutters: [{name: 'Window', device: 0}]};
  assert.ok(validate(settings));
  assert.equal(settings.ventilationPercent, 10);
  assert.equal(settings.shutters[0].enableVentilation, false);
  settings.shutters[0].enableVentilation = true;
  assert.ok(validate(settings));
  for (const ventilationPercent of [0, 10.5, 100, '10']) {
    assert.equal(validate({...settings, ventilationPercent}), false);
  }
  settings.shutters[0].enableVentilation = 'false';
  assert.equal(validate(settings), false);
});

test('each optional button can have a short custom name in the settings form', () => {
  const validate = new Ajv().compile(config.schema);
  for (const field of ['intermediate1Name', 'intermediate2Name', 'stopName']) {
    const shutter = {name: 'Bedroom', device: 0};
    const settings = {name: 'Selve', usbPort: '/dev/mock', shutters: [shutter]};
    for (const value of ['Dzień', '', 'x'.repeat(64)]) {
      shutter[field] = value;
      assert.ok(validate(settings));
    }
    for (const value of [false, 42, 'x'.repeat(65)]) {
      shutter[field] = value;
      assert.equal(validate(settings), false);
    }
  }
});

test('Homebridge can identify the plugin and its HomeKit transport', () => {
  assert.ok(pkg.keywords.includes('homebridge-plugin'));
  assert.ok(pkg.keywords.includes('supports-hap'));
});

test('the settings form requires platform and shutter details but allows an empty setup and optional buttons', () => {
  const validate = new Ajv().compile(config.schema);
  const platform = {name: 'Selve', usbPort: '/dev/mock'};
  const shutter = {name: 'Bedroom', device: 0};
  assert.ok(validate(platform));
  assert.ok(validate({...platform, shutters: []}));
  assert.ok(validate({...platform, shutters: [shutter]}));
  assert.ok(validate({...platform, shutters: [{...shutter, showStop: true}]}));
  assert.equal(validate({name: platform.name}), false);
  assert.equal(validate({usbPort: platform.usbPort}), false);
  assert.equal(validate({...platform, shutters: [{name: shutter.name}]}), false);
  assert.equal(validate({...platform, shutters: [{device: shutter.device}]}), false);
});
