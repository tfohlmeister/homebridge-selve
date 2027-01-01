import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { performance } from "node:perf_hooks";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { USBRfService, convertPositionToCommeo } from "../dist/util/usb-rf.service.js";
import { Ventilation } from "../dist/util/ventilation.js";
import { commandResult } from "./fixtures/command-result.mjs";

function gateway(t, autoResult = false, drainMs = 0) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const commands = [], reads = [], states = [];
  const port = new EventEmitter();
  const receive = xml => port.emit("data", xml);
  const ack = value => receive(`<methodResponse><array><string>selve.GW.command.device</string><int>${value}</int></array></methodResponse>`);
  port.open = done => { port.isOpen = true; done(); };
  port.close = done => { port.isOpen = false; done(); };
  port.drain = done => drainMs ? globalThis.setTimeout(done, drainMs) : done();
  port.write = (xml, done) => {
    const [device, command] = Array.from(xml.matchAll(/<int>(\d+)<\/int>/g), m => Number(m[1]));
    if (command === undefined) {
      reads.push(device);
    } else {
      commands.push([device, command]);
      ack(1);
      if (autoResult) globalThis.setTimeout(() => receive(commandResult([device], [], command)), 450);
    }
    done();
  };
  const diagnostics = [], errors = [];
  const log = { debug() {}, info: line => diagnostics.push(line), error: line => errors.push(line), warn() {} };
  const usb = new USBRfService(log, "/dev/mock", {serialPortFactory: () => port});
  usb.eventEmitter.on("4", state => states.push(state.CurrentPosition));
  t.after(() => usb.shutdown());
  async function advance(ms) {
    await setImmediate();
    for (let elapsed = 0; elapsed < ms; elapsed += 50) {
      t.mock.timers.tick(Math.min(50, ms - elapsed));
      await setImmediate();
    }
  }
  function status(state, position, target, event = false) {
    const ints = [4, state, position, target, 32].map(n => `<int>${n}</int>`).join("");
    receive(event
      ? `<methodCall><methodName>selve.GW.event.device</methodName><array>${ints}</array></methodCall>`
      : `<methodResponse><array><string>selve.GW.device.getValues</string>${ints}</array></methodResponse>`);
  }
  return {usb, port, advance, receive, commands, reads, status, states, diagnostics, errors};
}

async function loseResult(g) {
  const failed = assert.rejects(g.usb.sendMovePosition(4, 80));
  await g.advance(4500);
  await failed;
}

test("a lost result does not poison later moves during real travel", async t => {
  const g = gateway(t);
  await loseResult(g);
  for (const target of [70, 90]) {
    const move = g.usb.sendMovePosition(4, target).catch(error => error);
    await g.advance(450);
    g.receive(commandResult([4], [], 7));
    await g.advance(550);
    g.status(2, 30000, convertPositionToCommeo(target), true);
    await g.advance(3500);
    assert.equal(await move, undefined);
  }
  assert.equal(g.commands.length, 3);
});

for (const backlog of [0, 3, 8]) {
  test(`eight shutters with 450 ms results fit in a scene behind ${backlog} pending reads`, async t => {
    const g = gateway(t, true);
    const devices = Array.from({length: 8}, (_, i) => i);
    const reads = devices.slice(0, backlog);
    const startup = Promise.all(reads.map(id => g.usb.requestUpdate(id)));
    await g.advance(50);
    const results = Promise.allSettled(devices.map(id => g.usb.sendMovePosition(id, 80)));
    await g.advance(5000);
    assert.deepEqual(g.commands.map(([id]) => id), devices);
    assert.ok((await results).every(r => r.status === "fulfilled"));
    await g.advance(4000);
    await startup;
    assert.deepEqual(g.reads.slice(0, backlog), reads);
  });
}

test("Stop for another motor only waits for serial pacing", async t => {
  const g = gateway(t);
  const first = assert.rejects(g.usb.sendStop(4));
  await g.advance(50);
  const second = g.usb.sendStop(5).catch(error => error);
  await g.advance(450);
  assert.deepEqual(g.commands, [[4, 0], [5, 0]]);
  g.receive(commandResult([5], [], 0));
  await g.advance(4000);
  await first;
  assert.equal(await second, undefined);
});

