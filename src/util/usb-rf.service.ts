import events from "events";
import { XMLParser, XMLValidator } from "fast-xml-parser";
import type { Logging } from "homebridge";
import { SerialPort } from "serialport";
import {
  CommeoState,
  CommeoStatusState,
  HomebridgeStatusState,
} from "../data/commeo-state.js";
import { COMMEO_MAX_POSITION, STOP_TOLERANCE, VENTILATION_PRESET, isIntermediate, type MotorReading, type Ventilation } from "./ventilation.js";

const COMMEO_TIMEOUT = 10000;
const COMMEO_COMMAND_DELAY = 500;
const TRACE_ENTRIES = 12;
const TRACE_INTERVAL_MS = 30000;
const REPORTS_PER_INTERVAL = 5;
const STOP = 0;
const DRIVE_POS_1 = 3;
const DRIVE_POS_2 = 5;
const DRIVE_POS = 7;
const COMMAND_TYPE = 1;
const RESULT_TIMEOUT_MS = 3000;
// Allow a read from the previous result window to answer during the current one.
const READ_FAULT_WINDOW_MS = 2 * RESULT_TIMEOUT_MS;
const QUEUE_STALL_MS = 5000;
const REFRESH_DELAYS_MS = [1000, 2000, 4000, 8000, 16000];
const START_CHECKS = 3;
// Only extend a trip still in motion, covering the 90 s ventilation window.
const TRAVEL_DELAYS_MS = [15000, 20000, 25000];
const RECOVERY_DELAY_MS = 30000;

export class SupersededCommandError extends Error {}

interface Request {
  device: number;
  command?: number;
  target?: number;
  xml: () => string;
}

interface Queued extends Request {
  queuedAt: number;
  resolve: () => void;
  reject: (error: Error) => void;
  owner?: Refresh;
  expiry?: NodeJS.Timeout;
}

interface Pending {
  device: number;
  command: number;
  queuedAt: number;
  sentAt: number;
  acknowledged: boolean;
  possibleSuccess: boolean;
  possibleFault?: "fault" | "rejection";
  repeatedStop: boolean;
  stopResultsComplete?: boolean;
  stopFailure?: Error;
  stopFeedback?: "stopped" | "unchanged" | "unconfirmed";
  stopSource?: "event" | "poll";
  interrupted?: boolean;
  finish: (error?: Error) => void;
}

function confirmsStop(pending: Pending): boolean {
  if (pending.possibleFault) {
    // A delayed command rejection can belong to the superseded press. A bare
    // XML fault has no method ID and needs an unambiguous motor result.
    return pending.possibleFault === "rejection" && pending.repeatedStop && pending.acknowledged &&
      pending.possibleSuccess && !pending.stopFailure && pending.stopFeedback === "stopped";
  }
  if (pending.stopFailure) {
    // A cached poll can't overrule a failure.
    return pending.acknowledged && pending.stopFeedback === "stopped";
  }
  if (pending.stopFeedback !== undefined) {
    return pending.stopFeedback !== "unconfirmed";
  }
  return pending.repeatedStop && pending.acknowledged && pending.possibleSuccess;
}

interface Refresh {
  command: number;
  destination?: number;
  start?: number;
  previous?: number;
  afterStop?: boolean;
  moving?: boolean;
  faulted?: boolean;
  recovering?: boolean;
  progress?: boolean;
  attempts: number;
  timer?: NodeJS.Timeout;
}

function nextRefreshDelay(refresh: Refresh): number | undefined {
  if (refresh.faulted && !refresh.moving && refresh.attempts >= START_CHECKS) {
    return;
  }
  if (refresh.recovering) {
    return RECOVERY_DELAY_MS;
  }
  if (refresh.attempts < REFRESH_DELAYS_MS.length) {
    return REFRESH_DELAYS_MS[refresh.attempts];
  }
  if (refresh.moving) {
    return TRAVEL_DELAYS_MS[refresh.attempts - REFRESH_DELAYS_MS.length];
  }
}

interface LastStop {
  position: number;
  displaced?: number;
  until: number;
  checking?: boolean;
}

type SerialPortLike = Pick<SerialPort, "isOpen" | "open" | "close" | "on" | "removeListener" | "write" | "drain">;

interface Connection {
  port: SerialPortLike;
  ready: Promise<void>;
  rejectReady: (error: Error) => void;
  closed: Promise<void>;
  resolveClosed: () => void;
  invalid: boolean;
  opening: boolean;
  closing: boolean;
  buffer: string;
  onData: (data: Buffer) => void;
}

export interface USBRfServiceOptions {
  serialPortFactory?: (path: string, baudRate: number) => SerialPortLike;
  commandDelayMs?: number;
  timeoutMs?: number;
}

export interface ParsedCommeoStateMessage {
  device: string;
  reading: MotorReading;
  state: CommeoState;
}

const parser = new XMLParser({ parseTagValue: false });

function toArray<T>(value: T | T[] | undefined): T[] {
  if (value === undefined) {
    return [];
  }
  return Array.isArray(value) ? value : [value];
}

