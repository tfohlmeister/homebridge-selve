import assert from 'node:assert/strict';
import { test } from 'node:test';
import Ajv from 'ajv';
import config from '../config.schema.json' with { type: 'json' };
import pkg from '../package.json' with { type: 'json' };

test('Homebridge can link to the plugin homepage', () => {
  assert.match(pkg.homepage, /^https:\/\//);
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
