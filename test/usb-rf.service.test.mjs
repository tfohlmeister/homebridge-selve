import { Buffer } from "node:buffer";
import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { test } from "node:test";
import { setTimeout } from "node:timers";
import {
  USBRfService,
  convertPositionToCommeo,
  convertPositionToHomekit,
  createMoveIntermediatePositionCommand,
  createMovePositionCommand,
  createRequestUpdateCommand,
  createStopCommand,
  parseCommeoStateMessage,
} from "../dist/util/usb-rf.service.js";
import { CommeoStatusState, HomebridgeStatusState } from "../dist/data/commeo-state.js";
import { Ventilation } from "../dist/util/ventilation.js";
import { commandResult, successfulResultFor } from "./fixtures/command-result.mjs";

const log = {
  debug() {},
  error() {},
  info() {},
  warn() {},
};

class MockSerialPort extends EventEmitter {
  isOpen = false;
  writes = [];
  autoResult = true;

  constructor({ writeDelayMs = 0, writeNeverCompletes = false } = {}) {
    super();
    this.writeDelayMs = writeDelayMs;
    this.writeNeverCompletes = writeNeverCompletes;
  }

  open(callback) {
    this.isOpen = true;
    callback();
  }

  close(callback) {
    this.isOpen = false;
    this.emit("close");
    callback();
  }

  drain(callback) { callback(); }

  write(data, callback) {
    this.writes.push(data);
    this.emit("written", data);
    if (this.autoResult && data.includes("selve.GW.command.device")) {
      this.emit("data", successfulResultFor(data));
    }
    if (!this.writeNeverCompletes) {
      setTimeout(() => callback(), this.writeDelayMs);
    }
    return true;
  }
}

test("converts positions between HomeKit and Commeo ranges", () => {
  assert.equal(convertPositionToCommeo(0), 65535);
  assert.equal(convertPositionToCommeo(50), 32767);
  assert.equal(convertPositionToCommeo(100), 0);

  assert.equal(convertPositionToHomekit(0), 100);
  assert.equal(convertPositionToHomekit(32768), 50);
  assert.equal(convertPositionToHomekit(65535), 0);
});

test("generates Selve command XML without changing payload shape", () => {
  assert.equal(
    createMovePositionCommand(4, 50),
    "<methodCall><methodName>selve.GW.command.device</methodName><array><int>4</int><int>7</int><int>1</int><int>32767</int></array></methodCall>",
  );
  assert.equal(
    createStopCommand(4),
    "<methodCall><methodName>selve.GW.command.device</methodName><array><int>4</int><int>0</int><int>1</int><int>0</int></array></methodCall>",
  );
  assert.equal(
    createMoveIntermediatePositionCommand(4, 1),
    "<methodCall><methodName>selve.GW.command.device</methodName><array><int>4</int><int>3</int><int>1</int><int>0</int></array></methodCall>",
  );
  assert.equal(
    createMoveIntermediatePositionCommand(4, 2),
    "<methodCall><methodName>selve.GW.command.device</methodName><array><int>4</int><int>5</int><int>1</int><int>0</int></array></methodCall>",
  );
  assert.equal(
    createRequestUpdateCommand(4),
    "<methodCall><methodName>selve.GW.device.getValues</methodName><array><int>4</int></array></methodCall>",
  );
});

test("parses Selve event XML into HomeKit state", () => {
  const parsed = parseCommeoStateMessage(
    "<methodCall><methodName>selve.GW.event.device</methodName><array><int>4</int><int>2</int><int>0</int><int>0</int><int>0</int></array></methodCall>",
  );

  assert.deepEqual(parsed, {
    device: "4",
    reading: {status: 2, position: 0, target: 0, flags: 0},
    state: {
      CurrentPosition: 100,
      PositionState: HomebridgeStatusState.INCREASING,
      ObstructionDetected: false,
    },
  });
});

test("parses getValues response XML into HomeKit state", () => {
  const parsed = parseCommeoStateMessage(
    "<methodResponse><array><string>selve.GW.device.getValues</string><int>4</int><int>3</int><int>65535</int><int>0</int><int>100</int></array></methodResponse>",
  );

  assert.deepEqual(parsed, {
    device: "4",
    reading: {status: 3, position: 65535, target: 0, flags: 100},
    state: {
      CurrentPosition: 0,
      PositionState: HomebridgeStatusState.DECREASING,
      ObstructionDetected: true,
    },
  });
});