export function convertPositionToHomekit(commeoPos: number): number {
  return Math.min(
    100,
    Math.round(100 - (commeoPos / COMMEO_MAX_POSITION) * 100)
  );
}

export function convertPositionToCommeo(homekitPos: number): number {
  return homekitPos > 0
    ? COMMEO_MAX_POSITION -
        Math.min(
          Math.round((homekitPos / 100) * COMMEO_MAX_POSITION),
          COMMEO_MAX_POSITION
        )
    : COMMEO_MAX_POSITION;
}

export function createMovePositionCommand(device: number, targetPos: number): string {
  const commeoTargetPos = convertPositionToCommeo(targetPos);
  return `<methodCall><methodName>selve.GW.command.device</methodName><array><int>${device}</int><int>7</int><int>1</int><int>${commeoTargetPos}</int></array></methodCall>`;
}

export function createStopCommand(device: number): string {
  return `<methodCall><methodName>selve.GW.command.device</methodName><array><int>${device}</int><int>0</int><int>1</int><int>0</int></array></methodCall>`;
}

export function createMoveIntermediatePositionCommand(device: number, pos: 1 | 2): string {
  return `<methodCall><methodName>selve.GW.command.device</methodName><array><int>${device}</int><int>${
    pos === 1 ? DRIVE_POS_1 : 5
  }</int><int>${COMMAND_TYPE}</int><int>0</int></array></methodCall>`;
}

export function createRequestUpdateCommand(device: number): string {
  return `<methodCall><methodName>selve.GW.device.getValues</methodName><array><int>${device}</int></array></methodCall>`;
}

export function parseCommeoStateMessage(input: string): ParsedCommeoStateMessage | undefined {
  if (XMLValidator.validate(input) !== true) {
    return undefined;
  }
  const data = parser.parse(input);
  if (!data.methodCall && !data.methodResponse) {
    return undefined;
  }
  if (data.methodResponse?.fault) {
    return undefined;
  }
  if (
    data.methodCall &&
    data.methodCall.methodName !== "selve.GW.event.device"
  ) {
    return undefined;
  }
  if (data.methodResponse) {
    const responseNames = toArray<string>(data.methodResponse.array?.string);
    if (responseNames[0] !== "selve.GW.device.getValues") {
      return undefined;
    }
  }

  const rawPayload = toArray<unknown>(
    data.methodCall
      ? data.methodCall.array?.int
      : data.methodResponse.array?.int
  );

  if (rawPayload.some(value => typeof value !== "string" || !/^-?\d+$/.test(value))) {
    return undefined;
  }
  const payload = rawPayload.map(Number);

  if (payload.length < 3 || payload.some((value) => !Number.isSafeInteger(value)) ||
      payload[0] < 0 || payload[0] > 63 || payload[2] < 0 || payload[2] > COMMEO_MAX_POSITION) {
    return undefined;
  }

  const reading = { status: payload[1], position: payload[2], target: payload[3], flags: payload[4] };
  return { device: String(payload[0]), reading, state: stateFromReading(reading) };
}

function stateFromReading(reading: MotorReading): CommeoState {
  const PositionState =
    reading.status === CommeoStatusState.MOVING_UP
      ? HomebridgeStatusState.INCREASING
      : reading.status === CommeoStatusState.MOVING_DOWN
      ? HomebridgeStatusState.DECREASING
      : HomebridgeStatusState.STOPPED;
  const CurrentPosition = convertPositionToHomekit(reading.position);
  // Selve §4.8 encodes unreachable, overload and obstruction in bits 0–2.
  const ObstructionDetected = ((reading.flags ?? 0) & 0b111) !== 0;

  return { CurrentPosition, PositionState, ObstructionDetected };
}

function deviceMask(value: unknown): bigint | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const bytes = Buffer.from(value, "base64");
  return bytes.length === 8 && bytes.toString("base64") === value ? bytes.readBigUInt64LE() : undefined;
}

export class USBRfService {
  public readonly eventEmitter = new events.EventEmitter().setMaxListeners(64);
  private readonly ventilation = new Map<number, Ventilation>();
  private connection: Connection | undefined;
  private readonly queue: Queued[] = [];
  private lastCommandAt = -Infinity;
  private running = false;
  private readonly pending = new Set<Pending>();
  private readonly missingResults = new Map<string, number>();
  private lateResponseUntil = 0;
  private readonly lastStop = new Map<number, LastStop>();
  private readonly refreshes = new Map<number, Refresh>();
  private readonly reads = new Map<number, {owner?: Refresh; overlap: boolean}>();
  private readonly readTimes = new Map<number, number[]>();
  private rejectCommand: ((error: Error) => void) | undefined;
  private readonly trace: string[] = [];
  private readonly reports = {
    fault: {nextTraceAt: 0, count: 0},
    command: {nextTraceAt: 0, count: 0},
  };
  private stopped = false;
  private outageReported = false;
  private readonly serialPortFactory: (path: string, baudRate: number) => SerialPortLike;
  private readonly commandDelayMs: number;
  private readonly timeoutMs: number;

