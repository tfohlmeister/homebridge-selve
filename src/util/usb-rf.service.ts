import events from "events";
import { XMLParser, XMLValidator } from "fast-xml-parser";
import type { Logging } from "homebridge";
import { SerialPort } from "serialport";
import {
  CommeoState,
  CommeoStatusState,
  HomebridgeStatusState,
} from "../data/commeo-state.js";
import { COMMEO_MAX_POSITION, VENTILATION_PRESET, type MotorReading, type Ventilation } from "./ventilation.js";

const COMMEO_TIMEOUT = 10000;
const COMMEO_COMMAND_DELAY = 500;
const TRACE_ENTRIES = 12;
const TRACE_INTERVAL_MS = 30000;
const FAULT_REPORTS_PER_INTERVAL = 5;
const DRIVE_POS_1 = 3;
const COMMAND_TYPE = 1;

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
  private commandQueue: Promise<void> = Promise.resolve();
  private rejectCommand: ((error: Error) => void) | undefined;
  private readonly trace: string[] = [];
  private nextTraceAt = 0;
  private faultReports = 0;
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

  private reportFault(fault: {array?: {int?: string; string?: string}; string?: string} | string): void {
    const fields = typeof fault === "string" ? {string: fault} : fault.array ?? fault;
    const rawCode = typeof fault === "string" ? undefined : fault.array?.int;
    const code = typeof rawCode === "string" && /^\d{1,5}$/.test(rawCode) ? rawCode : "?";
    const detail = typeof fields.string === "string" ? fields.string.slice(0, 80).replace(/[^ -~]/g, " ") : "";
    this.record(`fault code=${code}`);
    const now = Date.now();
    let history = "";
    if (now >= this.nextTraceAt) {
      this.faultReports = 0;
      this.nextTraceAt = now + TRACE_INTERVAL_MS;
      history = ` USB trace [${this.trace.join(" | ")}]`;
    }
    if (this.faultReports >= FAULT_REPORTS_PER_INTERVAL) {
      return;
    }
    if (++this.faultReports === FAULT_REPORTS_PER_INTERVAL) {
      history = " Further fault diagnostics suppressed for the rest of this interval";
    }
    this.log.error(`Selve gateway fault code=${code} ${detail}${history}`);
  }

  private handleCommandResult(result?: { int?: unknown; base64?: unknown }): void {
    const fields = result?.int;
    if (!Array.isArray(fields) || fields[0] !== String(DRIVE_POS_1) || fields[1] !== String(COMMAND_TYPE)) {
      return;
    }
    // Selve §9.5 reports separate success and failure masks, starting at device 0.
    const masks = Array.isArray(result?.base64) ? result.base64 : [];
    const success = deviceMask(masks[0]);
    const failure = deviceMask(masks[1]);
    if (fields.length !== 3 || masks.length !== 2 || success === undefined || failure === undefined ||
        (success & failure) !== 0n || (success | failure) === 0n || fields[2] !== (failure === 0n ? "1" : "0")) {
      this.cancelLearning();
      this.log.warn("Cannot identify motors in Selve Position 1 result");
      return;
    }
    for (const [device, calibration] of this.ventilation) {
      const bit = 1n << BigInt(device);
      if (failure & bit) {
        calibration.cancel();
        this.log.warn(`Selve Position 1 failed for device ${device}`);
      } else if (success & bit) {
        const stopped = calibration.confirm();
        if (stopped) {
          // A result can arrive after the final position event. Refresh Home now.
          const state = stateFromReading(stopped);
          state.CurrentPosition = calibration.toHome(stopped.position, stopped.status) ?? state.CurrentPosition;
          this.eventEmitter.emit(String(device), state);
        }
      }
    }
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
          this.cancelLearning();
          this.reportFault(message.methodResponse.fault);
          continue;
        }
        const response = message.methodResponse?.array;
        const call = message.methodCall;
        if (response?.string === "selve.GW.command.device" && ["0", "1"].includes(response.int)) {
          this.record(`command.device response=${response.int}`);
          if (response.int === "1") {
            continue;
          }
          this.cancelLearning();
          this.log.warn("Selve gateway reported a failed command");
          continue;
        }
        if (call?.methodName === "selve.GW.command.result") {
          const [success, failure] = toArray(call.array?.base64).map(deviceMask);
          if (success !== undefined && failure !== undefined) {
            this.record(`result command=${Number(call.array.int?.[0])} success=0x${success.toString(16)} failure=0x${failure.toString(16)}`);
          }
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

  private writeSerial(commandXml: () => string): Promise<void> {
    const queuedAt = performance.now();
    const command = this.commandQueue.then(() => this.writeSerialNow(commandXml, queuedAt));
    this.commandQueue = command.catch(() => undefined).then(() =>
      this.stopped ? undefined : new Promise<void>((resolve) => setTimeout(resolve, this.commandDelayMs)));
    return command;
  }

  private writeSerialNow(commandXml: () => string, queuedAt: number): Promise<void> {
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
          const method = xml.includes("command.device") ? "command.device" : "getValues";
          const args = Array.from(xml.matchAll(/<int>(\d+)<\/int>/g), match => match[1]).join(",");
          this.record(`write ${method}(${args}) ${Buffer.byteLength(xml)}B queued=${Math.round(performance.now() - queuedAt)}ms`);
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
      return this.sendMoveIntermediatePosition(device, VENTILATION_PRESET);
    }
    return this.writeSerial(() => {
      calibration?.beginMove(false);
      return createMovePositionCommand(device, calibration?.toMotorPercent(targetPos) ?? targetPos);
    });
  }

  public sendStop(device: number): Promise<void> {
    return this.writeSerial(() => {
      this.ventilation.get(device)?.cancel();
      return createStopCommand(device);
    });
  }

  public sendMoveIntermediatePosition(
    device: number,
    pos: 1 | 2
  ): Promise<void> {
    return this.writeSerial(() => {
      this.ventilation.get(device)?.beginMove(pos === VENTILATION_PRESET);
      return createMoveIntermediatePositionCommand(device, pos);
    });
  }

  public requestUpdate(device: number): Promise<void> {
    return this.writeSerial(() => createRequestUpdateCommand(device));
  }
}