test("reads obstruction flags as a bit mask in events and status replies", () => {
  for (const flags of [0, 1, 2, 4, 16, 32, 34, 36, 112]) {
    const values = `<int>4</int><int>1</int><int>0</int><int>0</int><int>${flags}</int>`;
    for (const frame of [
      `<methodCall><methodName>selve.GW.event.device</methodName><array>${values}</array></methodCall>`,
      `<methodResponse><array><string>selve.GW.device.getValues</string>${values}</array></methodResponse>`,
    ]) {
      assert.equal(parseCommeoStateMessage(frame).state.ObstructionDetected, [1, 2, 4, 34, 36].includes(flags), frame);
    }
  }
});

test("ignores unknown and fault XML without throwing", () => {
  assert.equal(
    parseCommeoStateMessage("<methodCall><methodName>other.method</methodName></methodCall>"),
    undefined,
  );
  assert.equal(
    parseCommeoStateMessage("<methodResponse><fault><string>bad</string></fault></methodResponse>"),
    undefined,
  );
});

test("queues serial writes in command order", async () => {
  const port = new MockSerialPort({ writeDelayMs: 5 });
  const service = new USBRfService(log, "/dev/mock", {
    serialPortFactory: () => port,
    commandDelayMs: 0,
  });

  const written = once(port, "written");
  const move = service.sendMovePosition(4, 100);
  await written;
  await Promise.all([
    move,
    service.sendStop(4),
    service.requestUpdate(4),
  ]);

  assert.deepEqual(port.writes, [
    createMovePositionCommand(4, 100),
    createStopCommand(4),
    createRequestUpdateCommand(4),
  ]);
});

test("rejects a serial write that exceeds the command timeout", async () => {
  const port = new MockSerialPort({ writeNeverCompletes: true });
  const service = new USBRfService(log, "/dev/mock", {
    serialPortFactory: () => port,
    commandDelayMs: 0,
    timeoutMs: 5,
  });

  await assert.rejects(service.sendStop(4), /timeout/i);
});

function mockService(port, options = {}) {
  return new USBRfService(log, "/dev/mock", {
    serialPortFactory: () => port, commandDelayMs: 0, timeoutMs: 100, ...options,
  });
}

test("does not transmit a timed-out command when a delayed open completes", async () => {
  const port = new MockSerialPort();
  let completeOpen;
  port.open = (callback) => { completeOpen = () => { port.isOpen = true; callback(); }; };
  const service = mockService(port, { timeoutMs: 5 });
  await assert.rejects(service.sendMovePosition(4, 0), /timeout/i);
  await assert.rejects(service.sendStop(4), /timeout/i);
  completeOpen();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(port.writes, []);
  assert.equal(port.isOpen, false);
  service.shutdown();
});

test("handles USB errors and reconnects on the next command without replaying", async () => {
  const ports = [new MockSerialPort(), new MockSerialPort()];
  let count = 0;
  const service = mockService(null, { serialPortFactory: () => ports[count++] });
  await service.requestUpdate(4);
  assert.doesNotThrow(() => ports[0].emit("error", new Error("USB disconnected")));
  await service.requestUpdate(4);
  assert.equal(count, 2);
  assert.equal(ports[0].isOpen, false);
  assert.deepEqual(ports[1].writes, [createRequestUpdateCommand(4)]);
  service.shutdown();
});

test("rejects an in-flight write immediately on disconnect", async () => {
  const port = new MockSerialPort({ writeNeverCompletes: true });
  const service = mockService(port);
  const command = service.sendStop(4);
  const rejection = assert.rejects(command, /connection closed/);
  await new Promise((resolve) => setTimeout(resolve, 0));
  port.isOpen = false;
  port.emit("close");
  await rejection;
  service.shutdown();
});

test("disconnect while awaiting a result also cancels queued movement before reconnect", async t => {
  const port = new MockSerialPort();
  port.autoResult = false;
  const replacement = new MockSerialPort();
  const ports = [port, replacement];
  const service = mockService(null, {serialPortFactory: () => ports.shift()});
  t.after(() => service.shutdown());
  const drained = once(port, "drained");
  port.drain = callback => { callback(); port.emit("drained"); };
  const active = assert.rejects(service.sendMovePosition(4, 80), /disconnected/);
  const queued = assert.rejects(service.sendMovePosition(5, 20), /disconnected/);
  await drained;
  port.emit("error", new Error("USB disconnected"));
  await Promise.all([active, queued]);
  port.emit("data", commandResult([4], [], 7));
  await service.requestUpdate(4);
  assert.deepEqual(port.writes, [createMovePositionCommand(4, 80)]);
  assert.deepEqual(replacement.writes, [createRequestUpdateCommand(4)]);
});

test("shutdown cancels active and queued writes and closes the port", async () => {
  const port = new MockSerialPort({ writeNeverCompletes: true });
  const service = mockService(port);
  const active = assert.rejects(service.sendStop(4), /shut down/);
  const queued = assert.rejects(service.sendMovePosition(4, 0), /shut down/);
  await new Promise((resolve) => setTimeout(resolve, 0));
  service.shutdown();
  await Promise.all([active, queued]);
  assert.equal(port.writes.length, 1);
  assert.equal(port.isOpen, false);
});