  constructor(private readonly log: Logging, private readonly port: string, options: USBRfServiceOptions = {}) {
    this.serialPortFactory = options.serialPortFactory ??
      ((path, baudRate) => new SerialPort({ path, baudRate, autoOpen: false }));
    this.commandDelayMs = options.commandDelayMs ?? COMMEO_COMMAND_DELAY;
    this.timeoutMs = options.timeoutMs ?? COMMEO_TIMEOUT;
  }

  public setVentilation(device: number, calibration: Ventilation): void {
    this.ventilation.set(device, calibration);
  }

  private cancelLearning(): void {
    for (const calibration of this.ventilation.values()) {
      calibration.cancel();
    }
  }

  private record(event: string): void {
    if (this.trace.length === TRACE_ENTRIES) {
      this.trace.shift();
    }
    this.trace.push(`${performance.now().toFixed(1)}ms ${event.slice(0, 100)}`);
  }

  private handleFault(fault: {array?: {int?: string; string?: string}; string?: string} | string): void {
    const fields = typeof fault === "string" ? {string: fault} : fault.array ?? fault;
    const rawCode = typeof fault === "string" ? undefined : fault.array?.int;
    const code = typeof rawCode === "string" && /^\d{1,5}$/.test(rawCode) ? rawCode : "?";
    const detail = typeof fields.string === "string" ? fields.string.slice(0, 80).replace(/[^ -~]/g, " ") : "";
    const now = Date.now();
    const readAge = Math.min(...[...this.readTimes.values()].map(times => now - times[times.length - 1]));
    this.handleRejection("fault", readAge < READ_FAULT_WINDOW_MS || now < this.lateResponseUntil);
    this.record(`fault code=${code}`);
    const age = this.readTimes.size ? `${readAge}ms` : "none";
    this.reportDiagnostic("fault", `Selve gateway fault code=${code} ${detail} readAge=${age}`);
  }

  private reportDiagnostic(kind: "fault" | "command", message: string): void {
    // A burst of motor results must not suppress a gateway fault.
    const reports = this.reports[kind];
    const now = Date.now();
    let history = "";
    if (now >= reports.nextTraceAt) {
      reports.count = 0;
      reports.nextTraceAt = now + TRACE_INTERVAL_MS;
      history = ` USB trace [${this.trace.join(" | ")}]`;
    }
    if (reports.count >= REPORTS_PER_INTERVAL) {
      return;
    }
    if (++reports.count === REPORTS_PER_INTERVAL) {
      history = ` Further ${kind} diagnostics suppressed for the rest of this interval`;
    }
    this.log[kind === "fault" ? "error" : "info"](message + history);
  }

  private reportCommand(pending: Pending, outcome: string): void {
    const {device, command, sentAt, queuedAt, stopFeedback, stopSource} = pending;
    const feedback = stopSource ? `${stopSource}:${stopFeedback}` : "none";
    this.reportDiagnostic("command", `Selve device=${device} command=${command} ${outcome}` +
      ` sent=${sentAt.toFixed(1)}ms queued=${Math.round(sentAt - queuedAt)}ms elapsed=${Math.round(performance.now() - sentAt)}ms` +
      (command === STOP ? ` feedback=${feedback} overlap=${pending.repeatedStop} ack=${pending.acknowledged}` : ""));
  }

  private handleCommandResult(result?: { int?: unknown; base64?: unknown }): void {
    const fields = result?.int;
    if (!Array.isArray(fields) || fields[1] !== String(COMMAND_TYPE)) {
      return;
    }
    const command = Number(fields[0]);
    if (String(command) !== fields[0]) {
      return;
    }
    // Selve §9.5 reports separate success and failure masks, starting at device 0.
    const masks = Array.isArray(result?.base64) ? result.base64 : [];
    const success = deviceMask(masks[0]);
    const failure = deviceMask(masks[1]);
    if (fields.length !== 3 || masks.length !== 2 || success === undefined || failure === undefined ||
        (success & failure) !== 0n || (success | failure) === 0n || fields[2] !== (failure === 0n ? "1" : "0")) {
      this.log.warn("Cannot identify motors in Selve command result");
      return;
    }
    const masksText = `success=0x${success.toString(16)} failure=0x${failure.toString(16)}`;
    this.record(`result command=${command} ${masksText}`);
    let unmatched = 0n;
    for (let device = 0; device < 64; device++) {
      const bit = 1n << BigInt(device);
      if (!((success | failure) & bit)) {
        continue;
      }
      const key = `${device}/${command}`;
      const late = this.missingResults.get(key) ?? 0;
      if (late > 1) {
        this.missingResults.set(key, late - 1);
      } else {
        this.missingResults.delete(key);
      }
      const pending = [...this.pending].find(p => p.device === device && p.command === command);
      if (!pending) {
        unmatched |= bit;
        continue;
      }
      if (pending.repeatedStop && !late) pending.stopResultsComplete = true;
      if (failure & bit) {
        const error = new Error(`Selve command ${command} failed for device ${device}`);
        // Stop replies have no sequence number. Mixed results need motor feedback in either order.
        if (pending.repeatedStop && (late || pending.possibleSuccess)) {
          pending.stopFailure = error;
          this.reportCommand(pending, `ambiguous failure ${masksText}`);
        } else {
          pending.finish(error);
          this.reportCommand(pending, `failed ${masksText}`);
        }
      } else if (late || pending.stopFailure) {
        pending.possibleSuccess = true;
      } else {
        pending.finish();
        if (pending.possibleFault) {
          this.reportCommand(pending, `success after fault ${masksText}`);
        } else if (command === STOP && performance.now() - pending.queuedAt >= RESULT_TIMEOUT_MS) {
          this.reportCommand(pending, `slow success ${masksText}`);
        }
      }
    }
    if (unmatched) {
      this.reportDiagnostic("command", `Selve unmatched=0x${unmatched.toString(16)} command=${command} ${masksText}`);
    }
  }

