import { CommeoStatusState } from "../data/commeo-state.js";

export const COMMEO_MAX_POSITION = 65535;
export const VENTILATION_PRESET = 1;
const START_TIMEOUT_MS = 10000;
const TRAVEL_TIMEOUT_MS = 90000;
const STOP_TOLERANCE = Math.floor(COMMEO_MAX_POSITION * 0.002);

export interface MotorReading {
  status: CommeoStatusState;
  position: number;
  target?: number;
  flags?: number;
}

function isIntermediate(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value < COMMEO_MAX_POSITION;
}

export class Ventilation {
  private position?: number;
  private pending?: { until: number; target?: number };

  constructor(
    readonly percent: number,
    savedPosition: unknown,
    private readonly save: (position: number) => void,
  ) {
    if (isIntermediate(savedPosition)) {
      this.position = savedPosition;
    }
  }

  begin(): void {
    this.pending = { until: Date.now() + START_TIMEOUT_MS };
  }

  cancel(): void {
    this.pending = undefined;
  }

  observe({ status, position, target, flags }: MotorReading): void {
    if (!this.pending) {
      return;
    }
    // Only the automatic-mode bit is unrelated to faults or alarms.
    if (Date.now() > this.pending.until || (flags !== 0 && flags !== 32)) {
      this.cancel();
      return;
    }
    if (status === CommeoStatusState.MOVING_UP || status === CommeoStatusState.MOVING_DOWN) {
      if (!isIntermediate(target) || (this.pending.target !== undefined && this.pending.target !== target)) {
        this.cancel();
      } else if (this.pending.target === undefined) {
        this.pending = { target, until: Date.now() + TRAVEL_TIMEOUT_MS };
      }
      return;
    }
    // A stopped report alone could be stale or caused by a remote stop.
    const expected = this.pending.target;
    this.cancel();
    if (status !== CommeoStatusState.STOPPED || expected === undefined || !isIntermediate(position)) {
      return;
    }
    // A receiver can report stopped just before settling. Trust the moving
    // target only when the stop repeats it and is within 0.2% of full travel.
    if (position !== expected && (target !== expected || Math.abs(position - expected) > STOP_TOLERANCE)) {
      return;
    }
    if (expected !== this.position) {
      this.position = expected;
      this.save(expected);
    }
  }

  toHome(position: number): number | undefined {
    if (this.position === undefined) {
      return undefined;
    }
    return Math.round(position >= this.position
      ? this.percent * (COMMEO_MAX_POSITION - position) / (COMMEO_MAX_POSITION - this.position)
      : 100 - (100 - this.percent) * position / this.position);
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