for (const preset of [1, 2]) {
  for (const offset of [-1, 0, 1]) {
    test(`a cached first poll with offset ${offset} does not end Position ${preset} tracking`, async t => {
      const g = gateway(t);
      const learned = [];
      g.usb.setVentilation(4, new Ventilation(10, undefined, p => learned.push(p)));
      await g.usb.requestUpdate(4);
      g.status(1, 32768, 32768);
      g.reads.length = 0;
      await g.advance(500);
      const move = g.usb.sendMoveIntermediatePosition(4, preset);
      await g.advance(450);
      g.receive(commandResult([4], [], preset === 1 ? 3 : 5));
      await move;
      await g.advance(1000);
      assert.deepEqual(g.reads, [4]);
      g.status(1, 32768 + offset, 32768);
      await g.advance(2500);
      assert.deepEqual(g.reads, [4, 4]);
      g.status(3, 40000, 57534);
      await g.advance(4000);
      assert.equal(g.reads.length, 3);
      g.status(1, 57534, 57534);
      assert.deepEqual(learned, preset === 1 ? [57534] : []);
      assert.equal(g.states.at(-1), preset === 1 ? 10 : 12);
    });
  }

  test(`motion confirms Position ${preset} after a missing result`, async t => {
    const g = gateway(t);
    const first = assert.rejects(g.usb.sendMoveIntermediatePosition(4, preset), /timeout/);
    await g.advance(4000);
    await first;
    const next = g.usb.sendMoveIntermediatePosition(4, preset).catch(error => error);
    await g.advance(450);
    g.receive(commandResult([4], [], preset === 1 ? 3 : 5));
    await g.advance(150);
    g.status(3, 38000, 57534, true);
    await g.advance(2500);
    assert.equal(await next, undefined);
  });
}

test("two successes after a timeout confirm the second identical move", async t => {
  const g = gateway(t);
  await loseResult(g);
  const move = g.usb.sendMovePosition(4, 80).catch(error => error);
  await g.advance(100);
  g.receive(commandResult([4], [], 7));
  await g.advance(350);
  g.receive(commandResult([4], [], 7));
  await g.advance(4000);
  assert.equal(await move, undefined);
});

test("the last poll accepts a delayed reply and stops without replay", async t => {
  const g = gateway(t, true);
  const move = g.usb.sendMovePosition(4, 80);
  await g.advance(31450);
  await move;
  assert.equal(g.reads.length, 5);
  g.status(1, convertPositionToCommeo(80), 0);
  assert.deepEqual(g.states, [80]);
  await g.advance(120000);
  assert.equal(g.reads.length, 5);
  assert.deepEqual(g.commands, [[4, 7]]);
});

for (const delay of [1300, 3000]) {
  test(`a late success cannot beat a motor rejection on a retry at ${4500 + delay} ms`, async t => {
    const g = gateway(t);
    await loseResult(g);
    await g.advance(delay);
    const move = g.usb.sendMovePosition(4, 60).catch(error => error);
    await g.advance(250);
    g.receive(commandResult([4], [], 7));
    await g.advance(200);
    g.receive(commandResult([], [4], 7));
    assert.match(String(await move), /failed/);
  });
}

test("a late result before the next write leaves the next result unambiguous", async t => {
  const g = gateway(t);
  await loseResult(g);
  g.receive(commandResult([4], [], 7));
  const move = g.usb.sendMovePosition(4, 75);
  await g.advance(450);
  g.receive(commandResult([4], [], 7));
  await move;
});

test("the same result mask can confirm or reject different motors independently", async t => {
  const g = gateway(t);
  const moves = Promise.allSettled([4, 63, 0].map(device => g.usb.sendMovePosition(device, 80)));
  await g.advance(1100);
  g.receive(commandResult([4, 0], [63], 7));
  assert.deepEqual((await moves).map(r => r.status), ["fulfilled", "rejected", "fulfilled"]);
});