  private handleResponse(accepted: boolean): void {
    const late = Date.now() < this.lateResponseUntil;
    this.lateResponseUntil = 0;
    if (!accepted) {
      this.handleRejection("rejection", late);
    } else if (!late) {
      const candidates = [...this.pending].filter(p => !p.acknowledged);
      if (candidates.length === 1) candidates[0].acknowledged = true;
    }
  }

  private handleRejection(kind: "fault" | "rejection", late: boolean): void {
    // Neither response identifies a motor. An older ACK can also arrive first.
    // Keep ambiguity on each candidate until its own result or deadline.
    const ambiguous = late || this.pending.size > 1;
    for (const pending of this.pending) {
      if (pending.acknowledged && pending.command !== STOP) continue;
      if (pending.command === STOP && kind === "fault") {
        pending.possibleFault = "fault";
      } else if (ambiguous || pending.acknowledged) {
        pending.possibleFault ??= kind;
      } else {
        pending.finish(new Error(`Selve gateway rejected command for device ${pending.device}`));
      }
    }
  }

  private cancelRefresh(device: number): void {
    clearTimeout(this.refreshes.get(device)?.timer);
    this.refreshes.delete(device);
  }

  private scheduleRefresh(device: number, refresh: Refresh): void {
    if (this.refreshes.get(device) !== refresh) {
      return;
    }
    const delay = nextRefreshDelay(refresh);
    refresh.timer = setTimeout(async () => {
      if (delay === undefined) {
        // The last reply can still report first motion and extend the trip.
        if (nextRefreshDelay(refresh) === undefined) {
          if (refresh.faulted && !refresh.moving) {
            this.cancelRefresh(device);
            return;
          }
          refresh.recovering = true;
          this.eventEmitter.emit("unavailable", device);
        }
      } else {
        try {
          await this.enqueue({device, xml: () => createRequestUpdateCommand(device)}, refresh);
        } catch {
          if (this.refreshes.get(device) === refresh) {
            this.cancelRefresh(device);
          }
          return;
        }
      }
      this.scheduleRefresh(device, refresh);
    }, delay ?? RESULT_TIMEOUT_MS);
    refresh.timer.unref?.();
  }

