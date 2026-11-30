import { LatencyStats } from "./LatencyStats";
import { type CompletionBody, type Fetch, SupabaseTestClient } from "./SupabaseTestClient";

/** Settings for a benchmark run. Read from the shell's environment by the entry script. */
export interface BenchmarkConfig {
  /** Project URL, e.g. https://<ref>.supabase.co */
  url: string;
  /** The publishable key (public; the same one the app ships). */
  publishableKey: string;
  /** The dedicated +monitor test account, never a real user's. */
  testEmail: string;
  testPassword: string;
}

/** How many calls to make. Warm-up calls are timed but left out of the percentiles. */
export interface BenchmarkPlan {
  warmupRuns: number;
  measuredRuns: number;
}

/** Latency summary of one run, in milliseconds. */
export interface BenchmarkReport {
  lessonId: string;
  /** The very first call, which may include an Edge Function cold start. */
  firstCallMs: number;
  measuredRuns: number;
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
  /** Measured calls that did not return 200. Any failure makes the run invalid. */
  failures: number;
}

/**
 * Times the live `complete-lesson` Edge Function end to end (network, auth,
 * Edge Function and the `complete_lesson()` transaction), as the app sees it.
 *
 * Calls are sequential: this measures the latency of one user's request, not
 * behavior under load (that is the separate load-test item). The test account
 * re-completes the first lesson, so after its first completion every call
 * awards 0 XP; it still runs the full transaction (locks, grading, upsert,
 * event insert). Answers use each question's first choice: the score doesn't
 * change the work done, so the script never needs the answer key.
 *
 * `fetch` and the clock are injected for tests.
 */
export class CompleteLessonBenchmark {
  private constructor(
    private readonly config: BenchmarkConfig,
    private readonly client: SupabaseTestClient,
    private readonly now: () => number,
  ) {}

  /** Validates the config. Throws with the missing variable's name, never its value. */
  static of(config: Partial<BenchmarkConfig>, fetch: Fetch, now: () => number): CompleteLessonBenchmark {
    const required: [keyof BenchmarkConfig, string][] = [
      ["url", "EXPO_PUBLIC_SUPABASE_URL"],
      ["publishableKey", "EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY"],
      ["testEmail", "MONITOR_TEST_EMAIL"],
      ["testPassword", "MONITOR_TEST_PASSWORD"],
    ];
    for (const [key, envName] of required) {
      if (!config[key]) throw new Error(`Set ${envName} in your shell first.`);
    }
    // The run writes progress and events rows, so it must never use a real account.
    if (!/\+monitor@/.test(config.testEmail!)) {
      throw new Error("MONITOR_TEST_EMAIL must be the dedicated +monitor test account.");
    }
    const client = SupabaseTestClient.of(config.url!, config.publishableKey!, fetch);
    return new CompleteLessonBenchmark(config as BenchmarkConfig, client, now);
  }

  /** Nearest-rank percentile (see `LatencyStats.percentile`). */
  static percentile(samples: readonly number[], p: number): number {
    return LatencyStats.percentile(samples, p);
  }

  /** Signs in, finds the first lesson, then makes the planned calls one after another. */
  async run(plan: BenchmarkPlan): Promise<BenchmarkReport> {
    if (plan.warmupRuns < 1 || plan.measuredRuns < 1) throw new Error("Need at least 1 warm-up and 1 measured run.");
    const token = await this.client.signIn(this.config.testEmail, this.config.testPassword);
    const lesson = await this.client.firstLesson(token);
    const body = SupabaseTestClient.completionBody(lesson);

    const warmups: number[] = [];
    for (let i = 0; i < plan.warmupRuns; i++) {
      const call = await this.timedCompletion(token, body);
      if (call.status !== 200) throw new Error(`Warm-up call failed (HTTP ${call.status}).`);
      warmups.push(call.ms);
    }

    const samples: number[] = [];
    let failures = 0;
    for (let i = 0; i < plan.measuredRuns; i++) {
      const call = await this.timedCompletion(token, body);
      if (call.status !== 200) failures++;
      samples.push(call.ms);
    }

    return {
      lessonId: lesson.id,
      firstCallMs: warmups[0],
      measuredRuns: samples.length,
      ...LatencyStats.summarize(samples),
      failures,
    };
  }

  private async timedCompletion(token: string, body: CompletionBody): Promise<{ status: number; ms: number }> {
    const started = this.now();
    const response = await this.client.request("POST", "/functions/v1/complete-lesson", { bearer: token, body });
    return { status: response.status, ms: this.now() - started };
  }
}