test("shutdown during opening closes the late connection without writing", async () => {
  const port = new MockSerialPort();
  let completeOpen;
  port.open = (callback) => { completeOpen = () => { port.isOpen = true; callback(); }; };
  const service = mockService(port);
  const rejected = assert.rejects(service.requestUpdate(4), /shut down/);
  await new Promise((resolve) => setTimeout(resolve, 0));
  service.shutdown();
  completeOpen();
  await rejected;
  assert.equal(port.isOpen, false);
  assert.equal(port.writes.length, 0);
});

test("failed open does not poison subsequent connection attempts", async () => {
  const port = new MockSerialPort();
  port.open = (callback) => callback(new Error("missing USB device"));
  const replacement = new MockSerialPort();
  let count = 0;
  const service = mockService(null, { serialPortFactory: () => count++ === 0 ? port : replacement });
  await assert.rejects(service.requestUpdate(4), /missing USB/);
  await service.requestUpdate(4);
  assert.equal(replacement.writes.length, 1);
  service.shutdown();
});

test("warns once when USB is missing at startup, even if a retry opens a silent port", async () => {
  const warnings = [];
  const silent = new MockSerialPort();
  const missing = new MockSerialPort();
  missing.open = cb => cb(new Error("missing USB device"));
  const ports = [missing, silent, new MockSerialPort()];
  const service = new USBRfService({...log, warn: message => warnings.push(message)}, "/dev/mock", {
    serialPortFactory: () => ports.shift(), commandDelayMs: 0,
  });
  await assert.rejects(service.requestUpdate(4), /missing USB/);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /missing USB device/);
  await service.requestUpdate(5);
  silent.emit("error", new Error("USB disconnected"));
  await service.requestUpdate(4);
  assert.equal(warnings.length, 1);
  service.shutdown();
});

test("reports a port creation failure only once across status retries", async () => {
  const warnings = [];
  const service = new USBRfService({...log, warn: message => warnings.push(message)}, "/dev/mock", {
    serialPortFactory: () => { throw new Error("Cannot create port"); }, commandDelayMs: 0,
  });
  await assert.rejects(service.requestUpdate(4), /Cannot create port/);
  await assert.rejects(service.requestUpdate(5), /Cannot create port/);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /Cannot create port/);
  service.shutdown();
});

test("shutting down a healthy gateway does not report an outage", async () => {
  const service = new USBRfService({...log, warn: assert.fail}, "/dev/mock", {
    serialPortFactory: () => new MockSerialPort(), commandDelayMs: 0,
  });
  await service.requestUpdate(4);
  service.shutdown();
});

test("waits for hardware drain before starting the next queued command", async () => {
  const port = new MockSerialPort();
  let drain;
  port.drain = (callback) => { drain = callback; };
  const service = mockService(port);
  const first = service.sendStop(4);
  const second = service.requestUpdate(4);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(port.writes.length, 1);
  drain();
  await first;
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(port.writes.length, 2);
  drain();
  await second;
  service.shutdown();
});

test("handles split and concatenated serial XML frames", async () => {
  const port = new MockSerialPort();
  const service = mockService(port);
  const states = [];
  service.eventEmitter.on("4", (state) => states.push(state));
  await service.requestUpdate(4);
  const frame = "<methodCall>\r\n<methodName>selve.GW.event.device</methodName><array><int>4</int><int>1</int><int>0</int><int>0</int><int>0</int></array></methodCall>";
  port.emit("data", Buffer.from(frame.slice(0, 40)));
  assert.equal(states.length, 0);
  port.emit("data", Buffer.from(frame.slice(40) + "\r\n" + frame));
  assert.equal(states.length, 2);
  service.shutdown();
});

test("recovers after malformed and oversized serial input", async () => {
  const port = new MockSerialPort();
  const service = mockService(port);
  let states = 0;
  service.eventEmitter.on("4", () => states++);
  await service.requestUpdate(4);
  port.emit("data", Buffer.from("<methodCall><broken></methodCall>"));
  port.emit("data", Buffer.from("x".repeat(65537)));
  port.emit("data", Buffer.from("<methodCall><methodName>selve.GW.event.device</methodName><array><int>4</int><int>1</int><int>0</int><int>0</int><int>0</int></array></methodCall>"));
  assert.equal(states, 1);
  service.shutdown();
});