  private acceptReading({device: id, reading, state}: ParsedCommeoStateMessage, poll: boolean): boolean {
    const device = Number(id);
    const stopped = reading.status === CommeoStatusState.STOPPED;
    const refresh = this.refreshes.get(device);
    const last = this.lastStop.get(device);
    const near = (raw?: number) => raw !== undefined && Math.abs(reading.position - raw) <= STOP_TOLERANCE;
    const fault = state.ObstructionDetected;
    if (poll) {
      // A single reply consumes one read. Keep the newest possible fault source.
      const times = this.readTimes.get(device);
      times?.shift();
      if (!times?.length) this.readTimes.delete(device);
      const read = this.reads.get(device);
      this.reads.delete(device);
      // Without a request ID either reply could be the old one. Let the next
      // poll settle the position, but always surface a reported fault.
      if ((!read || read.owner !== refresh || read.overlap) && !fault) {
        return false;
      }
    }
    if (refresh) {
      if (refresh.recovering && !stopped && !fault) {
        return false;
      }
      if (fault && refresh.command !== STOP && !refresh.recovering) {
        refresh.faulted = true;
      }
      if (stopped) {
        const preset = refresh.command === DRIVE_POS_1 || refresh.command === DRIVE_POS_2;
        const cached = refresh.command !== STOP &&
          ((near(refresh.start) && (poll || !refresh.moving)) || (poll && preset && refresh.start === undefined));
        const displaced = near(refresh.previous) || (refresh.afterStop && !poll && !refresh.moving);
        if (!fault && refresh.attempts < START_CHECKS && !near(refresh.destination)) {
          // A clear event can precede motion. Publish it without ending verification.
          if (refresh.faulted && !refresh.moving && near(last?.position)) {
            return !poll;
          }
          if (cached || displaced) {
            return false;
          }
        }
        refresh.progress = !fault && near(refresh.destination) && (!refresh.moving || refresh.progress);
        // A fault can report stopped just before the motor starts. Keep the existing reads alive.
        if (fault && refresh.faulted) {
          refresh.moving = false;
        } else {
          this.cancelRefresh(device);
        }
      } else if (reading.status === CommeoStatusState.MOVING_UP || reading.status === CommeoStatusState.MOVING_DOWN) {
        refresh.moving = true;
        if (refresh.command === DRIVE_POS_1 || refresh.command === DRIVE_POS_2) {
          refresh.destination = reading.target;
          refresh.progress = !fault && isIntermediate(reading.target);
        } else if (refresh.command === DRIVE_POS) {
          refresh.progress = !fault && reading.target !== undefined && reading.target === refresh.destination &&
            (reading.status === CommeoStatusState.MOVING_UP ? reading.position > reading.target : reading.position < reading.target);
        }
      } else {
        refresh.progress = false;
      }
    }
    if (stopped) {
      // The old stop can arrive even after the new final event. Check once
      // on conflict. Real remote movement clears this guard immediately.
      if (!refresh && !fault && last && Date.now() < last.until) {
        if (near(last.position)) {
          return true;
        }
        if (!poll && near(last.displaced)) {
          if (!last.checking) {
            last.checking = true;
            void this.requestUpdate(device).catch(() => undefined);
          }
          return false;
        }
      }
      this.lastStop.set(device, {
        position: reading.position,
        displaced: refresh?.previous ?? (refresh?.command === DRIVE_POS ? refresh.start : undefined),
        until: Date.now() + RESULT_TIMEOUT_MS,
      });
    } else {
      this.lastStop.delete(device);
    }
    // Keep checking until the result deadline, even after a stopped event ended polling.
    for (const pending of this.pending) {
      if (pending.device === device && pending.command === STOP) {
        pending.stopSource = poll ? "poll" : "event";
        pending.stopFeedback = !stopped || fault ? "unconfirmed" :
          poll && near(last?.position) ? "unchanged" : "stopped";
      }
    }
    return true;
  }

  private handleData(connection: Connection, data: Buffer): void {
    if (connection.invalid) {
      return;
    }
    connection.buffer += data.toString();
    let end: RegExpExecArray | null;
    while ((end = /<\/method(?:Response|Call)>/.exec(connection.buffer))) {
      const length = end.index + end[0].length;
      const frame = connection.buffer.slice(0, length).trim();
      connection.buffer = connection.buffer.slice(length);
      const start = Math.max(frame.lastIndexOf("<methodCall>"), frame.lastIndexOf("<methodResponse>"));
      const input = start < 0 ? frame : frame.slice(start);
      try {
        if (XMLValidator.validate(input) !== true) {
          this.log.warn("Ignoring malformed Selve XML");
          continue;
        }
        const message = parser.parse(input);
        if (message.methodResponse?.fault) {
          this.handleFault(message.methodResponse.fault);
          continue;
        }
        const response = message.methodResponse?.array;
        const call = message.methodCall;
        if (response?.string === "selve.GW.command.device" && ["0", "1"].includes(response.int)) {
          this.record(`command.device response=${response.int}`);
          this.handleResponse(response.int === "1");
          continue;
        }
        if (call?.methodName === "selve.GW.command.result") {
          this.handleCommandResult(call.array);
          continue;
        }
        const parsed = parseCommeoStateMessage(input);
        if (parsed) {
          // Reopening the port alone doesn't prove the gateway is responding.
          this.outageReported = false;
          if (response) {
            this.record(`getValues response=${parsed.device}`);
          }
          if (!this.acceptReading(parsed, !!response)) {
            continue;
          }
          if (parsed.state.ObstructionDetected) {
            this.reportDiagnostic("command", `Selve device=${parsed.device} status=${parsed.reading.status} flags=${parsed.reading.flags}`);
          }
          const calibration = this.ventilation.get(Number(parsed.device));
          if (calibration) {
            const { status, position, target, flags } = parsed.reading;
            this.log.debug(`Selve calibration device ${parsed.device}: status=${status} position=${position} target=${target} flags=${flags}`);
            calibration.observe(parsed.reading);
            parsed.state.CurrentPosition = calibration.toHome(position, status) ?? parsed.state.CurrentPosition;
          }
          this.eventEmitter.emit(parsed.device, parsed.state);
        } else {
          this.log.debug("Ignoring unknown Selve message", input);
        }
      } catch (error) {
        this.log.warn("Unable to read Selve message", String(error));
      }
    }
    if (connection.buffer.length > 65536) {
      connection.buffer = "";
      this.log.warn("Discarding oversized incomplete Selve message");
    }
  }

  private closeConnection(connection: Connection): void {
    if (connection.opening || connection.closing) {
      return;
    }
    if (!connection.port.isOpen) {
      if (this.connection === connection) {
        this.connection = undefined;
      }
      connection.resolveClosed();
      return;
    }
    connection.closing = true;
    connection.port.close((error?: Error | null) => {
      connection.closing = false;
      if (error) {
        this.log.error("Unable to close Selve USB port", error.message);
      }
      // Never open a second connection while this one still owns the port.
      if (!connection.port.isOpen) {
        if (this.connection === connection) {
          this.connection = undefined;
        }
        connection.resolveClosed();
      }
    });
  }

