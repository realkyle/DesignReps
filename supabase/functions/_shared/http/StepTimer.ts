/** The outside calls a request can make that are worth timing on their own. */
export type TimedStep = "auth" | "db";

/** Header order: auth runs before db in every handler. */
const STEP_ORDER: readonly TimedStep[] = ["auth", "db"];

/**
 * Times one request and its outside calls, so a slow request shows where the
 * time went (api/complete-lesson.md, "Logging and timing").
 *
 * One instance per request. The clock is injected so tests can fake time;
 * the entry point passes `performance.now`.
 */
export class StepTimer {
  private readonly durations = new Map<TimedStep, number>();

  private constructor(
    private readonly now: () => number,
    private readonly startedAt: number,
  ) {}

  /** Starts the request's clock now. */
  static start(now: () => number): StepTimer {
    return new StepTimer(now, now());
  }

  /**
   * Runs `work` and adds its duration to `step`. The time is recorded even
   * when `work` throws (a slow failure is still slow), and the error is rethrown.
   */
  async time<T>(step: TimedStep, work: () => Promise<T>): Promise<T> {
    const started = this.now();
    try {
      return await work();
    } finally {
      this.durations.set(step, (this.durations.get(step) ?? 0) + (this.now() - started));
    }
  }

  /** Milliseconds spent in `step`, or undefined if it never ran. */
  ms(step: TimedStep): number | undefined {
    return this.durations.get(step);
  }

  /** Milliseconds since `start`. */
  totalMs(): number {
    return this.now() - this.startedAt;
  }

  /**
   * The `Server-Timing` header value, e.g. `auth;dur=3, db;dur=1700, total;dur=1750`.
   * Steps that never ran are left out; durations are whole milliseconds.
   * Pass the total already logged so the header and the log line agree.
   */
  serverTiming(totalMs: number = this.totalMs()): string {
    const parts = STEP_ORDER.filter((step) => this.durations.has(step)).map(
      (step) => `${step};dur=${Math.round(this.durations.get(step)!)}`,
    );
    parts.push(`total;dur=${Math.round(totalMs)}`);
    return parts.join(", ");
  }
}