test("accepts legacy status frames without flags but rejects empty or non-integer fields", () => {
  const frame = values => `<methodCall><methodName>selve.GW.event.device</methodName><array>${values.map(v => `<int>${v}</int>`).join("")}</array></methodCall>`;
  for (const values of [[4, 1, 32768], [4, 1, 32768, 0]]) {
    const parsed = parseCommeoStateMessage(frame(values));
    assert.equal(parsed.state.CurrentPosition, 50);
    assert.equal(parsed.state.ObstructionDetected, false);
  }
  for (const invalid of ["", " ", "abc", "1.5", "0x10", "1e2"]) {
    for (const index of [0, 1, 2, 4]) {
      const values = [4, 1, 32768, 0, 0];
      values[index] = invalid;
      assert.equal(parseCommeoStateMessage(frame(values)), undefined, `${index}: ${invalid}`);
    }
  }
});

test("resynchronizes a truncated frame at the next valid method root", async () => {
  const port = new MockSerialPort();
  const service = mockService(port);
  const states = [];
  service.eventEmitter.on("4", state => states.push(state));
  await service.requestUpdate(4);
  for (const root of ["methodCall", "methodResponse"]) {
    port.emit("data", Buffer.from(`<${root}><array><int>4</int>`));
    port.emit("data", Buffer.from("<methodCall><methodName>selve.GW.event.device</methodName><array><int>4</int><int>1</int><int>0</int></array></methodCall>"));
  }
  assert.equal(states.length, 2);
  service.shutdown();
});

test("waits for a slow asynchronous close before opening a replacement", async () => {
  const port = new MockSerialPort();
  const replacement = new MockSerialPort();
  let finishClose;
  port.close = cb => { finishClose = () => { port.isOpen = false; port.emit("close"); cb(); }; };
  let opens = 0;
  const service = mockService(null, {serialPortFactory: () => ++opens === 1 ? port : replacement});
  await service.requestUpdate(4);
  port.emit("error", new Error("USB error"));
  const next = service.requestUpdate(4);
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(opens, 1);
  finishClose();
  await next;
  assert.equal(opens, 2);
  assert.deepEqual(replacement.writes, [createRequestUpdateCommand(4)]);
  service.shutdown();
});

test("rejects malformed, unrelated and out-of-range status messages", () => {
  for (const xml of [
    "<methodCall>", "<unknown/>",
    "<methodResponse><array><string>other.method</string></array></methodResponse>",
    ...[[-1, 1, 0], [64, 1, 0], [4, 1, -1], [4, 1, 65536], [4, 1], [4, 1, "9007199254740993"]]
      .map(values => `<methodCall><methodName>selve.GW.event.device</methodName><array>${values.map(v => `<int>${v}</int>`).join("")}</array></methodCall>`),
  ]) {
    assert.equal(parseCommeoStateMessage(xml), undefined, xml);
  }
});

test("reports gateway faults without fabricating state and accepts the next valid frame", async () => {
  const port = new MockSerialPort();
  const errors = [];
  const service = new USBRfService({...log, error: (...args) => errors.push(args)}, "/dev/mock", {
    serialPortFactory: () => port, commandDelayMs: 0,
  });
  const states = [];
  service.eventEmitter.on("4", state => states.push(state));
  await service.requestUpdate(4);
  port.emit("data", Buffer.from('<methodResponse><fault><string>Receiver missing</string></fault></methodResponse>'));
  port.emit("data", Buffer.from('<methodResponse><array><string>other.method</string></array></methodResponse>'));
  assert.equal(states.length, 0);
  assert.match(errors[0].join(" "), /Receiver missing/);
  port.emit("data", Buffer.from('<methodCall><methodName>selve.GW.event.device</methodName><array><int>4</int><int>1</int><int>0</int></array></methodCall>'));
  assert.equal(states.length, 1);
  service.shutdown();
});

for (const failure of ["write error", "drain timeout", "throwing open"]) {
  test(`recovers after ${failure} without replaying the failed command`, async () => {
    const port = new MockSerialPort();
    const replacement = new MockSerialPort();
    if (failure === "write error") port.write = (_, cb) => cb(new Error("Write failed"));
    if (failure === "drain timeout") port.drain = () => {};
    if (failure === "throwing open") port.open = () => { throw new Error("Open failed"); };
    let attempts = 0;
    const service = mockService(null, {serialPortFactory: () => attempts++ === 0 ? port : replacement, timeoutMs: 50});
    await assert.rejects(service.sendMovePosition(4, 0), /failed|draining/);
    await service.requestUpdate(4);
    assert.deepEqual(replacement.writes, [createRequestUpdateCommand(4)]);
    service.shutdown();
  });
}

test("routes intermediate commands through the ordered transport", async () => {
  const port = new MockSerialPort();
  const service = mockService(port);
  await service.sendMoveIntermediatePosition(4, 2);
  assert.deepEqual(port.writes, [createMoveIntermediatePositionCommand(4, 2)]);
  service.shutdown();
});