  private reportOutage(error: Error): void {
    if (!this.stopped && !this.outageReported) {
      this.outageReported = true;
      this.log.warn(`Selve USB gateway unavailable on ${this.port}: ${error.message}. Retrying status requests automatically.`);
    }
  }

  private invalidate(connection: Connection, error: Error): void {
    if (!connection.invalid) {
      connection.invalid = true;
      connection.buffer = "";
      connection.port.removeListener("data", connection.onData);
      connection.rejectReady(error);
      if (this.connection === connection) {
        this.trace.length = 0;
        this.reportOutage(error);
        this.cancelLearning();
        this.cancelRequests(error);
        this.rejectCommand?.(error);
        this.eventEmitter.emit("unavailable");
      }
    }
    this.closeConnection(connection);
  }

  private openPort(): Connection {
    if (this.stopped) {
      throw new Error("Selve USB service has shut down");
    }
    if (this.connection) {
      if (this.connection.invalid) {
        throw new Error("Selve USB connection is still closing; try again");
      }
      return this.connection;
    }
    const port = this.serialPortFactory(this.port, 115200);
    let resolveReady!: () => void;
    let rejectReady!: (error: Error) => void;
    const ready = new Promise<void>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    let resolveClosed!: () => void;
    const closed = new Promise<void>(resolve => { resolveClosed = resolve; });
    // Errors may arrive synchronously from a test binding or during shutdown.
    void ready.catch(() => undefined);
    const connection: Connection = {
      port, ready, rejectReady, closed, resolveClosed, invalid: false, opening: true, closing: false,
      buffer: "", onData: (data) => this.handleData(connection, data),
    };
    this.connection = connection;
    port.on("data", connection.onData);
    port.on("error", (error: Error) => this.invalidate(connection, error));
    port.on("close", () => {
      this.invalidate(connection, new Error("Selve USB connection closed"));
    });
    try {
      port.open((error?: Error | null) => {
        connection.opening = false;
        if (error) {
          this.invalidate(connection, error);
        } else if (connection.invalid || this.stopped) {
          this.invalidate(connection, new Error("Selve USB operation was cancelled"));
        } else {
          resolveReady();
        }
      });
    } catch (error) {
      connection.opening = false;
      this.invalidate(connection, error instanceof Error ? error : new Error(String(error)));
    }
    return connection;
  }

  public hasQueuedSlider(device: number): boolean {
    return this.queue.some(q => q.device === device && q.target !== undefined);
  }

  private cancelRequests(error: Error): void {
    for (const queued of this.queue.splice(0)) {
      if (!this.stopped && queued.command === STOP) {
        this.queue.push(queued);
        continue;
      }
      clearTimeout(queued.expiry);
      queued.reject(error);
    }
    for (const pending of this.pending) {
      pending.finish(error);
    }
    for (const device of this.refreshes.keys()) {
      this.cancelRefresh(device);
    }
    this.lastStop.clear();
    this.missingResults.clear();
    this.lateResponseUntil = 0;
    this.reads.clear();
    this.readTimes.clear();
  }

  private expireOnStall(move: Queued): void {
    // Measure lack of progress, not the size or expected duration of a scene.
    const expire = () => {
      const remaining = this.lastCommandAt + QUEUE_STALL_MS - Date.now();
      if (remaining > 0) {
        move.expiry = setTimeout(expire, remaining);
        return;
      }
      this.queue.splice(this.queue.indexOf(move), 1);
      move.reject(new Error(`Queued move expired for device ${move.device}`));
    };
    move.expiry = setTimeout(expire, QUEUE_STALL_MS);
  }

  private enqueue(request: Request, owner?: Refresh): Promise<void> {
    if (this.stopped) {
      return Promise.reject(new Error("Selve USB service has shut down"));
    }
    const {device, command} = request;
    if (command !== undefined) {
      if (command === STOP) {
        this.eventEmitter.emit("stop", device);
      }
      if ([...this.pending].some(p => p.device === device && p.command === DRIVE_POS_1)) {
        this.ventilation.get(device)?.cancel();
      }
      for (const queued of [...this.queue]) {
        if (queued.device === device && queued.command !== undefined && queued.command !== STOP &&
            (command === STOP || (request.target !== undefined && queued.target !== undefined))) {
          this.queue.splice(this.queue.indexOf(queued), 1);
          clearTimeout(queued.expiry);
          queued.reject(new SupersededCommandError(`Superseded move for device ${device}`));
        }
      }
    }
    return new Promise((resolve, reject) => {
      const queued: Queued = {...request, resolve, reject, owner, queuedAt: performance.now()};
      const index = this.queue.findIndex(q => command === STOP ? q.command !== STOP :
        command !== undefined && q.command === undefined);
      if (command !== undefined && command !== STOP) {
        this.expireOnStall(queued);
      }
      this.queue.splice(index === -1 ? this.queue.length : index, 0, queued);
      void this.runQueue();
    });
  }

