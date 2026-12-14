import { LatencyStats, type LatencySummary } from "./LatencyStats";
import type { LoadSession } from "./LoadTestAccounts";
import { ServerTiming, type ServerSplit } from "./ServerTiming";
import { type CompletionBody, SupabaseTestClient } from "./SupabaseTestClient";

/** How much load to send. */
export interface LoadPlan {
  /** Repeat completions each virtual user sends, one after another, in the sustained phase. */
  repeatCallsPerUser: number;
  /** A request still open after this long is aborted and counted as `timeout`. */
  timeoutMs: number;
}

/**
 * Runs `onFire` after `ms` and returns a function that cancels it. Injected
 * (with the clock) so tests control time; the entry script passes setTimeout.
 */
export type Timer = (ms: number, onFire: () => void) => () => void;

/**
 * What one request ended as: its HTTP status as text ("200", "500"),
 * `timeout` (aborted after `timeoutMs`) or `network` (fetch threw).
 */
export type Outcome = string;

/** One timed request. */
export interface Call {
  outcome: Outcome;
  ms: number;
  /** The server's own split, when the response had a usable `Server-Timing` header. */
  server?: ServerSplit;
}

/**
 * The server-side split for a phase, from the calls whose response had a
 * `Server-Timing` header (`samples` of them). Each summary is absent when no
 * call reported that step, e.g. `db` when every call failed before the database.
 */
export interface ServerPhaseTiming {
  samples: number;
  total?: LatencySummary;
  auth?: LatencySummary;
  db?: LatencySummary;
}

/** Results for one phase. Latencies include failed requests, so a slow failure still shows. */
export interface PhaseReport {
  phase: string;
  requests: number;
  ok: number;
  failed: number;
  /** Every outcome other than "200", with its count, e.g. { "500": 2, timeout: 1 }. */
  failuresByOutcome: Record<Outcome, number>;
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
  /** From the phase's first request start to its last response. */
  wallMs: number;
  requestsPerSecond: number;
  /** The server's split of the same calls; compare `server.db` with Postgres's own times. */
  server: ServerPhaseTiming;
}

/**
 * Every request in the run together (cold start, burst, sustained): what the
 * contract's target counts ("95% of requests under 1 s"). Per-phase
 * percentiles only bound how many requests crossed the target; this counts them.
 */
export interface OverallReport extends LatencySummary {
  requests: number;
  /** The latency target this report counts against, in ms. */
  targetMs: number;
  /** Requests not under the target (`ms >= targetMs`), failed ones included. */
  overTarget: number;
}

/** The whole run. `failed` counts every request, the cold-start call included. */
export interface LoadReport {
  lessonId: string;
  users: number;
  coldStart: Call;
  phases: PhaseReport[];
  all: OverallReport;
  failed: number;
}

/**
 * Load test for the `complete-lesson` Edge Function: many users at once.
 *
 * Every virtual user is a different account with at most one request in
 * flight. That matters: `complete_lesson()` locks the caller's `users` row,
 * so two requests from one account would queue on that lock and measure
 * lock waiting, not server load.
 *
 * Phases, in order:
 * 1. cold start: one call by the probe account, timed on its own;
 * 2. burst: every user's first completion, all started at the same instant
 *    (the heavier path: XP award, progress insert, unlock);
 * 3. sustained: a closed loop where each user sends its next repeat
 *    completion as soon as the last one returns (the same path as the
 *    single-user baseline in `CompleteLessonBenchmark`).
 *
 * `now` and `timer` are injected so tests can fake time.
 */
export class LoadTest {
  /** The contract's latency target (api/complete-lesson.md, Performance target). */
  static readonly TARGET_MS = 1000;

  private constructor(
    private readonly client: SupabaseTestClient,
    private readonly now: () => number,
    private readonly timer: Timer,
  ) {}

  static of(client: SupabaseTestClient, now: () => number, timer: Timer): LoadTest {
    return new LoadTest(client, now, timer);
  }

