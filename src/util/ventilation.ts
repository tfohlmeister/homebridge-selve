import { CommeoStatusState } from "../data/commeo-state.js";

export const COMMEO_MAX_POSITION = 65535;
export const VENTILATION_PRESET = 1;
const START_TIMEOUT_MS = 10000;
const TRAVEL_TIMEOUT_MS = 90000;
export const STOP_TOLERANCE = Math.floor(COMMEO_MAX_POSITION * 0.002);
const OPEN_TOLERANCE = Math.floor(COMMEO_MAX_POSITION * 0.001);

export interface MotorReading {
  status: CommeoStatusState;
  position: number;
  target?: number;
  flags?: number;
}

export function isIntermediate(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value < COMMEO_MAX_POSITION;
}

export class Ventilation {
  private position?: number;
  private movingUntil = 0;
  private pending?: { until: number; confirmed: boolean; target?: number; stopped?: MotorReading };

  constructor(
    readonly percent: number,
    savedPosition: unknown,
    private readonly save: (position: number) => void,
  ) {
    if (isIntermediate(savedPosition)) {
      this.position = savedPosition;
    }
  }

  beginMove(learn: boolean): void {
    const now = Date.now();
    // The gateway doesn't identify which move produced a position event.
    const overlapping = this.movingUntil > now || (this.pending && this.pending.until > now);
    this.movingUntil = Math.max(this.movingUntil, now + START_TIMEOUT_MS);
    this.pending = learn && !overlapping ? { until: this.movingUntil, confirmed: false } : undefined;
  }

  cancel(): void {
    this.pending = undefined;
  }

  confirm(lastStop: number | undefined, firstPollMs: number): MotorReading | undefined {
    const now = Date.now();
    if (!this.pending || now > this.pending.until) {
      this.cancel();
      return;
    }
    // At the learned stop a recall may produce no events. Allow a reordered
    // start through the first poll, without claiming a later remote move.
    if (this.pending.target === undefined && this.position !== undefined && lastStop !== undefined &&
        Math.abs(lastStop - this.position) <= STOP_TOLERANCE) {
      this.pending.until = Math.min(this.pending.until, now + firstPollMs);
      this.movingUntil = this.pending.until;
    }
    this.pending.confirmed = true;
    return this.finish();
  }

  observe(reading: MotorReading): void {
    const { status, position, target, flags } = reading;
    const moving = status === CommeoStatusState.MOVING_UP || status === CommeoStatusState.MOVING_DOWN;
    const now = Date.now();
    this.movingUntil = moving ? now + TRAVEL_TIMEOUT_MS : 0;
    if (!this.pending) {
      return;
    }
    // Only the automatic-mode bit is unrelated to faults or alarms.
    if (now > this.pending.until || (flags !== 0 && flags !== 32)) {
      this.cancel();
      return;
    }
    if (moving) {
      if (this.pending.stopped || !isIntermediate(target) || (this.pending.target !== undefined && this.pending.target !== target)) {
        this.cancel();
      } else if (this.pending.target === undefined) {
        this.pending.target = target;
        this.pending.until = this.movingUntil;
      }
      return;
    }
    // A stopped report alone could be stale or caused by a remote stop.
    const expected = this.pending.target;
    if (status !== CommeoStatusState.STOPPED || expected === undefined || !isIntermediate(position)) {
      this.cancel();
      return;
    }
    // A receiver can report stopped just before settling. Trust the moving
    // target only when the stop repeats it and is within 0.2% of full travel.
    if (position !== expected && (target !== expected || Math.abs(position - expected) > STOP_TOLERANCE)) {
      this.cancel();
      return;
    }
    this.pending.stopped = reading;
    this.finish();
  }

  private finish(): MotorReading | undefined {
    if (!this.pending?.confirmed || !this.pending.stopped || this.pending.target === undefined) {
      return;
    }
    const { target, stopped } = this.pending;
    this.cancel();
    if (target !== this.position) {
      this.position = target;
      this.save(target);
    }
    return stopped;
  }

  toHome(position: number, status?: CommeoStatusState): number | undefined {
    if (this.position === undefined) {
      return undefined;
    }
    if (position === 0 || position === COMMEO_MAX_POSITION) {
      return position === 0 ? 100 : 0;
    }
    const mapped = position >= this.position
      ? this.percent * (COMMEO_MAX_POSITION - position) / (COMMEO_MAX_POSITION - this.position)
      : 100 - (100 - this.percent) * position / this.position;
    // Some motors report a small nonzero position at their upper limit.
    const nearOpenStop = status === CommeoStatusState.STOPPED && position <= OPEN_TOLERANCE;
    return Math.max(1, Math.min(nearOpenStop ? 100 : 99, Math.round(mapped)));
  }

  toMotorPercent(home: number): number {
    if (this.position === undefined) {
      return home;
    }
    const vent = 100 * (COMMEO_MAX_POSITION - this.position) / COMMEO_MAX_POSITION;
    return home <= this.percent
      ? vent * home / this.percent
      : vent + (100 - vent) * (home - this.percent) / (100 - this.percent);
  }
}