function motorEvent(port, status, position, target = 0, flags = 32, device = 4) {
  const values = [device, status, position, target, flags].map(value => `<int>${value}</int>`).join("");
  port.emit("data", `<methodCall><methodName>selve.GW.event.device</methodName><array>${values}</array></methodCall>`);
}

async function startPreset(service, port, device = 4) {
  port.autoResult = false;
  const written = once(port, "written");
  const move = service.sendMovePosition(device, 10);
  assert.deepEqual(await written, [createMoveIntermediatePositionCommand(device, 1)]);
  port.autoResult = true;
  return {move};
}

test("learning ignores stale, interrupted, expired and faulted moves and keeps the previous calibration", async t => {
  const port = new MockSerialPort();
  const service = mockService(port);
  t.after(() => service.shutdown());
  const learned = [];
  const positions = [];
  service.eventEmitter.on("4", state => positions.push(state.CurrentPosition));
  service.setVentilation(4, new Ventilation(10, 52428, raw => learned.push(raw)));
  t.mock.timers.enable({apis: ["Date"]});
  for (const interrupt of [
    () => motorEvent(port, 1, 45555),
    () => motorEvent(port, 1, 45555, 46000),
    () => motorEvent(port, 1, 45935, 45935),
    () => motorEvent(port, 3, 44000, 46500),
    () => motorEvent(port, 1, 46000, 0, 4),
    () => motorEvent(port, 0, 46000),
    () => t.mock.timers.tick(100000),
    () => service.sendStop(4),
    () => service.sendMovePosition(4, 60),
    () => service.sendMoveIntermediatePosition(4, 2),
  ]) {
    await service.sendMovePosition(4, 10);
    motorEvent(port, 3, 40000, 46000);
    await interrupt();
    motorEvent(port, 1, 46000);
  }
  for (const rejection of [
    "<methodResponse><fault>Failure</fault></methodResponse>",
    "<methodResponse><array><string>selve.GW.command.device</string><int>0</int></array></methodResponse>",
  ]) {
    const {move} = await startPreset(service, port);
    motorEvent(port, 3, 40000, 46000);
    port.emit("data", rejection);
    await assert.rejects(move, /gateway/);
    port.emit("data", commandResult([4]));
    motorEvent(port, 1, 46000);
  }
  await service.sendMovePosition(4, 10);
  motorEvent(port, 1, 46000);
  await service.sendMovePosition(4, 10);
  motorEvent(port, 3, 40000, 0);
  motorEvent(port, 1, 46000);
  motorEvent(port, 1, 52428);
  assert.deepEqual(learned, []);
  assert.equal(positions.at(-1), 10);

  await service.sendMoveIntermediatePosition(4, 1);
  motorEvent(port, 2, 50000, 46000);
  motorEvent(port, 1, 46000);
  assert.deepEqual(learned, [46000]);
  assert.equal(positions.at(-1), 10);
});

for (const [control, start, delay] of [["slider", 57534, 5000], ["button", 57535, 5000], ["slider", 57534, 11000]]) {
  test(`an idle Position 1 ${control} recall cannot learn a remote move ${delay} ms later`, async t => {
    const port = new MockSerialPort();
    const service = mockService(port);
    t.after(() => service.shutdown());
    t.mock.timers.enable({apis: ["Date"]});
    const learned = [], positions = [];
    service.setVentilation(4, new Ventilation(10, 57534, raw => learned.push(raw)));
    service.eventEmitter.on("4", state => positions.push(state.CurrentPosition));
    await service.requestUpdate(4);
    motorEvent(port, 1, start);
    if (control === "slider") {
      await service.sendMovePosition(4, 10);
    } else {
      await service.sendMoveIntermediatePosition(4, 1);
    }
    assert.equal(port.writes.at(-1), createMoveIntermediatePositionCommand(4, 1));
    t.mock.timers.tick(delay);
    motorEvent(port, 2, 51000, 31963);
    t.mock.timers.tick(6000);
    motorEvent(port, 1, 31963, 31963);
    motorEvent(port, 1, 57534);
    assert.deepEqual(positions.slice(-2), [50, 10]);
    assert.deepEqual(learned, []);
  });
}

