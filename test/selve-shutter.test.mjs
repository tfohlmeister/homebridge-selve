import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import process from "node:process";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { SelveShutter } from "../dist/selve-shutter-accessory.js";
import { commandResult } from "./fixtures/command-result.mjs";
import {
  USBRfService, convertPositionToCommeo, createMovePositionCommand, createRequestUpdateCommand, createStopCommand,
} from "../dist/util/usb-rf.service.js";

// Use the HAP implementation belonging to the Homebridge version under test.
const require = createRequire(import.meta.url);
const homebridgeRequire = createRequire(require.resolve("homebridge"));
let hap;
try { hap = homebridgeRequire("@homebridge/hap-nodejs"); }
catch { hap = homebridgeRequire("hap-nodejs"); }
const { PlatformAccessory } = await import(pathToFileURL(join(dirname(require.resolve("homebridge")), "platformAccessory.js")));
const makeAccessory = name => new PlatformAccessory(name, hap.uuid.generate(`selve:${name}`));
const log = { debug() {}, info() {}, warn() {}, error() {} };
function setup(options = {}) {
  const calls = [];
  const usb = {
    eventEmitter: new EventEmitter(),
    hasQueuedSlider() { return false; },
    async requestUpdate(device) { calls.push(["update", device]); },
    async sendMovePosition(...args) { calls.push(["move", ...args]); },
    async sendStop(device) { calls.push(["stop", device]); },
    async sendMoveIntermediatePosition(...args) { calls.push(["intermediate", ...args]); },
  };
  const shutter = new SelveShutter(hap, log, { name: "Livingroom", device: 4, ...options }, usb, makeAccessory("Livingroom"));
  const covering = shutter.getServices().find(s => s.UUID === hap.Service.WindowCovering.UUID);
  return {shutter, covering, usb, calls};
}
function report(usb, CurrentPosition = 50, PositionState = 2) {
  usb.eventEmitter.emit("4", {CurrentPosition, PositionState, ObstructionDetected: false});
}

test("remote movement notifies HomeKit in both directions without exceeding position bounds", () => {
  const {covering, usb} = setup();
  const current = covering.getCharacteristic(hap.Characteristic.CurrentPosition);
  const target = covering.getCharacteristic(hap.Characteristic.TargetPosition);
  report(usb, 0, 2);
  report(usb, 0, 1);
  assert.equal(current.value, 0);
  report(usb, 60, 1);
  assert.equal(current.value, 59);
  assert.equal(target.value, 60);
  report(usb, 100, 2);
  report(usb, 100, 0);
  assert.equal(current.value, 100);
  report(usb, 40, 0);
  assert.equal(current.value, 41);
  assert.equal(target.value, 40);
  usb.eventEmitter.emit("shutdown");
});

test("preserves accessory names and optional service subtypes", () => {
  const {shutter, calls} = setup({showIntermediate1: true, showIntermediate2: true, showStop: true});
  assert.equal(shutter.name, "Livingroom");
  assert.deepEqual(shutter.getServices().map(s => [s.UUID, s.subtype]), [
    [hap.Service.AccessoryInformation.UUID, undefined],
    [hap.Service.WindowCovering.UUID, undefined],
    [hap.Service.Switch.UUID, "1"], [hap.Service.Switch.UUID, "2"], [hap.Service.Switch.UUID, "3"],
  ]);
  assert.deepEqual(calls, [["update", 4]]);
});