  private rememberMissing(pending: Pending, superseded = false): void {
    if (!pending.acknowledged) {
      this.lateResponseUntil = Date.now() + RESULT_TIMEOUT_MS;
    }
    // Stopped feedback confirms motion but consumes no outstanding RF replies.
    if (pending.stopResultsComplete) return;
    const key = `${pending.device}/${pending.command}`;
    if (superseded || pending.repeatedStop) {
      this.missingResults.set(key, (this.missingResults.get(key) ?? 0) + 1);
    } else if (pending.possibleSuccess) {
      this.missingResults.delete(key);
    } else {
      this.missingResults.set(key, 1);
    }
  }

  private interruptPending(device: number, command: number): Pending | undefined {
    let previousStop: Pending | undefined;
    // Stop has its own mask. Keep listening for the move until another
    // command with the same mask makes the two results indistinguishable.
    for (const previous of this.pending) {
      if (previous.device !== device) {
        continue;
      }
      if (previous.command === command) {
        if (command === STOP) previousStop = previous;
        this.rememberMissing(previous, true);
        previous.finish(previousStop
          ? new SupersededCommandError(`Superseded Stop for device ${device}`)
          : new Error("Selve move interrupted by Stop"));
      } else if (command === STOP) {
        previous.interrupted = true;
      }
    }
    return previousStop;
  }

  private beginCommand(request: Queued, command: number): Promise<void> {
    const {device, target} = request;
    const calibration = this.ventilation.get(device);
    this.lastCommandAt = Date.now();
    const previousStop = this.interruptPending(device, command);
    const prior = this.refreshes.get(device);
    this.cancelRefresh(device);
    const refresh: Refresh = {
      command, attempts: 0, start: this.lastStop.get(device)?.position,
      previous: prior?.destination, afterStop: command !== STOP && prior?.command === STOP,
      destination: command === DRIVE_POS && target !== undefined
        ? convertPositionToCommeo(calibration?.toMotorPercent(target) ?? target) : undefined,
    };
    this.refreshes.set(device, refresh);
    this.scheduleRefresh(device, refresh);
    if (command === STOP) {
      calibration?.cancel();
    } else {
      calibration?.beginMove(command === DRIVE_POS_1);
    }
    return new Promise((resolve, reject) => {
      const pending: Pending = {
        device, command, repeatedStop: !!previousStop, possibleFault: previousStop?.possibleFault,
        acknowledged: false, possibleSuccess: false,
        queuedAt: request.queuedAt, sentAt: performance.now(),
        finish: error => {
          clearTimeout(timeout);
          this.pending.delete(pending);
          if (error) {
            // A failed replacement leaves its predecessor free to finish.
            refresh.previous = undefined;
            refresh.afterStop = false;
            if (!pending.interrupted) {
              calibration?.cancel();
            }
            reject(error);
          } else {
            if (command === DRIVE_POS_1 && calibration && !pending.interrupted) {
              const stopped = calibration.confirm(this.lastStop.get(device)?.position, REFRESH_DELAYS_MS[0]);
              if (stopped) {
                const state = stateFromReading(stopped);
                state.CurrentPosition = calibration.toHome(stopped.position, stopped.status) ?? state.CurrentPosition;
                this.eventEmitter.emit(String(device), state);
              }
            }
            resolve();
          }
          void this.runQueue();
        },
      };
      const timeout = setTimeout(() => {
        // Give explicit failures the full result window before trusting motion.
        const matchingMove = command === DRIVE_POS && refresh.moving && refresh.progress && !pending.interrupted;
        const confirmed = command === STOP ? confirmsStop(pending) :
          !pending.possibleFault && !refresh.faulted && (matchingMove || (pending.possibleSuccess && refresh.progress));
        this.rememberMissing(pending);
        if (confirmed) {
          pending.finish();
        } else {
          const reason = pending.possibleFault ? "gateway rejected a request, no confirmed result" : "gateway result timeout";
          pending.finish(pending.stopFailure ?? new Error(`Selve ${reason} for device ${device}`));
        }
        if (command === STOP) {
          this.reportCommand(pending, `timeout ${confirmed ? "recovered" : "failed"}` +
            ` possibleSuccess=${pending.possibleSuccess} failureSeen=${!!pending.stopFailure} possibleFault=${!!pending.possibleFault}`);
        }
      }, RESULT_TIMEOUT_MS);
      this.pending.add(pending);
    });
  }

  private nextIndex(): number {
    const active = [...this.pending].filter(p => !p.interrupted);
    return this.queue.findIndex(({device, command}) => command === undefined || command === STOP ||
      !active.some(p => p.device === device));
  }