test("a reply to an outstanding poll cannot undo a later stop event", async t => {
  const g = gateway(t, true);
  const move = g.usb.sendMovePosition(4, 80);
  await g.advance(1050);
  await move;
  g.status(1, convertPositionToCommeo(55), 0, true);
  g.status(1, convertPositionToCommeo(50), 0);
  await g.advance(30000);
  assert.deepEqual(g.states, [55]);
  assert.deepEqual(g.reads, [4]);
});

test("a cached preset poll after a start event preserves the moving target for learning", async t => {
  const g = gateway(t, true);
  const learned = [];
  g.usb.setVentilation(4, new Ventilation(10, undefined, p => learned.push(p)));
  const move = g.usb.sendMoveIntermediatePosition(4, 1);
  await g.advance(500);
  await move;
  g.status(3, 38000, 57534, true);
  await g.advance(600);
  g.status(1, 32768, 32768);
  await g.advance(2000);
  g.status(1, 57534, 57534);
  assert.deepEqual(learned, [57534]);
  assert.equal(g.states.at(-1), 10);
});

test("only the moving motor is marked unavailable when travel checks run out", async t => {
  const g = gateway(t, true);
  const unavailable = [];
  g.usb.eventEmitter.on("unavailable", id => unavailable.push(id));
  const move = g.usb.sendMovePosition(4, 80);
  await g.advance(31450);
  await move;
  g.status(2, 30000, convertPositionToCommeo(80));
  await g.advance(90000);
  assert.deepEqual(unavailable, [4]);
  assert.equal(g.reads.length, 8);
  await g.advance(180000);
  assert.deepEqual(g.reads, Array(14).fill(4));
  assert.deepEqual(unavailable, [4]);
  assert.deepEqual(g.commands, [[4, 7]]);
});

test("a missing result guards just the next reply even without progress", async t => {
  const g = gateway(t);
  await loseResult(g);
  const ambiguous = assert.rejects(g.usb.sendMovePosition(4, 70), /timeout/);
  await g.advance(450);
  g.receive(commandResult([4], [], 7));
  await g.advance(3000);
  await ambiguous;
  const fresh = g.usb.sendMovePosition(4, 65);
  await g.advance(550);
  g.receive(commandResult([4], [], 7));
  await fresh;
});

for (const [count, drainMs] of [[12, 0], [16, 0], [64, 0], [64, 100]]) {
  test(`all ${count} shutters in a large scene get a turn with ${drainMs} ms drains`, async t => {
    const g = gateway(t, true, drainMs);
    const devices = Array.from({length: count}, (_, i) => i);
    const results = Promise.allSettled(devices.map(id => g.usb.sendMovePosition(id, 0)));
    await g.advance(count * (500 + drainMs));
    assert.deepEqual(g.commands.map(([id]) => id), devices);
    assert.ok((await results).every(r => r.status === "fulfilled"));
  });
}

test("pressing Stop again does not wait for a lost Stop result", async t => {
  const g = gateway(t);
  const first = assert.rejects(g.usb.sendStop(4), /Superseded/);
  await g.advance(1000);
  const second = g.usb.sendStop(4);
  await g.advance(600);
  assert.deepEqual(g.commands, [[4, 0], [4, 0]]);
  g.receive(commandResult([4], [], 0));
  await g.advance(3000);
  await Promise.all([first, second]);
});