for (const order of ["result first", "moving first", "stop first", "away"]) {
  test(`Position 1 recalibration still works with ${order}`, async t => {
    const port = new MockSerialPort();
    const service = mockService(port);
    t.after(() => service.shutdown());
    t.mock.timers.enable({apis: ["Date"]});
    const learned = [];
    service.setVentilation(4, new Ventilation(10, 57534, raw => learned.push(raw)));
    await service.requestUpdate(4);
    motorEvent(port, 1, order === "away" ? 30000 : 57534);
    const {move} = await startPreset(service, port);
    if (order === "result first" || order === "away") {
      port.emit("data", commandResult([4]));
    }
    t.mock.timers.tick(order === "away" ? 5000 : 500);
    motorEvent(port, 3, 57800, 58500);
    if (order === "moving first") {
      port.emit("data", commandResult([4]));
    }
    t.mock.timers.tick(6000);
    motorEvent(port, 1, 58500, 58500);
    if (order === "stop first") {
      assert.deepEqual(learned, []);
      port.emit("data", commandResult([4]));
    }
    await move;
    assert.deepEqual(learned, [58500]);
  });
}

test("a near stop followed by a settled report learns the confirmed preset once", async t => {
  const port = new MockSerialPort();
  const service = mockService(port);
  t.after(() => service.shutdown());
  const learned = [];
  const positions = [];
  service.eventEmitter.on("4", state => positions.push(state.CurrentPosition));
  service.setVentilation(4, new Ventilation(10, undefined, position => learned.push(position)));
  await service.sendMovePosition(4, 10);
  for (const raw of [31087, 41819, 52617]) {
    motorEvent(port, 3, raw, 58195);
  }
  motorEvent(port, 1, 58130, 58195);
  motorEvent(port, 1, 58195, 58195);
  assert.deepEqual(learned, [58195]);
  assert.deepEqual(positions.slice(-2), [10, 10]);
});

test("Position 1 aligns 11–13% ventilation stops at 10% even after using Position 2", async t => {
  const port = new MockSerialPort();
  const service = mockService(port);
  t.after(() => service.shutdown());
  const learned = [];
  const positions = [];
  service.eventEmitter.on("4", state => positions.push(state.CurrentPosition));
  for (const percent of [11, 12, 13]) {
    const raw = convertPositionToCommeo(percent);
    service.setVentilation(4, new Ventilation(10, undefined, position => learned.push(position)));
    await service.sendMovePosition(4, 10);
    motorEvent(port, 3, 10000, raw);
    motorEvent(port, 1, raw);
    assert.equal(positions.at(-1), 10);

    await service.sendMoveIntermediatePosition(4, 2);
    assert.equal(port.writes.at(-1), createMoveIntermediatePositionCommand(4, 2));
    motorEvent(port, 2, 50000, 26000);
    motorEvent(port, 1, 26000);
    assert.ok(positions.at(-1) > 50);
    motorEvent(port, 1, raw);
    assert.equal(positions.at(-1), 10);
  }
  assert.deepEqual(learned, [11, 12, 13].map(convertPositionToCommeo));
});

test("calibration is bounded, reversible and preserves full open and closed", async t => {
  const port = new MockSerialPort();
  const service = mockService(port);
  t.after(() => service.shutdown());
  const positions = [];
  service.eventEmitter.on("4", state => positions.push(state.CurrentPosition));
  service.setVentilation(4, new Ventilation(10, 52428, () => assert.fail("unexpected calibration")));
  for (const [percent, raw] of [[0, 65535], [5, 58981], [55, 26214], [100, 0]]) {
    await service.sendMovePosition(4, percent);
    assert.ok(port.writes.at(-1).includes(`<int>7</int><int>1</int><int>${raw}</int>`));
    motorEvent(port, 1, raw);
    assert.equal(positions.at(-1), percent);
  }
  await service.sendMovePosition(4, 10);
  assert.equal(port.writes.at(-1), createMoveIntermediatePositionCommand(4, 1));
  port.emit("error", new Error("USB disconnected"));
  await service.requestUpdate(4);
  port.emit("data", commandResult([4]));
  motorEvent(port, 3, 20000, 45000);
  motorEvent(port, 1, 45000);
  assert.equal(positions.at(-1), 23);
});

test("a stopped motor waits for its own preset result, then refreshes Home without another reading", async t => {
  const port = new MockSerialPort();
  const service = mockService(port);
  t.after(() => service.shutdown());
  const learned = [], positions = [];
  service.setVentilation(4, new Ventilation(10, 52428, raw => learned.push(raw)));
  service.eventEmitter.on("4", state => positions.push(state.CurrentPosition));
  const {move} = await startPreset(service, port);
  motorEvent(port, 3, 30000, 57534);
  motorEvent(port, 1, 57534);
  port.emit("data", commandResult([5]) + commandResult([4], [], 5) + commandResult([4], [], 3, 2));
  assert.deepEqual(learned, []);
  assert.equal(positions.at(-1), 6);
  port.emit("data", commandResult([4]));
  await move;
  assert.deepEqual(learned, [57534]);
  assert.equal(positions.at(-1), 10);
});