test("reports unavailable until a receiver status arrives, and after a USB failure", async () => {
  const {covering, usb} = setup();
  const current = covering.getCharacteristic(hap.Characteristic.CurrentPosition);
  await assert.rejects(current.handleGetRequest(), e => e === hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  report(usb, 35);
  assert.equal(await current.handleGetRequest(), 35);
  usb.eventEmitter.emit("unavailable");
  await assert.rejects(current.handleGetRequest(), e => e === hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  report(usb, 40);
  assert.equal(await current.handleGetRequest(), 40);
});

test("supports USB failure notifications for all 64 shutters without listener warnings", async () => {
  const usb = new USBRfService(log, "/dev/mock");
  usb.requestUpdate = async () => {};
  const warnings = [];
  const onWarning = warning => {
    if (warning.name === "MaxListenersExceededWarning" && warning.emitter === usb.eventEmitter) {
      warnings.push(warning);
    }
  };
  process.on("warning", onWarning);
  try {
    const positions = Array.from({length: 64}, (_, device) => {
      const shutter = new SelveShutter(hap, log, {name: `Shutter ${device}`, device}, usb, makeAccessory(`Shutter ${device}`));
      const covering = shutter.getServices().find(s => s.UUID === hap.Service.WindowCovering.UUID);
      usb.eventEmitter.emit(String(device), {CurrentPosition: 50, PositionState: 2, ObstructionDetected: false});
      return covering.getCharacteristic(hap.Characteristic.CurrentPosition);
    });
    for (const position of positions) {
      assert.equal(await position.handleGetRequest(), 50);
    }
    usb.eventEmitter.emit("unavailable");
    for (const position of positions) {
      await assert.rejects(position.handleGetRequest(), e => e === hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }
    await setImmediate();
    assert.equal(warnings.length, 0);
  } finally {
    process.removeListener("warning", onWarning);
    usb.shutdown();
  }
});

test("sends the configured device and target; restores the previous target on failure", async () => {
  const {covering, usb, calls} = setup();
  report(usb, 35);
  const target = covering.getCharacteristic(hap.Characteristic.TargetPosition);
  await target.handleSetRequest(70);
  assert.deepEqual(calls.at(-1), ["move", 4, 70]);
  usb.sendMovePosition = async () => {throw new Error("USB unavailable");};
  await assert.rejects(target.handleSetRequest(10));
  assert.equal(await target.handleGetRequest(), 70);
});

test("tracks receiver movement and synchronizes the target when stopped", async () => {
  const {covering, usb} = setup();
  report(usb, 65, 0);
  assert.equal(await covering.getCharacteristic(hap.Characteristic.PositionState).handleGetRequest(), 0);
  report(usb, 60, 2);
  assert.equal(await covering.getCharacteristic(hap.Characteristic.TargetPosition).handleGetRequest(), 60);
});

test("optional buttons issue the right commands and ignore off writes", async () => {
  const {shutter, calls} = setup({showIntermediate1: true, showIntermediate2: true, showStop: true});
  for (const service of shutter.getServices().filter(s => s.UUID === hap.Service.Switch.UUID)) {
    const on = service.getCharacteristic(hap.Characteristic.On);
    await on.handleSetRequest(true);
    await on.handleSetRequest(false);
  }
  assert.deepEqual(calls, [["update",4],["intermediate",4,1],["intermediate",4,2],["stop",4]]);
});

test("retries missing replies with capped backoff, stops on state, and cancels on shutdown", async t => {
  t.mock.timers.enable({apis: ["setTimeout"]});
  const {usb, calls} = setup();
  await setImmediate();
  for (const delay of [1000, 2000, 4000, 8000, 16000, 30000, 30000]) {
    const before = calls.length;
    t.mock.timers.tick(delay - 1);
    await setImmediate();
    assert.equal(calls.length, before);
    t.mock.timers.tick(1);
    await setImmediate();
    assert.equal(calls.length, before + 1);
  }
  report(usb);
  const recovered = calls.length;
  t.mock.timers.tick(60000);
  await setImmediate();
  assert.equal(calls.length, recovered);
  usb.eventEmitter.emit("unavailable");
  t.mock.timers.tick(1000);
  await setImmediate();
  assert.equal(calls.length, recovered + 1);
  usb.eventEmitter.emit("shutdown");
  t.mock.timers.tick(60000);
  await setImmediate();
  assert.equal(calls.length, recovered + 1);
});

test("does not accumulate retries while a status write is queued", async t => {
  t.mock.timers.enable({apis: ["setTimeout"]});
  const {usb, calls} = setup();
  await setImmediate();
  let finish;
  usb.requestUpdate = () => {
    calls.push(["pending"]);
    return new Promise(resolve => { finish = resolve; });
  };
  t.mock.timers.tick(1000);
  await setImmediate();
  for (let i = 0; i < 3; i++) {
    usb.eventEmitter.emit("unavailable");
    t.mock.timers.tick(30000);
    await setImmediate();
  }
  assert.equal(calls.length, 2);
  usb.eventEmitter.emit("shutdown");
  finish();
  await setImmediate();
  t.mock.timers.tick(60000);
  await setImmediate();
  assert.equal(calls.length, 2);
});

test("a failed move preserves a newer stopped status or newer target", async () => {
  const {covering, usb} = setup();
  report(usb, 35);
  const target = covering.getCharacteristic(hap.Characteristic.TargetPosition);
  let fail;
  usb.sendMovePosition = () => new Promise((_, reject) => { fail = reject; });
  const failure = assert.rejects(target.handleSetRequest(70));
  report(usb, 70);
  fail(new Error("USB disconnected"));
  await failure;
  assert.equal(await target.handleGetRequest(), 70);
  const secondFailure = assert.rejects(target.handleSetRequest(10));
  usb.sendMovePosition = async () => {};
  await target.handleSetRequest(80);
  fail(new Error("Earlier command failed"));
  await secondFailure;
  assert.equal(await target.handleGetRequest(), 80);
  usb.eventEmitter.emit("shutdown");
});

test("failed momentary controls reset and accept another press", async t => {
  t.mock.timers.enable({apis: ["setTimeout"]});
  const {shutter, usb} = setup({showIntermediate1: true, showIntermediate2: true, showStop: true});
  usb.sendMoveIntermediatePosition = usb.sendStop = async () => { throw new Error("USB disconnected"); };
  for (const service of shutter.getServices().filter(s => s.UUID === hap.Service.Switch.UUID)) {
    const on = service.getCharacteristic(hap.Characteristic.On);
    for (let press = 0; press < 2; press++) {
      on.updateValue(true);
      await assert.rejects(on.handleSetRequest(true));
      t.mock.timers.tick(500);
      assert.equal(await on.handleGetRequest(), false);
    }
  }
  usb.eventEmitter.emit("shutdown");
});

for (const failure of ["disconnect", "write timeout"]) {
  test(`recovers from ${failure} using status reads without HomeKit writes`, async t => {
    t.mock.timers.enable({apis: ["setTimeout"]});
    let absent = false;
    let dropReply = false;
    const ports = [];
    class Port extends EventEmitter {
      isOpen = false;
      writes = [];
      open(cb) { this.isOpen = !absent; cb(absent ? new Error("Missing USB") : undefined); }
      close(cb) { this.isOpen = false; this.emit("close"); cb(); }
      drain(cb) { cb(); }
      write(data, cb) {
        this.writes.push(data);
        if (failure === "write timeout" && data.includes("command.device")) { return; }
        if (!dropReply) {
          const device = /<int>(\d+)<\/int>/.exec(data)[1];
          this.emit("data", `<methodResponse><array><string>selve.GW.device.getValues</string><int>${device}</int><int>1</int><int>32768</int></array></methodResponse>`);
        }
        cb();
      }
    }
    const warnings = [];
    const record = (...args) => warnings.push(args.join(" "));
    const logger = {...log, warn: record, error: record};
    const usb = new USBRfService(logger, "/dev/mock", {
      commandDelayMs: 0, timeoutMs: 100,
      serialPortFactory: () => { const port = new Port(); ports.push(port); return port; },
    });
    const currents = Array.from({length: 64}, (_, device) => {
      const shutter = new SelveShutter(hap, logger, {name: `Shutter ${device}`, device}, usb, makeAccessory(`Shutter ${device}`));
      return shutter.getServices().find(s => s.UUID === hap.Service.WindowCovering.UUID)
        .getCharacteristic(hap.Characteristic.CurrentPosition);
    });
    const advance = async ms => { t.mock.timers.tick(ms); await setImmediate(); };
    const drainQueue = async () => { for (let i = 0; i < 70; i++) { await advance(0); } };
    try {
      await drainQueue();
      for (const current of currents) { assert.equal(await current.handleGetRequest(), 50); }
      if (failure === "disconnect") {
        absent = true;
        ports[0].emit("error", new Error("USB removed"));
      } else {
        const rejected = assert.rejects(usb.sendMovePosition(0, 70), /timeout/i);
        await drainQueue();
        await advance(100);
        await rejected;
      }
      for (const current of currents) {
        await assert.rejects(current.handleGetRequest(), e => e === hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
      }
      await advance(1000);
      await drainQueue();
      assert.equal(warnings.length, 1, "all 64 shutters share one outage warning");
      assert.ok(warnings[0].includes("/dev/mock"));
      assert.match(warnings[0], failure === "disconnect" ? /USB removed/ : /timeout/i);
      absent = false;
      dropReply = true;
      await advance(2000);
      await drainQueue();
      dropReply = false;
      await advance(4000);
      await drainQueue();
      for (const current of currents) { assert.equal(await current.handleGetRequest(), 50); }
      assert.ok(ports.length > 1);
      assert.ok(ports.slice(1).flatMap(p => p.writes).every(xml => xml.includes("getValues")));
      assert.equal(warnings.length, 1);
      ports.at(-1).emit("close");
      assert.equal(warnings.length, 2, "a new disconnect after recovery warns again");
    } finally { usb.shutdown(); }
  });
}

// Keep USB drain, gateway acceptance, command results and motor reports independent.
async function gateway(t, options = {}) {
  t.mock.timers.enable({apis: ["setTimeout", "Date"]});
  const writes = [];
  const port = new EventEmitter();
  const receive = xml => port.emit("data", xml);
  let position = 50;
  let status = 1;
  const values = (status, percent, destination = 100, flags = 32) =>
    [4, status, convertPositionToCommeo(percent), convertPositionToCommeo(destination), flags, 0]
      .map(n => `<int>${n}</int>`).join("");
  port.open = done => { port.isOpen = true; done(); };
  port.close = done => { port.isOpen = false; done(); };
  port.drain = done => done();
  port.write = (xml, done) => {
    writes.push(xml);
    done();
    if (xml === createRequestUpdateCommand(4) && status !== undefined) {
      receive(`<methodResponse><array><string>selve.GW.device.getValues</string>${values(status, position)}<string>Office</string></array></methodResponse>`);
    }
  };
  const warnings = [];
  const errors = [];
  const diagnostics = [];
  const logger = {...log, info: message => diagnostics.push(message),
    warn: (...args) => warnings.push(args.join(" ")), error: (...args) => errors.push(args.join(" "))};
  const usb = new USBRfService(logger, "/dev/mock", {serialPortFactory: () => port});
  t.after(() => usb.shutdown());
  const accessory = makeAccessory("Office");
  new SelveShutter(hap, logger, {name: "Office", device: 4, showStop: true, ...options}, usb, accessory);
  const covering = accessory.getService(hap.Service.WindowCovering);
  const current = covering.getCharacteristic(hap.Characteristic.CurrentPosition);
  const target = covering.getCharacteristic(hap.Characteristic.TargetPosition);
  const state = covering.getCharacteristic(hap.Characteristic.PositionState);
  const stop = accessory.getServiceById(hap.Service.Switch, "3").getCharacteristic(hap.Characteristic.On);
  const advance = async ms => {
    await setImmediate();
    for (let elapsed = 0; elapsed < ms; elapsed += 500) {
      t.mock.timers.tick(Math.min(500, ms - elapsed));
      await setImmediate();
    }
  };
  await advance(500);
  assert.deepEqual(writes.splice(0), [createRequestUpdateCommand(4)]);
  assert.equal(await current.handleGetRequest(), 50);
  return {
    usb, writes, warnings, errors, diagnostics, receive, advance, target, stop, accessory, port,
    reply(percent, state = 1, destination) {
      receive(`<methodResponse><array><string>selve.GW.device.getValues</string>${values(state, percent, destination)}</array></methodResponse>`);
    },
    snapshot: () => Promise.all([current, target, state].map(c => c.handleGetRequest())),
    dropReplies() { status = undefined; },
    movingAt(percent) { position = percent; status = 2; },
    settleAt(percent) { position = percent; status = 1; },
    response(accepted = 1) {
      receive(`<methodResponse><array><string>selve.GW.command.device</string><int>${accepted}</int></array></methodResponse>`);
    },
    event(status, percent, destination, flags) {
      receive(`<methodCall><methodName>selve.GW.event.device</methodName><array>${values(status, percent, destination, flags)}<string>Office</string><int>1</int></array></methodCall>`);
    },
  };
}

const syntaxFault = "<methodResponse><fault><array><string>Syntax error!</string><int>8</int></array></fault></methodResponse>";

for (const age of [2999, 3000, 3177]) {
  for (const result of ["success", "failure", "missing"]) {
    test(`Stop after an anonymous fault with a ${age} ms old read and ${result} result`, async t => {
      const g = await gateway(t);
      g.dropReplies();
      await g.usb.requestUpdate(3);
      await g.advance(age - 137);
      const stop = g.stop.handleSetRequest(true).catch(error => error);
      await g.advance(137);
      g.receive(syntaxFault);
      g.event(1, 53);
      await g.advance(63);
      if (result === "success") g.receive(commandResult([4], [], 0));
      if (result === "failure") g.receive(commandResult([], [4], 0));
      await g.advance(2800);
      assert.equal(await stop, result === "success" ? undefined : hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
      assert.match(g.errors[0], new RegExp(`readAge=${age}ms`));
      if (result === "success") assert.ok(g.diagnostics.some(line => line.includes("success after fault")));
      if (result === "failure") assert.match(g.warnings[0], /command 0 failed/);
      assert.deepEqual(g.writes, [createRequestUpdateCommand(3), createStopCommand(4)]);
    });
  }
}

for (const age of [5999, 6000, 6001, 60000]) {
  test(`a fault with a ${age} ms old read cannot reject a confirmed Stop`, async t => {
    const g = await gateway(t);
    await g.usb.requestUpdate(3);
    await g.advance(age - 137);
    const stop = g.stop.handleSetRequest(true).catch(error => error);
    await g.advance(137);
    g.receive(syntaxFault);
    await g.advance(63);
    g.receive(commandResult([4], [], 0));
    assert.equal(await stop, undefined);
    assert.deepEqual(g.warnings, []);
  });
}

for (const failureFirst of [true, false]) {
  test(`a fault before a replacement Stop cannot transfer success, failure first=${failureFirst}`, async t => {
    const g = await gateway(t);
    await g.usb.requestUpdate(3);
    await g.advance(5863);
    const first = g.stop.handleSetRequest(true).catch(error => error);
    await g.advance(137);
    g.receive(syntaxFault);
    await g.advance(103);
    const second = g.stop.handleSetRequest(true).catch(error => error);
    await g.advance(260);
    assert.deepEqual(g.writes.slice(1), [createStopCommand(4), createStopCommand(4)]);
    const success = commandResult([4], [], 0);
    const failure = commandResult([], [4], 0);
    g.event(1, 53);
    await g.advance(100);
    g.receive(failureFirst ? failure : success);
    await g.advance(150);
    g.receive(failureFirst ? success : failure);
    await g.advance(2750);
    assert.equal(await second, hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    assert.equal(await first, undefined);
    assert.match(g.warnings[0], /command 0 failed/);
  });
}

test("one answer to two scheduled reads leaves a possible source for a late fault", async t => {
  const g = await gateway(t);
  g.dropReplies();
  await confirmedMove(g, 60);
  await g.advance(3100);
  assert.equal(g.writes.filter(xml => xml === createRequestUpdateCommand(4)).length, 2);
  g.reply(60);
  await g.advance(500);
  const move = g.target.handleSetRequest(70).catch(error => error);
  await g.advance(137);
  g.receive(syntaxFault);
  g.receive(commandResult([4], [], 7));
  assert.equal(await move, undefined);
  assert.match(g.errors[0], /readAge=\d+ms/);
  assert.deepEqual(await g.snapshot(), [60, 70, 2]);
});

for (const order of [
  "fault failure stopped", "fault stopped failure", "failure fault stopped",
  "failure stopped fault", "stopped fault failure", "stopped failure fault",
]) {
  test(`repeated Stop cannot recover from two failures in order ${order}`, async t => {
    const g = await gateway(t);
    const first = g.stop.handleSetRequest(true);
    await g.advance(0);
    const second = g.stop.handleSetRequest(true).catch(error => error);
    await g.advance(500);
    await first;
    for (const step of order.split(" ")) {
      if (step === "fault") g.receive(syntaxFault);
      if (step === "failure") g.receive(commandResult([], [4], 0));
      if (step === "stopped") g.event(1, 53);
    }
    await g.advance(3000);
    assert.equal(await second, hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    assert.match(g.warnings[0], /command 0 failed/);
  });
}

test("a stopped event cannot hide a failed unacknowledged replacement Stop", async t => {
  const g = await gateway(t);
  const first = g.stop.handleSetRequest(true);
  await g.advance(0);
  const second = communicationFailure(g.stop.handleSetRequest(true));
  await g.advance(500);
  await first;
  g.receive(commandResult([], [4], 0));
  g.event(1, 53);
  await g.advance(3000);
  await second;
  assert.match(g.warnings[0], /command 0 failed/);
});

test("both positive results settle overlapping Stops after a fault without waiting for feedback", async t => {
  const g = await gateway(t);
  const first = g.stop.handleSetRequest(true);
  await g.advance(0);
  const second = g.stop.handleSetRequest(true);
  await g.advance(500);
  await first;
  g.receive(syntaxFault);
  g.receive(commandResult([4], [], 0));
  g.receive(commandResult([4], [], 0));
  await second;
  assert.deepEqual(g.warnings, []);
});

for (const reply of ["fault", "rejection"]) {
  test(`two motors cannot both recover on stopped feedback after one anonymous ${reply}`, async t => {
    const g = await gateway(t);
    const stops = Promise.allSettled([g.usb.sendStop(4), g.usb.sendStop(5)]);
    await g.advance(637);
    if (reply === "fault") g.receive(syntaxFault);
    else g.response(0);
    g.event(1, 53);
    g.receive("<methodCall><methodName>selve.GW.event.device</methodName><array>" +
      "<int>5</int><int>1</int><int>33000</int><int>33000</int><int>32</int></array></methodCall>");
    await g.advance(3000);
    assert.deepEqual((await stops).map(result => result.status), ["rejected", "rejected"]);
  });
}

test("a late acknowledgement cannot make stopped feedback clear a gateway fault", async t => {
  const g = await gateway(t);
  const move = g.usb.sendMovePosition(5, 80);
  await g.advance(100);
  g.receive(commandResult([5], [], 7));
  await move;
  const stop = g.stop.handleSetRequest(true).catch(error => error);
  await g.advance(500);
  g.response();
  g.receive(syntaxFault);
  g.event(1, 53);
  await g.advance(3000);
  assert.equal(await stop, hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
});

test("a late acknowledgement cannot redirect a rejection to another motor's successful Stop", async t => {
  const g = await gateway(t);
  const prior = g.usb.sendStop(6);
  await g.advance(100);
  g.receive(commandResult([6], [], 0));
  await prior;
  const stops = Promise.allSettled([g.usb.sendStop(4), g.usb.sendStop(5)]);
  await g.advance(500);
  g.response();
  await g.advance(500);
  g.response(0);
  g.event(1, 53);
  g.receive(commandResult([5], [], 0));
  await g.advance(3000);
  assert.deepEqual((await stops).map(result => result.status), ["rejected", "fulfilled"]);
});

test("a late success from a superseded Stop cannot clear an ambiguous fault", async t => {
  const g = await gateway(t);
  g.dropReplies();
  await g.usb.requestUpdate(3);
  await g.advance(500);
  const first = g.stop.handleSetRequest(true);
  await g.advance(100);
  g.response();
  const second = communicationFailure(g.stop.handleSetRequest(true));
  await g.advance(500);
  await first;
  g.receive(syntaxFault);
  g.receive(commandResult([4], [], 0));
  g.event(1, 53);
  await g.advance(3000);
  await second;
});

test("an ambiguous fault cannot be cleared by slider motion alone", async t => {
  const g = await gateway(t);
  g.dropReplies();
  await g.usb.requestUpdate(3);
  const move = communicationFailure(g.target.handleSetRequest(80));
  await g.advance(550);
  g.receive(syntaxFault);
  g.event(2, 55, 80);
  await g.advance(3000);
  await move;
});

for (const device of [4, 63]) {
  test(`late fault from a read on device ${device} cannot reject an acknowledged slider`, async t => {
    const g = await gateway(t);
    g.dropReplies();
    await g.usb.requestUpdate(device);
    const move = g.target.handleSetRequest(60).catch(error => error);
    await g.advance(510);
    g.receive(syntaxFault);
    await g.advance(12);
    g.response();
    g.receive(commandResult([4], [], 7));
    assert.equal(await move, undefined);
    assert.equal(g.target.value, 60);
    assert.deepEqual(g.warnings, []);
    assert.deepEqual(g.writes, [createRequestUpdateCommand(device), createMovePositionCommand(4, 60)]);
    assert.match(g.errors[0], /Syntax error!.*USB trace.*command.device\(4,7,1,26214\).*drain.*fault code=8/);
    assert.doesNotMatch(g.errors[0], /rejected a command/);
  });
}

for (const outcome of ["rejected", "motor failure", "no result", "success without ACK"]) {
  test(`unattributed fault with an outstanding read respects ${outcome}`, async t => {
    const g = await gateway(t);
    g.dropReplies();
    await g.usb.requestUpdate(4);
    const move = g.target.handleSetRequest(60).catch(error => error);
    await g.advance(500);
    g.receive(syntaxFault);
    await g.advance(10);
    assert.equal(g.warnings.length, 0);
    if (outcome === "rejected") g.response(0);
    if (outcome === "motor failure") g.receive(commandResult([], [4], 7));
    if (outcome === "success without ACK") g.receive(commandResult([4], [], 7));
    if (outcome === "no result") {
      g.event(1, 60);
      await g.advance(2990);
    }
    if (outcome === "success without ACK") {
      assert.equal(await move, undefined);
    } else {
      assert.equal(await move, hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
      assert.match(g.warnings[0], outcome === "motor failure" ? /command 7 failed/ : /gateway/);
    }
    assert.equal(g.writes.length, 2);
  });
}

test("a genuine fault after all reads answered rejects immediately and does not poison the next move", async t => {
  const g = await gateway(t);
  await g.usb.requestUpdate(4);
  const move = communicationFailure(g.target.handleSetRequest(60));
  await g.advance(500);
  g.receive(syntaxFault);
  await move;
  assert.match(g.warnings[0], /gateway rejected/);
  const next = g.target.handleSetRequest(62);
  await g.advance(500);
  g.receive(commandResult([4], [], 7));
  await next;
  assert.equal(g.target.value, 62);
});

function communicationFailure(write) {
  return assert.rejects(write, error => error === hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
}

test("replaced sliders complete quietly but a real failure of the newest target reaches HomeKit", async t => {
  const g = await gateway(t);
  const moves = Promise.allSettled([85, 88, 82, 86].map(value => g.target.handleSetRequest(value)));
  await g.advance(500);
  assert.deepEqual(g.writes, [createMovePositionCommand(4, 86)]);
  assert.deepEqual(g.warnings, []);
  g.response();
  g.receive(commandResult([], [4], 7));
  const results = await moves;
  assert.deepEqual(results.map(r => r.status), ["fulfilled", "fulfilled", "fulfilled", "rejected"]);
  assert.equal(results[3].reason, hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  assert.equal(g.warnings.length, 1);
  assert.match(g.warnings[0], /command 7 failed/);
  assert.equal(g.target.value, 50);
  assert.equal(await g.target.handleGetRequest(), 50);
});

test("USB loss in a burst fails both outstanding moves and leaves only the replaced slider quiet", async t => {
  const g = await gateway(t);
  const active = g.target.handleSetRequest(85);
  await setImmediate();
  const moves = Promise.allSettled([active, g.target.handleSetRequest(88), g.target.handleSetRequest(82)]);
  g.port.emit("error", new Error("USB disconnected"));
  await g.advance(0);
  const failure = {status: "rejected", reason: hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE};
  assert.deepEqual(await moves, [failure, {status: "fulfilled", value: undefined}, failure]);
  assert.equal(g.warnings.filter(line => line.includes("Move failed")).length, 2);
  await communicationFailure(g.target.handleGetRequest());
  assert.deepEqual(g.writes, [createMovePositionCommand(4, 85)]);
});

test("Stop cancels queued presets and sliders quietly but reports its own failure", async t => {
  const g = await gateway(t, {showIntermediate1: true, showIntermediate2: true});
  const buttons = ["1", "2"].map(id => g.accessory.getServiceById(hap.Service.Switch, id).getCharacteristic(hap.Characteristic.On));
  const pending = Promise.allSettled([...buttons.map(b => b.handleSetRequest(true)), g.target.handleSetRequest(70)]);
  const stop = communicationFailure(g.stop.handleSetRequest(true));
  await g.advance(500);
  assert.deepEqual(g.writes, [createStopCommand(4)]);
  assert.deepEqual((await pending).map(r => r.status), ["fulfilled", "fulfilled", "fulfilled"]);
  assert.deepEqual(g.warnings, []);
  assert.equal(g.target.value, 50);
  g.response();
  g.receive(commandResult([], [4], 0));
  await stop;
  await g.advance(500);
  assert.equal(g.warnings.length, 1);
  assert.match(g.warnings[0], /command 0 failed/);
  for (const button of buttons) { assert.equal(button.value, false); }
});

test("Stop cancels unsent slider targets even if the original slider result arrives late", async t => {
  const g = await gateway(t);
  const first = g.target.handleSetRequest(80);
  await setImmediate();
  g.response();
  g.event(2, 55);
  const pending = Promise.allSettled([first, g.target.handleSetRequest(70), g.target.handleSetRequest(20)]);
  const stop = g.stop.handleSetRequest(true);
  await g.advance(500);
  const afterStop = [...g.writes];
  g.response();
  g.settleAt(60);
  g.receive(commandResult([4], [], 0));
  await g.advance(1000);
  g.receive(commandResult([], [4], 7));
  await g.advance(60000);
  await Promise.all([pending, stop]);
  assert.deepEqual(afterStop, [createMovePositionCommand(4, 80), createStopCommand(4)]);
  assert.deepEqual(await g.snapshot(), [60, 60, 2]);
  assert.deepEqual(g.writes, [...afterStop, createRequestUpdateCommand(4)]);
});

test("rapid slider changes keep only the newest unsent target across a delayed failure", async t => {
  const g = await gateway(t);
  const first = g.target.handleSetRequest(80);
  await setImmediate();
  g.response();
  const earlier = Promise.allSettled([first, g.target.handleSetRequest(70)]);
  const latest = g.target.handleSetRequest(20);
  g.event(1, 55);
  await g.advance(1500);
  g.receive(commandResult([], [4], 7));
  await g.advance(500);
  assert.equal(await g.target.handleGetRequest(), 20);
  g.response();
  g.receive(commandResult([4], [], 7));
  g.settleAt(20);
  g.event(1, 20);
  await g.advance(30000);
  const [results] = await Promise.all([earlier, latest]);
  assert.deepEqual(results, [
    {status: "rejected", reason: hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE},
    {status: "fulfilled", value: undefined},
  ]);
  assert.equal(g.warnings.length, 1);
  assert.match(g.warnings[0], /command 7 failed/);
  assert.deepEqual(await g.snapshot(), [20, 20, 2]);
  assert.deepEqual(g.writes, [createMovePositionCommand(4, 80), createMovePositionCommand(4, 20)]);
});

test("a stalled USB open expires the entire scene but retains Stop", async t => {
  const g = await gateway(t);
  let open;
  g.port.emit("error", new Error("USB lost"));
  g.port.open = done => { open = () => { g.port.isOpen = true; done(); }; };
  const expired = Promise.allSettled(Array.from({length: 16}, (_, id) => g.usb.sendMovePosition(id, 80)));
  await g.advance(8500);
  const stop = g.usb.sendStop(4);
  open();
  await setImmediate();
  g.receive(commandResult([4], [], 0));
  await g.advance(16000);
  await stop;
  for (const result of await expired) assert.match(result.reason.message, /expired/);
  assert.equal(g.writes[0], createStopCommand(4));
  assert.deepEqual(g.writes.filter(xml => xml.includes("command.device")), [createStopCommand(4)]);
});

for (const success of [true, false]) {
  test(`repeated Stop takes the next slot and a stopped poll settles an ambiguous result, success=${success}`, async t => {
    const g = await gateway(t);
    const first = g.stop.handleSetRequest(true);
    await g.advance(0);
    g.response();
    const next = g.stop.handleSetRequest(true).catch(error => error);
    await g.advance(500);
    assert.deepEqual(g.writes, [createStopCommand(4), createStopCommand(4)]);
    await first;
    g.response();
    g.receive(success ? commandResult([4], [], 0) : commandResult([], [4], 0));
    g.settleAt(53);
    await g.advance(3000);
    assert.equal(await next, undefined);
    assert.equal(g.warnings.length, 0);
    assert.deepEqual(await g.snapshot(), [53, 53, 2]);
  });
}

for (const presses of [2, 3]) {
  test(`late successes cannot mask a failed Stop after ${presses} presses`, async t => {
    const g = await gateway(t);
    g.movingAt(54);
    const previous = [];
    for (let i = 1; i < presses; i++) {
      previous.push(g.stop.handleSetRequest(true));
      await g.advance(0);
      g.response();
      await g.advance(500);
    }
    const last = communicationFailure(g.stop.handleSetRequest(true));
    await g.advance(0);
    await Promise.all(previous);
    g.response();
    for (let i = 1; i < presses; i++) g.receive(commandResult([4], [], 0));
    await g.advance(200);
    g.receive(commandResult([], [4], 0));
    await g.advance(3000);
    await last;
    assert.match(g.warnings[0], /command 0 failed/);
  });
}

for (const result of ["missing", "failure", "mixed"]) {
  test(`a delayed gateway rejection still blocks an unconfirmed replacement Stop (${result})`, async t => {
    const g = await gateway(t);
    const first = g.stop.handleSetRequest(true);
    await g.advance(0);
    const second = g.stop.handleSetRequest(true).catch(error => error);
    await g.advance(500);
    await first;
    g.response(0);
    g.response();
    if (result === "mixed") g.receive(commandResult([4], [], 0));
    if (result !== "missing") g.receive(commandResult([], [4], 0));
    g.settleAt(53);
    await g.advance(3000);
    assert.equal(await second, hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  });
}

for (const [fault, arrived] of [[false, 0], [false, 1], [true, 0], [true, 1]]) {
  test(`late Stop successes cannot hide a failed third press, fault=${fault}, earlier results=${arrived}`, async t => {
    const g = await gateway(t);
    const first = g.stop.handleSetRequest(true);
    await g.advance(0);
    const second = g.stop.handleSetRequest(true).catch(error => error);
    await g.advance(500);
    await first;
    if (fault) g.receive(syntaxFault);
    if (arrived) g.receive(commandResult([4], [], 0));
    g.event(1, 53);
    await g.advance(3000);
    assert.equal(await second, fault ? hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE : undefined);
    const third = g.stop.handleSetRequest(true).catch(error => error);
    await g.advance(100);
    for (let i = arrived; i < 2; i++) g.receive(commandResult([4], [], 0));
    g.receive(commandResult([], [4], 0));
    await g.advance(3000);
    assert.equal(await third, hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    assert.match(g.warnings.at(-1), /command 0 failed/);
  });
}

test("a delayed anonymous rejection of the first Stop cannot fail its replacement", async t => {
  const g = await gateway(t);
  const first = g.stop.handleSetRequest(true);
  await g.advance(0);
  const second = g.stop.handleSetRequest(true).catch(error => error);
  await g.advance(500);
  await first;
  g.response(0);
  g.response();
  g.receive(commandResult([4], [], 0));
  g.event(1, 55);
  await g.advance(3000);
  assert.equal(await second, undefined);
  assert.deepEqual(await g.snapshot(), [55, 55, 2]);
});

test("a new slider after Stop is protected from the interrupted slider's late success", async t => {
  const g = await gateway(t);
  const first = communicationFailure(g.target.handleSetRequest(80));
  await setImmediate();
  g.response();
  const stop = g.stop.handleSetRequest(true);
  await g.advance(500);
  g.response();
  g.receive(commandResult([4], [], 0));
  await stop;
  let settled = false;
  const next = g.target.handleSetRequest(35).catch(error => error).finally(() => { settled = true; });
  await g.advance(500);
  g.response();
  g.receive(commandResult([4], [], 7));
  await g.advance(500);
  assert.equal(settled, false);
  g.receive(commandResult([], [4], 7));
  g.settleAt(60);
  await g.advance(30000);
  await first;
  assert.equal(await next, hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  assert.deepEqual(await g.snapshot(), [60, 60, 2]);
});

async function confirmedMove(g, target) {
  const write = g.target.handleSetRequest(target);
  await g.advance(0);
  g.response();
  await g.advance(450);
  g.receive(commandResult([4], [], 7));
  await write;
}

test("a real obstruction at the starting position bypasses stale feedback filtering", async t => {
  const g = await gateway(t);
  const obstruction = g.accessory.getService(hap.Service.WindowCovering).getCharacteristic(hap.Characteristic.ObstructionDetected);
  await confirmedMove(g, 60);
  g.event(1, 50, 60, 16);
  assert.equal(g.target.value, 60);
  assert.equal(obstruction.value, false);
  g.event(1, 50, 60, 36);
  assert.equal(obstruction.value, true);
  assert.deepEqual(await g.snapshot(), [50, 50, 2]);
  g.event(1, 50);
  assert.equal(obstruction.value, false);
});

for (const flags of [33, 34, 36]) {
  for (const faultFirst of [true, false]) {
    test(`failed move recovers after transient flags ${flags} and a lost final event, fault first=${faultFirst}`, async t => {
      const g = await gateway(t);
      const failed = communicationFailure(g.target.handleSetRequest(74));
      await g.advance(137);
      g.response();
      await g.advance(786);
      if (faultFirst) g.event(1, 50, 50, flags);
      g.receive(commandResult([], [4], 7));
      if (!faultFirst) g.event(1, 50, 50, flags);
      await failed;
      assert.deepEqual(await g.snapshot(), [50, 50, 2]);
      assert.match(g.warnings[0], /command 7 failed/);
      g.event(2, 51, 74);
      g.movingAt(57);
      await g.advance(1200);
      g.settleAt(74);
      await g.advance(3000);
      assert.deepEqual(await g.snapshot(), [74, 74, 2]);
      assert.ok(g.diagnostics.some(line => line.includes(`status=1 flags=${flags}`)));
      await g.advance(120000);
      assert.deepEqual(g.writes, [createMovePositionCommand(4, 74), createRequestUpdateCommand(4), createRequestUpdateCommand(4)]);
    });
  }
}

test("a persistent obstruction remains visible and verification ends even if status replies stop", async t => {
  const g = await gateway(t);
  const obstruction = g.accessory.getService(hap.Service.WindowCovering).getCharacteristic(hap.Characteristic.ObstructionDetected);
  await confirmedMove(g, 74);
  g.dropReplies();
  g.event(1, 50, 50, 36);
  await g.advance(120000);
  assert.equal(obstruction.value, true);
  assert.deepEqual(await g.snapshot(), [50, 50, 2]);
  assert.deepEqual(g.writes, [createMovePositionCommand(4, 74), ...Array(3).fill(createRequestUpdateCommand(4))]);
});

test("clearing an alert at the same position keeps verification alive for delayed motion", async t => {
  const g = await gateway(t);
  const obstruction = g.accessory.getService(hap.Service.WindowCovering).getCharacteristic(hap.Characteristic.ObstructionDetected);
  await confirmedMove(g, 74);
  g.event(1, 50, 50, 33);
  g.event(1, 50);
  assert.equal(obstruction.value, false);
  await g.advance(1000);
  g.event(2, 53, 74);
  g.settleAt(74);
  await g.advance(2000);
  assert.deepEqual(await g.snapshot(), [74, 74, 2]);
});

for (const status of [0, 1, 2]) {
  test(`motion after an alert with status ${status} recovers position without confirming a missing result`, async t => {
    const g = await gateway(t);
    const failed = communicationFailure(g.target.handleSetRequest(74));
    await g.advance(137);
    g.response();
    await g.advance(786);
    g.event(status, 50, 74, 33);
    g.event(2, 51, 74);
    g.dropReplies();
    await g.advance(77);
    g.reply(57, 2, 74);
    await g.advance(2000);
    await failed;
    g.reply(74);
    assert.deepEqual(await g.snapshot(), [74, 74, 2]);
    assert.equal(g.writes.filter(xml => xml.includes("command.device")).length, 1);
  });
}

for (const action of ["Stop", "slider"]) {
  test(`${action} takes over a fault check and ignores its delayed status`, async t => {
    const g = await gateway(t);
    await confirmedMove(g, 74);
    g.dropReplies();
    g.event(1, 50, 50, 33);
    await g.advance(600);
    assert.equal(g.writes.at(-1), createRequestUpdateCommand(4));
    const stop = action === "Stop";
    const next = stop ? g.stop.handleSetRequest(true) : g.target.handleSetRequest(35);
    await g.advance(500);
    g.reply(74);
    assert.equal(await g.target.handleGetRequest(), stop ? 50 : 35);
    g.receive(commandResult([4], [], stop ? 0 : 7));
    await next;
    const end = stop ? 54 : 35;
    g.event(1, end);
    await g.advance(120000);
    assert.deepEqual(await g.snapshot(), [end, end, 2]);
    assert.equal(g.writes.length, 3);
  });
}

for (const final of ["event", "poll", "missing"]) {
  test(`a late 59% event cannot replace 60% with the final report via ${final}`, async t => {
    const g = await gateway(t);
    g.event(1, 78);
    await confirmedMove(g, 59);
    g.event(3, 59, 59);
    await g.advance(400);
    await confirmedMove(g, 60);
    g.settleAt(60);
    if (final === "event") g.event(1, 60);
    if (final === "poll") await g.advance(550);
    await g.advance(190);
    g.event(1, 59);
    assert.equal(g.target.value, 60);
    await g.advance(1000);
    assert.deepEqual(await g.snapshot(), [60, 60, 2]);
    g.event(3, 60, 59);
    g.event(1, 59);
    assert.deepEqual(await g.snapshot(), [59, 59, 2]);
  });
}

for (const staleFirst of [true, false]) {
  test(`overlapping slider and Stop reads recover the real stop, stale first=${staleFirst}`, async t => {
    const g = await gateway(t);
    g.dropReplies();
    await confirmedMove(g, 80);
    g.event(2, 59, 80);
    await g.advance(550);
    const stop = g.stop.handleSetRequest(true);
    await g.advance(500);
    g.response();
    g.receive(commandResult([4], [], 0));
    await stop;
    await g.advance(1000);
    for (const value of staleFirst ? [59, 61] : [61, 59]) g.reply(value);
    g.settleAt(61);
    await g.advance(2500);
    assert.deepEqual(await g.snapshot(), [61, 61, 2]);
    assert.equal(g.writes.filter(xml => xml.includes("command.device")).length, 2);
  });
}

test("a late Stop event cannot undo a new slider request", async t => {
  const g = await gateway(t);
  const stop = g.stop.handleSetRequest(true);
  await g.advance(0);
  g.receive(commandResult([4], [], 0));
  await stop;
  await g.advance(500);
  await confirmedMove(g, 75);
  g.event(1, 58);
  assert.equal(g.target.value, 75);
  g.settleAt(75);
  await g.advance(1500);
  assert.deepEqual(await g.snapshot(), [75, 75, 2]);
});

test("a forty-second trip recovers without the last event and stops polling", async t => {
  const g = await gateway(t);
  g.event(1, 0);
  await confirmedMove(g, 100);
  g.movingAt(78);
  await g.advance(39550);
  g.settleAt(100);
  await g.advance(25000);
  assert.deepEqual(await g.snapshot(), [100, 100, 2]);
  const count = g.writes.length;
  await g.advance(120000);
  assert.equal(g.writes.length, count);
});

test("endless motion stays unavailable with only slow reads until a stopped event", async t => {
  const g = await gateway(t);
  await confirmedMove(g, 100);
  g.movingAt(78);
  await g.advance(180000);
  await communicationFailure(g.target.handleGetRequest());
  assert.equal(g.writes.length, 11);
  g.event(1, 100);
  await g.advance(90000);
  assert.equal(g.writes.length, 11);
  assert.deepEqual(await g.snapshot(), [100, 100, 2]);
});

test("a late anonymous rejection cannot fail another motor's acknowledged move", async t => {
  const g = await gateway(t);
  const first = assert.rejects(g.usb.sendMovePosition(63, 80), /timeout/);
  await g.advance(4000);
  await first;
  const next = g.target.handleSetRequest(45).catch(error => error);
  await g.advance(0);
  g.response(0);
  g.response();
  g.receive(commandResult([4], [], 7));
  assert.equal(await next, undefined);
});

test("a missing acknowledgement cannot hide a genuine rejection a minute later", async t => {
  const g = await gateway(t);
  const first = assert.rejects(g.usb.sendMovePosition(4, 75), /timeout/);
  await g.advance(60000);
  await first;
  const next = communicationFailure(g.target.handleSetRequest(70));
  await g.advance(100);
  g.response(0);
  await g.advance(3000);
  await next;
  assert.match(g.warnings[0], /gateway rejected/);
});

for (const success of [true, false]) {
  test(`Stop leaves the preceding move's result intact, success=${success}`, async t => {
    const g = await gateway(t);
    const first = g.target.handleSetRequest(60).catch(error => error);
    await g.advance(0);
    g.response();
    const stop = g.stop.handleSetRequest(true);
    await g.advance(500);
    assert.equal(g.writes.at(-1), createStopCommand(4));
    g.response();
    g.receive(success ? commandResult([4], [], 7) : commandResult([], [4], 7));
    g.receive(commandResult([4], [], 0));
    await stop;
    assert.equal(await first, success ? undefined : hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    assert.equal(g.warnings.length, success ? 0 : 1);
    if (!success) assert.match(g.warnings[0], /command 7 failed/);
  });
}

test("a genuine intermediate stop after a reversal reaches Home on the first poll", async t => {
  const g = await gateway(t);
  await confirmedMove(g, 59);
  g.event(2, 56, 59);
  await g.advance(100);
  await confirmedMove(g, 40);
  g.settleAt(55);
  await g.advance(550);
  assert.deepEqual(await g.snapshot(), [55, 55, 2]);
});

test("a rejected replacement lets the previous move report its final stop", async t => {
  const g = await gateway(t);
  await confirmedMove(g, 60);
  g.event(2, 55, 60);
  const failed = communicationFailure(g.target.handleSetRequest(70));
  await g.advance(50);
  g.response(0);
  await failed;
  g.event(1, 60);
  assert.deepEqual(await g.snapshot(), [60, 60, 2]);
});

test("a genuine stop at the previous target is eventually accepted", async t => {
  const g = await gateway(t);
  await confirmedMove(g, 59);
  await g.advance(100);
  await confirmedMove(g, 60);
  g.event(1, 59);
  g.settleAt(59);
  await g.advance(7000);
  assert.deepEqual(await g.snapshot(), [59, 59, 2]);
});

for (const answered of [true, false]) {
  test(`a tile recovers after its checks run out, polls answered=${answered}`, async t => {
    const g = await gateway(t);
    if (answered) {
      g.movingAt(52);
    } else {
      g.dropReplies();
    }
    await confirmedMove(g, 80);
    await g.advance(100000);
    await communicationFailure(g.target.handleGetRequest());
    g.settleAt(80);
    await g.advance(60000);
    assert.deepEqual(await g.snapshot(), [80, 80, 2]);
    const count = g.writes.length;
    await g.advance(90000);
    assert.equal(g.writes.length, count);
    assert.deepEqual(g.writes.filter(xml => xml.includes("command.device")), [createMovePositionCommand(4, 80)]);
  });
}

test("an unanswered read for one motor does not hide another motor's rejection", async t => {
  const g = await gateway(t);
  g.dropReplies();
  await g.usb.requestUpdate(5);
  await g.advance(60000);
  let failed = false;
  const move = communicationFailure(g.target.handleSetRequest(60)).then(() => { failed = true; });
  await g.advance(50);
  g.receive(syntaxFault);
  await g.advance(100);
  assert.equal(failed, true);
  await move;
  assert.match(g.warnings[0], /gateway rejected/);
  await g.advance(350);
  await confirmedMove(g, 62);
});

test("matching motion keeps the requested target when the result never arrives", async t => {
  const g = await gateway(t);
  g.dropReplies();
  const move = g.target.handleSetRequest(80).catch(error => error);
  await g.advance(450);
  g.response();
  g.event(2, 55, 80);
  await g.advance(3000);
  assert.equal(await move, undefined);
  assert.equal(await g.target.handleGetRequest(), 80);
});

test("a stopped poll confirms an identical retry after a lost result", async t => {
  const g = await gateway(t);
  g.settleAt(80);
  const first = g.target.handleSetRequest(80);
  await g.advance(100);
  g.response();
  g.event(2, 56, 80);
  await g.advance(3000);
  await first;
  const again = g.target.handleSetRequest(80).catch(error => error);
  await g.advance(500);
  g.response();
  g.receive(commandResult([4], [], 7));
  await g.advance(3000);
  assert.equal(await again, undefined);
  assert.deepEqual(await g.snapshot(), [80, 80, 2]);
});

for (const action of ["Stop", "slider"]) {
  test(`${action} replaces slow recovery without replay or stale feedback`, async t => {
    const g = await gateway(t);
    g.dropReplies();
    await confirmedMove(g, 80);
    await g.advance(64000);
    await communicationFailure(g.target.handleGetRequest());
    const stop = action === "Stop";
    const write = stop ? g.stop.handleSetRequest(true) : g.target.handleSetRequest(35);
    await g.advance(500);
    g.receive(commandResult([4], [], stop ? 0 : 7));
    await write;
    g.reply(80);
    assert.notEqual(g.target.value, 80);
    const settled = stop ? 46 : 35;
    g.settleAt(settled);
    await g.advance(3000);
    assert.deepEqual(await g.snapshot(), [settled, settled, 2]);
    const count = g.writes.length;
    await g.advance(120000);
    assert.equal(g.writes.length, count);
    assert.deepEqual(g.writes.filter(xml => xml.includes("command.device")),
      [createMovePositionCommand(4, 80), stop ? createStopCommand(4) : createMovePositionCommand(4, 35)]);
  });
}

for (const why of ["failure", "different target", "obstruction", "opposite direction", "stopped short"]) {
  test(`a missing result cannot be confirmed after ${why}`, async t => {
    const g = await gateway(t);
    g.dropReplies();
    const move = communicationFailure(g.target.handleSetRequest(80));
    await g.advance(100);
    g.response();
    g.event(2, 55, 80);
    await g.advance(400);
    if (why === "failure") g.receive(commandResult([], [4], 7));
    if (why === "different target") g.event(2, 56, 90);
    if (why === "obstruction") g.event(2, 56, 80, 36);
    if (why === "opposite direction") g.event(3, 56, 80);
    if (why === "stopped short") g.event(1, 56);
    await g.advance(3000);
    await move;
  });
}

for (const rejectFirst of [true, false]) {
  test(`a delayed anonymous rejection is resolved by the other motor's result, first=${rejectFirst}`, async t => {
    const g = await gateway(t);
    const moves = [4, 5].map(device => g.usb.sendMovePosition(device, 80).catch(error => error));
    await g.advance(550);
    g.response(rejectFirst ? 0 : 1);
    g.response(rejectFirst ? 1 : 0);
    g.receive(commandResult([rejectFirst ? 5 : 4], [], 7));
    await g.advance(3000);
    const results = await Promise.all(moves);
    assert.equal(results[rejectFirst ? 1 : 0], undefined);
    assert.match(results[rejectFirst ? 0 : 1].message, /gateway rejected/);
  });
}

test("Stop after a timeout accepts its own stopped poll without a final event", async t => {
  const g = await gateway(t);
  g.movingAt(54);
  const first = communicationFailure(g.stop.handleSetRequest(true));
  await g.advance(3500);
  await first;
  const next = g.stop.handleSetRequest(true);
  await g.advance(200);
  g.receive(commandResult([4], [], 0));
  g.settleAt(62);
  await g.advance(3000);
  await next;
  assert.deepEqual(await g.snapshot(), [62, 62, 2]);
});

test("a stopped poll confirms a single Stop with a missing result", async t => {
  const g = await gateway(t);
  const stop = g.stop.handleSetRequest(true);
  g.settleAt(62);
  await g.advance(3000);
  await stop;
  assert.deepEqual(await g.snapshot(), [62, 62, 2]);
});

test("a lost result cannot hide a genuine Stop failure a minute later", async t => {
  const g = await gateway(t);
  const first = g.stop.handleSetRequest(true);
  await g.advance(0);
  g.response();
  g.event(1, 63);
  await g.advance(60000);
  await first;
  const next = communicationFailure(g.stop.handleSetRequest(true));
  await g.advance(50);
  g.response();
  g.receive(commandResult([], [4], 0));
  g.event(1, 65);
  await g.advance(3000);
  await next;
  assert.match(g.warnings[0], /command 0 failed/);
});

test("suppressing diagnostic bursts never suppresses a Stop failure in HomeKit", async t => {
  const g = await gateway(t);
  for (let i = 0; i < 10; i++) g.receive(commandResult([], [5], 7));
  const stop = communicationFailure(g.stop.handleSetRequest(true));
  await g.advance(100);
  g.response();
  g.event(1, 50);
  g.receive(commandResult([], [4], 0));
  await stop;
  assert.equal(g.warnings.length, 1);
  assert.match(g.warnings[0], /command 0 failed for device 4/);
  assert.deepEqual(g.writes, [createStopCommand(4)]);
});

test("an unchanged poll cannot override conflicting Stop results", async t => {
  const g = await gateway(t);
  const first = g.stop.handleSetRequest(true);
  await g.advance(0);
  g.response();
  const next = communicationFailure(g.stop.handleSetRequest(true));
  await g.advance(500);
  await first;
  g.response();
  g.receive(commandResult([], [4], 0));
  g.receive(commandResult([4], [], 0));
  await g.advance(3000);
  await next;
  assert.match(g.warnings[0], /command 0 failed/);
});

for (const reason of ["motion", "obstruction", "radio failure"]) {
  test(`a stopped event cannot hide later ${reason} before the Stop deadline`, async t => {
    const g = await gateway(t);
    const stop = communicationFailure(g.stop.handleSetRequest(true));
    await g.advance(100);
    g.response();
    g.event(1, 52);
    await g.advance(2800);
    if (reason === "motion") g.event(2, 55);
    if (reason === "obstruction") g.event(1, 52, 52, 36);
    if (reason === "radio failure") g.receive(commandResult([], [4], 0));
    await g.advance(200);
    await stop;
  });
}

test("an ambiguous rejection cannot override a combined motor result", async t => {
  const g = await gateway(t);
  const moves = Promise.all([4, 5].map(device => g.usb.sendMovePosition(device, 80)));
  await g.advance(550);
  g.response(0);
  g.receive(commandResult([4, 5], [], 7));
  await moves;
});

test("a slow recovery check is cancelled on shutdown", async t => {
  const g = await gateway(t);
  g.dropReplies();
  await confirmedMove(g, 80);
  await g.advance(40000);
  await communicationFailure(g.target.handleGetRequest());
  g.usb.shutdown();
  const count = g.writes.length;
  await g.advance(120000);
  assert.equal(g.writes.length, count);
});