for (const failureFirst of [true, false]) {
  for (const stopped of [true, false]) {
    test(`mixed Stop results require a stopped motor, failure first=${failureFirst}, stopped=${stopped}`, async t => {
      const g = gateway(t);
      const first = assert.rejects(g.usb.sendStop(4), /Superseded/);
      await g.advance(600);
      const second = g.usb.sendStop(4).catch(error => error);
      await g.advance(150);
      await first;
      const failure = commandResult([], [4], 0);
      const success = commandResult([4], [], 0);
      g.receive(failureFirst ? failure : success);
      await g.advance(300);
      g.receive(failureFirst ? success : failure);
      g.status(stopped ? 1 : 2, 20000, stopped ? 20000 : 0, true);
      await g.advance(3000);
      if (stopped) assert.equal(await second, undefined);
      else assert.match((await second).message, /command 0 failed/);
      assert.match(g.diagnostics[0], /ambiguous failure.*failure=0x10.*overlap=true/);
      assert.match(g.diagnostics[1], stopped ? /timeout recovered.*event:stopped/ : /timeout failed.*event:unconfirmed/);
    });
  }
}

for (const missing of [0, 1]) {
  test(`a settled burst of three Stops accounts for late results, missing=${missing}`, async t => {
    const g = gateway(t);
    const superseded = [];
    for (let i = 0; i < 2; i++) {
      superseded.push(assert.rejects(g.usb.sendStop(4), /Superseded/));
      await g.advance(500);
    }
    const third = g.usb.sendStop(4);
    await g.advance(100);
    g.receive(commandResult([], [4], 0));
    g.receive(commandResult([4], [], 0));
    if (!missing) g.receive(commandResult([4], [], 0));
    g.status(1, 20000, 20000, true);
    await g.advance(3000);
    await Promise.all([...superseded, third]);

    const next = g.usb.sendStop(4).catch(error => error);
    await g.advance(100);
    g.receive(commandResult([4], [], 0));
    if (missing) {
      g.receive(commandResult([], [4], 0));
      assert.match((await next).message, /command 0 failed/);
    } else {
      assert.equal(await next, undefined);
    }
  });
}

test("a stopped event confirms a Stop whose result got lost", async t => {
  const g = gateway(t);
  g.status(2, 30000, 0, true);
  const stop = g.usb.sendStop(4).catch(error => error);
  await g.advance(450);
  g.status(1, 20000, 20000, true);
  await g.advance(3000);
  assert.equal(await stop, undefined);
  assert.match(g.diagnostics[0], /device=4 command=0.*timeout recovered.*feedback=event:stopped/);
});

test("a failed second Stop and another motor's timeout retain separate timing and feedback", async t => {
  const g = gateway(t);
  t.mock.method(performance, "now", () => Date.now());
  const first = g.usb.sendStop(4);
  await g.advance(200);
  g.receive(commandResult([4], [], 0));
  await first;
  assert.deepEqual(g.diagnostics, []);
  const recovered = g.usb.sendStop(5);
  const failed = assert.rejects(g.usb.sendStop(4), /command 0 failed for device 4/);
  await g.advance(1000);
  g.status(1, 20000, 20000, true);
  g.receive(commandResult([], [4], 0));
  await failed;
  assert.match(g.diagnostics[0], /device=4 command=0.*failed.*failure=0x10.*queued=800ms.*elapsed=200ms.*feedback=event:stopped/);
  assert.match(g.diagnostics[0], /USB trace.*success=0x10.*command.device\(4,0,1,0\).*failure=0x10/);
  await g.advance(500);
  g.receive("<methodResponse><array><string>selve.GW.device.getValues</string><int>5</int><int>1</int><int>12345</int></array></methodResponse>");
  await g.advance(1800);
  await recovered;
  assert.match(g.diagnostics[1], /device=5 command=0.*timeout recovered.*queued=300ms.*elapsed=3000ms.*feedback=poll:stopped/);
  assert.doesNotMatch(g.diagnostics[1], /USB trace/);
  assert.deepEqual(g.commands, [[4, 0], [5, 0], [4, 0]]);
});

test("a slow positive Stop result is distinguishable from timeout recovery", async t => {
  const g = gateway(t);
  t.mock.method(performance, "now", () => Date.now());
  await g.usb.requestUpdate(5);
  const stop = g.usb.sendStop(4);
  await g.advance(3400);
  g.receive(commandResult([4], [], 0));
  await stop;
  assert.match(g.diagnostics[0], /slow success.*success=0x10.*queued=500ms.*elapsed=2900ms/);
  await g.advance(500);
  assert.equal(g.diagnostics.length, 1);
});