test("overlapping movement, a late failure or a missing result cannot replace a saved preset", async t => {
  const port = new MockSerialPort();
  const service = mockService(port);
  t.after(() => service.shutdown());
  t.mock.timers.enable({apis: ["Date"]});
  const learned = [];
  service.setVentilation(4, new Ventilation(10, 57534, raw => learned.push(raw)));
  for (const overlap of [true, false]) {
    if (overlap) {
      await service.sendMovePosition(4, 50);
      motorEvent(port, 2, 43000, 31963);
    }
    const {move} = await startPreset(service, port);
    motorEvent(port, 2, 32300, 31963);
    motorEvent(port, 1, 31963, 31963);
    port.emit("data", overlap ? commandResult([4]) : commandResult([], [4]));
    if (overlap) { await move; } else { await assert.rejects(move, /failed/); }
  }
  const {move} = await startPreset(service, port);
  motorEvent(port, 3, 20000, 45000);
  motorEvent(port, 1, 45000);
  t.mock.timers.tick(100000);
  port.emit("data", commandResult([4]));
  await move;
  assert.deepEqual(learned, []);
  await service.sendMovePosition(4, 50);
  assert.ok(port.writes.at(-1).includes("<int>31963</int>"));
});

test("only failed motors lose pending learning across concurrent commands and mixed results", async t => {
  const port = new MockSerialPort();
  const service = mockService(port);
  t.after(() => service.shutdown());
  const learned = [];
  for (const id of [0, 1, 62, 63]) {
    service.setVentilation(id, new Ventilation(10, undefined, raw => learned.push([id, raw])));
    const {move} = await startPreset(service, port, id);
    motorEvent(port, 3, 10000, 57000 + id, 32, id);
    port.emit("data", commandResult([], [0], 5));
    port.emit("data", commandResult([0, 63], [1, 62]));
    if (id === 0 || id === 63) { await move; } else { await assert.rejects(move, /failed/); }
  }
  for (const id of [0, 1, 62, 63]) {
    motorEvent(port, 1, 57000 + id, 0, 32, id);
  }
  port.emit("data", commandResult([1, 62]));
  assert.deepEqual(learned, [[0, 57000], [63, 57063]]);
});

test("a new move discards a stopped candidate before a delayed result can confirm it", async t => {
  const port = new MockSerialPort();
  const service = mockService(port);
  t.after(() => service.shutdown());
  const learned = [];
  service.setVentilation(4, new Ventilation(10, undefined, raw => learned.push(raw)));
  const {move} = await startPreset(service, port);
  motorEvent(port, 3, 30000, 57534);
  motorEvent(port, 1, 57534);
  port.autoResult = false;
  const written = once(port, "written");
  const next = service.sendMovePosition(4, 10);
  port.emit("data", commandResult([4]));
  await move;
  await written;
  motorEvent(port, 2, 42000, 31963);
  motorEvent(port, 1, 31963);
  port.emit("data", commandResult([], [4]));
  await assert.rejects(next, /failed/);
  port.autoResult = true;
  assert.deepEqual(learned, []);

  await service.sendMovePosition(4, 10);
  motorEvent(port, 3, 33000, 57534);
  motorEvent(port, 1, 57534);
  assert.deepEqual(learned, [57534]);
});

test("malformed or conflicting masks cannot authorize a calibration", async t => {
  const port = new MockSerialPort();
  const service = mockService(port);
  t.after(() => service.shutdown());
  const learned = [];
  service.setVentilation(4, new Ventilation(10, undefined, raw => learned.push(raw)));
  for (const message of [
    commandResult([4]).replace(/<base64>.*<\/base64>/, ""),
    commandResult([4], [4]),
    commandResult([4]).replace(/<base64>.*?<\/base64>/, "<base64>EA==</base64>"),
    commandResult([4]).replace("<base64>", "<base64>!"),
    commandResult([4]).replace("<int>3</int><int>1</int><int>1</int>", "<int>311</int>"),
    commandResult([4]).replace("</array>", "<base64>AAAAAAAAAAA=</base64></array>"),
    commandResult([]),
  ]) {
    const {move} = await startPreset(service, port);
    motorEvent(port, 3, 10000, 57534);
    port.emit("data", message);
    motorEvent(port, 1, 57534);
    port.emit("data", commandResult([], [4]));
    await assert.rejects(move, /failed/);
  }
  assert.deepEqual(learned, []);
});

test("a queued slider move uses the calibration learned before the serial write", async t => {
  const port = new MockSerialPort();
  const service = mockService(port);
  t.after(() => service.shutdown());
  service.setVentilation(4, new Ventilation(10, undefined, () => {}));
  await service.sendMovePosition(4, 10);
  motorEvent(port, 3, 10000, 57534);
  const move = service.sendMovePosition(4, 50);
  motorEvent(port, 1, 57534);
  await move;
  assert.ok(port.writes.at(-1).includes("<int>31963</int>"));
});