  async run(session: LoadSession, plan: LoadPlan): Promise<LoadReport> {
    if (session.userTokens.length < 1) throw new Error("Need at least 1 virtual user.");
    if (!Number.isInteger(plan.repeatCallsPerUser) || plan.repeatCallsPerUser < 1) {
      throw new Error("Repeat calls per user must be a positive whole number.");
    }
    if (!(plan.timeoutMs > 0)) throw new Error("Timeout must be positive.");

    const lesson = await this.client.firstLesson(session.probeToken);
    const body = SupabaseTestClient.completionBody(lesson);

    const coldStart = await this.timedCompletion(session.probeToken, body, plan.timeoutMs);

    const burst = await this.phase("burst (first completions)", () =>
      Promise.all(session.userTokens.map((token) => this.timedCompletion(token, body, plan.timeoutMs))),
    );

    const sustained = await this.phase("sustained (repeat completions)", async () => {
      const perUser = await Promise.all(
        session.userTokens.map(async (token) => {
          const calls: Call[] = [];
          for (let i = 0; i < plan.repeatCallsPerUser; i++) {
            calls.push(await this.timedCompletion(token, body, plan.timeoutMs));
          }
          return calls;
        }),
      );
      return perUser.flat();
    });

    const phases = [burst.report, sustained.report];
    return {
      lessonId: lesson.id,
      users: session.userTokens.length,
      coldStart,
      phases,
      all: LoadTest.overall([coldStart, ...burst.calls, ...sustained.calls], LoadTest.TARGET_MS),
      failed: (coldStart.outcome === "200" ? 0 : 1) + phases.reduce((sum, p) => sum + p.failed, 0),
    };
  }

  /** Percentiles and the count not under `targetMs` across every call. Exposed for tests. */
  static overall(calls: readonly Call[], targetMs: number): OverallReport {
    const ms = calls.map((c) => c.ms);
    return {
      requests: calls.length,
      ...LatencyStats.summarize(ms),
      targetMs,
      overTarget: ms.filter((v) => v >= targetMs).length,
    };
  }

  /** Groups calls into a phase report. Exposed for tests of the counting rules. */
  static summarize(phase: string, calls: readonly Call[], wallMs: number): PhaseReport {
    const failuresByOutcome: Record<Outcome, number> = {};
    for (const call of calls) {
      if (call.outcome !== "200") failuresByOutcome[call.outcome] = (failuresByOutcome[call.outcome] ?? 0) + 1;
    }
    const failed = Object.values(failuresByOutcome).reduce((sum, n) => sum + n, 0);
    return {
      phase,
      requests: calls.length,
      ok: calls.length - failed,
      failed,
      failuresByOutcome,
      ...LatencyStats.summarize(calls.map((c) => c.ms)),
      wallMs,
      requestsPerSecond: wallMs > 0 ? (calls.length * 1000) / wallMs : 0,
      server: LoadTest.serverTiming(calls),
    };
  }

  /** Percentiles of each server step over the calls that reported it. Failed calls count too, like the latencies. */
  static serverTiming(calls: readonly Call[]): ServerPhaseTiming {
    const splits = calls.flatMap((c) => (c.server ? [c.server] : []));
    const summary = (pick: (s: ServerSplit) => number | undefined): LatencySummary | undefined => {
      const samples = splits.map(pick).filter((v): v is number => v !== undefined);
      return samples.length > 0 ? LatencyStats.summarize(samples) : undefined;
    };
    const timing: ServerPhaseTiming = { samples: splits.length };
    const total = summary((s) => s.totalMs);
    const auth = summary((s) => s.authMs);
    const db = summary((s) => s.dbMs);
    if (total) timing.total = total;
    if (auth) timing.auth = auth;
    if (db) timing.db = db;
    return timing;
  }

  private async phase(name: string, send: () => Promise<Call[]>): Promise<{ report: PhaseReport; calls: Call[] }> {
    const started = this.now();
    const calls = await send();
    return { report: LoadTest.summarize(name, calls, this.now() - started), calls };
  }

  /** One request, never throwing: every way it can end becomes an outcome. */
  private async timedCompletion(token: string, body: CompletionBody, timeoutMs: number): Promise<Call> {
    const controller = new AbortController();
    let cancelTimer = (): void => {};
    const timedOut = new Promise<"timeout">((resolve) => {
      cancelTimer = this.timer(timeoutMs, () => {
        controller.abort();
        resolve("timeout");
      });
    });
    const started = this.now();
    try {
      const response = await Promise.race([
        this.client.request("POST", "/functions/v1/complete-lesson", { bearer: token, body, signal: controller.signal }),
        timedOut,
      ]);
      const ms = this.now() - started;
      if (response === "timeout") return { outcome: "timeout", ms };
      const server = ServerTiming.parse(response.serverTiming);
      return { outcome: String(response.status), ms, ...(server ? { server } : {}) };
    } catch {
      return { outcome: controller.signal.aborted ? "timeout" : "network", ms: this.now() - started };
    } finally {
      cancelTimer();
    }
  }
}