test("a late result after a failed Stop timeout is logged without changing the outcome", async t => {
  const g = gateway(t);
  const failed = assert.rejects(g.usb.sendStop(4), /timeout/);
  await g.advance(3000);
  await failed;
  g.receive(commandResult([4], [], 0));
  assert.match(g.diagnostics[0], /timeout failed.*feedback=none/);
  assert.match(g.diagnostics[1], /unmatched.*command=0 success=0x10/);
  assert.deepEqual(g.commands, [[4, 0]]);
});

test("motor diagnostics are bounded independently of gateway faults and omit raw payloads", async t => {
  const g = gateway(t);
  const move = assert.rejects(g.usb.sendMovePosition(4, 40), /command 7 failed/);
  await g.advance(100);
  const frame = commandResult([6], [4], 7).replace("</array>", "<string>Private room name</string></array>");
  for (let i = 0; i < 50; i++) g.receive(frame);
  await move;
  assert.match(g.diagnostics[0], /device=4 command=7.*failed.*success=0x40 failure=0x10/);
  assert.equal(g.diagnostics.length, 5);
  assert.match(g.diagnostics.at(-1), /suppressed/);
  assert.equal(g.diagnostics.filter(line => line.includes("USB trace")).length, 1);
  g.receive("<methodResponse><fault><array><string>Syntax error!</string><int>8</int></array></fault></methodResponse>");
  assert.match(g.errors[0], /code=8.*USB trace/);
  await g.advance(30000);
  g.receive(frame);
  assert.match(g.diagnostics[5], /unmatched.*USB trace/);
  for (const line of [...g.diagnostics, ...g.errors]) {
    assert.ok(line.length < 2048);
    assert.doesNotMatch(line, /Private|<method|\n/);
  }
});

test("a queued Stop survives a short USB reset without replaying moves", async t => {
  const g = gateway(t);
  const active = assert.rejects(g.usb.sendMovePosition(4, 80), /closed/);
  await g.advance(300);
  const queued = assert.rejects(g.usb.sendMovePosition(5, 40), /closed/);
  const stop = g.usb.sendStop(4).catch(error => error);
  g.port.isOpen = false;
  g.port.emit("close");
  await g.advance(1000);
  g.receive(commandResult([4], [], 0));
  await g.advance(4000);
  await Promise.all([active, queued]);
  assert.deepEqual(g.commands, [[4, 7], [4, 0]]);
  assert.equal(await stop, undefined);
});

test("a USB reset just before the write preserves the unsent Stop", async t => {
  const g = gateway(t);
  await g.usb.requestUpdate(4);
  await g.advance(500);
  const stop = g.usb.sendStop(4).catch(error => error);
  g.port.isOpen = false;
  g.port.emit("close");
  await g.advance(500);
  g.receive(commandResult([4], [], 0));
  await g.advance(3000);
  assert.deepEqual(g.commands, [[4, 0]]);
  assert.equal(await stop, undefined);
});

test("shutdown cancels a queued Stop retained through a USB reset", async t => {
  const g = gateway(t);
  await g.usb.requestUpdate(4);
  const stop = assert.rejects(g.usb.sendStop(4), /shut down/);
  g.port.isOpen = false;
  g.port.emit("close");
  g.usb.shutdown();
  await g.advance(500);
  await stop;
  assert.deepEqual(g.commands, []);
});

for (const [status, description] of [[2, "still moving"], [0, "unknown"]]) {
  test(`one late success cannot confirm a repeated Stop when the motor state is ${description}`, async t => {
    const g = gateway(t);
    const first = assert.rejects(g.usb.sendStop(4), /Superseded/);
    await g.advance(500);
    const second = assert.rejects(g.usb.sendStop(4), /timeout/);
    await g.advance(100);
    g.receive(commandResult([4], [], 0));
    g.status(status, 20000, 0, true);
    await g.advance(3000);
    await Promise.all([first, second]);
  });
}