test("calibrated shutters report 100% for measured open stops in status replies and events", async t => {
  const port = new MockSerialPort();
  const service = mockService(port);
  t.after(() => service.shutdown());
  for (const [device, preset, raw] of [[2, 57274, 32], [5, 57562, 24]]) {
    const positions = [];
    service.setVentilation(device, new Ventilation(10, preset, () => {}));
    service.eventEmitter.on(String(device), state => positions.push(state.CurrentPosition));
    await service.requestUpdate(device);
    const values = [device, 1, raw, 0, 32].map(value => `<int>${value}</int>`).join("");
    port.emit("data", `<methodResponse><array><string>selve.GW.device.getValues</string>${values}</array></methodResponse>`);
    motorEvent(port, 2, raw, 0, 32, device);
    motorEvent(port, 1, raw, 0, 32, device);
    assert.deepEqual(positions, [100, 99, 100]);
  }
});

test("open tolerance requires a stop within 0.1% and a calibrated reading that rounds to 100%", async t => {
  const port = new MockSerialPort();
  const service = mockService(port);
  t.after(() => service.shutdown());
  const positions = [];
  service.eventEmitter.on("4", state => positions.push(state.CurrentPosition));
  service.setVentilation(4, new Ventilation(10, 57534, () => {}));
  await service.requestUpdate(4);
  for (const status of [0, 2, 3, 1]) {
    motorEvent(port, status, 65);
  }
  motorEvent(port, 1, 66);
  motorEvent(port, 1, 65534);
  motorEvent(port, 1, 65535);
  assert.deepEqual(positions, [99, 99, 99, 100, 99, 1, 0]);

  service.setVentilation(4, new Ventilation(10, 5850, () => {}));
  motorEvent(port, 1, 65);
  assert.equal(positions.at(-1), 99);
});

test("extreme ventilation settings cannot round distant positions to fully open or closed", () => {
  for (const percent of [1, 10, 99]) {
    const calibration = new Ventilation(percent, 57534, () => {});
    assert.equal(calibration.toHome(0), 100);
    assert.equal(calibration.toHome(65535), 0);
    assert.equal(calibration.toHome(57534), percent);
    for (let raw = 1; raw < 65535; raw++) {
      const home = calibration.toHome(raw, CommeoStatusState.STOPPED);
      if (raw <= 65) {
        assert.equal(home, 100);
        continue;
      }
      assert.ok(home >= 1 && home <= 99);
    }
  }
});

test("USB fault traces are bounded, rate limited and omit raw payloads", async t => {
  t.mock.timers.enable({apis: ["Date"]});
  const port = new MockSerialPort();
  const errors = [];
  const service = new USBRfService({...log, error: line => errors.push(line)}, "/dev/mock", {
    serialPortFactory: () => port, commandDelayMs: 0,
  });
  t.after(() => service.shutdown());
  for (let id = 5; id <= 12; id++) await service.requestUpdate(id);
  port.emit("data", "<methodResponse><array><string>selve.GW.device.getValues</string><int>12</int><int>1</int><int>0</int><string>Office</string></array></methodResponse>");
  port.autoResult = false;
  const written = once(port, "written");
  const move = service.sendMovePosition(4, 60);
  await written;
  port.emit("data", "<methodResponse><array><string>selve.GW.command.device</string><int>1</int></array></methodResponse>");
  port.emit("data", commandResult([4], [], 7));
  await move;
  assert.deepEqual(errors, []);
  const fault = `<methodResponse><fault><array><string>Syntax error!\n${"x".repeat(5000)}secret</string><int>8</int></array></fault></methodResponse>`;
  for (let i = 0; i < 50; i++) port.emit("data", fault);
  assert.match(errors[0], /code=8.*USB trace.*getValues\(12\).*response=12/);
  assert.match(errors[0], /command.device\(4,7,1,26214\).*140B.*response=1.*result command=7 success=0x10.*drain/);
  assert.doesNotMatch(errors[0], /getValues\(5\)/);
  assert.equal(errors.length, 5);
  assert.match(errors.at(-1), /suppressed/);
  assert.equal(errors.filter(line => line.includes("USB trace")).length, 1);
  port.emit("error", new Error("USB disconnected"));
  await service.requestUpdate(5);
  t.mock.timers.tick(30000);
  port.emit("data", fault);
  assert.match(errors.at(-1), /USB trace.*getValues\(5\)/);
  assert.doesNotMatch(errors.at(-1), /command.device/);
  for (const line of errors) {
    assert.ok(line.length < 2048);
    assert.doesNotMatch(line, /<method|Office|secret|\n/);
  }
});