  private async runQueue(): Promise<void> {
    if (this.running) {
      return;
    }
    this.running = true;
    while (this.nextIndex() >= 0) {
      const opening = !this.connection || this.connection.invalid;
      let request: Queued | undefined;
      let result: Promise<void> | undefined;
      try {
        await this.writeSerialNow(() => {
          // Choose at write time so Stop and expiry apply during USB open too.
          const index = this.nextIndex();
          if (index < 0) {
            return;
          }
          [request] = this.queue.splice(index, 1);
          clearTimeout(request.expiry);
          const {device, command, owner} = request;
          if (command !== undefined) {
            result = this.beginCommand(request, command);
            void result.catch(() => undefined);
          } else if (owner && this.refreshes.get(device) !== owner) {
            request.resolve();
            request = undefined;
            return;
          } else {
            if (owner) {
              owner.attempts++;
            }
            const current = this.refreshes.get(device);
            const prior = this.reads.get(device);
            this.reads.set(device, {owner: current, overlap: !!prior && prior.owner !== current});
            const now = Date.now();
            const recent = this.readTimes.get(device)?.filter(time => now - time < READ_FAULT_WINDOW_MS) ?? [];
            this.readTimes.set(device, [...recent, now]);
          }
          const xml = request.xml();
          const method = command === undefined ? "getValues" : "command.device";
          const args = Array.from(xml.matchAll(/<int>(\d+)<\/int>/g), match => match[1]).join(",");
          this.record(`write ${method}(${args}) ${Buffer.byteLength(xml)}B queued=${Math.round(performance.now() - request.queuedAt)}ms`);
          return xml;
        });
        // Drain gates USB writes. RF results gate only the corresponding motor.
        if (request && result) {
          void result.then(request.resolve, request.reject);
        } else {
          request?.resolve();
        }
      } catch (error) {
        // A reset before selection leaves an unsent Stop in the queue. A failed reopen must reject it.
        const failed = request ?? (opening ? this.queue.shift() : undefined);
        clearTimeout(failed?.expiry);
        failed?.reject(error instanceof Error ? error : new Error(String(error)));
      }
      if (!this.stopped && request) {
        await new Promise(resolve => setTimeout(resolve, this.commandDelayMs));
      }
    }
    this.running = false;
  }

  private writeSerialNow(commandXml: () => string | undefined): Promise<void> {
    return new Promise((resolve, reject) => {
      let settled = false;
      let connection: Connection | undefined;
      let phase = "waiting for the previous connection to close";
      const finish = (error?: Error | null) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timeout);
        this.rejectCommand = undefined;
        if (error) {
          if (connection) {
            this.invalidate(connection, error);
          } else {
            this.reportOutage(error);
          }
          reject(error);
        } else {
          resolve();
        }
      };
      const timeout = setTimeout(() => finish(new Error(`Selve USB command timeout: ${phase}`)), this.timeoutMs);
      this.rejectCommand = finish;
      const closing = this.connection?.invalid ? this.connection.closed : Promise.resolve();
      void closing.then(() => {
        if (settled) {
          return;
        }
        connection = this.openPort();
        phase = "opening the port";
        const current = connection;
        void current.ready.then(() => {
          // A timed-out open must never send the abandoned command later.
          if (settled || current.invalid || this.stopped) {
            return;
          }
          phase = "writing to the port";
          const xml = commandXml();
          if (!xml) {
            finish();
            return;
          }
          current.port.write(xml, (error?: Error | null) => {
            if (settled) {
              return;
            }
            if (error) {
              finish(error);
            } else {
              phase = "draining the port";
              current.port.drain(error => {
                if (!settled && !error) {
                  this.record("drain");
                }
                finish(error);
              });
            }
          });
        }).catch(finish);
      }).catch(error => {
        finish(error instanceof Error ? error : new Error(String(error)));
      });
    });
  }

  public shutdown(): void {
    this.stopped = true;
    this.eventEmitter.emit("shutdown");
    const error = new Error("Selve USB service has shut down");
    this.cancelRequests(error);
    this.rejectCommand?.(error);
    if (this.connection) {
      this.invalidate(this.connection, error);
    }
  }

  public sendMovePosition(
    device: number,
    targetPos: number
  ): Promise<void> {
    const calibration = this.ventilation.get(device);
    if (calibration && targetPos === calibration.percent) {
      return this.enqueue({device, command: DRIVE_POS_1, target: targetPos, xml: () => createMoveIntermediatePositionCommand(device, VENTILATION_PRESET)});
    }
    return this.enqueue({
      device, command: DRIVE_POS, target: targetPos,
      xml: () => createMovePositionCommand(device, calibration?.toMotorPercent(targetPos) ?? targetPos),
    });
  }

  public sendStop(device: number): Promise<void> {
    return this.enqueue({device, command: STOP, xml: () => createStopCommand(device)});
  }

  public sendMoveIntermediatePosition(device: number, pos: 1 | 2): Promise<void> {
    return this.enqueue({
      device, command: pos === 1 ? DRIVE_POS_1 : DRIVE_POS_2,
      xml: () => createMoveIntermediatePositionCommand(device, pos),
    });
  }

  public requestUpdate(device: number): Promise<void> {
    return this.enqueue({device, xml: () => createRequestUpdateCommand(device)});
  }
}
