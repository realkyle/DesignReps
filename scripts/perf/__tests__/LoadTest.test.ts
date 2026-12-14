import { type Call, LoadTest } from "../LoadTest";
import type { LoadSession } from "../LoadTestAccounts";
import { SupabaseTestClient } from "../SupabaseTestClient";

const LESSON = {
  id: "11111111-1111-1111-1111-111111111111",
  content: { steps: [{ type: "question", id: "q1", choices: [{ id: "a" }] }] },
};

type Init = { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal };

/**
 * Virtual time: timers fire in order of their due time, and the clock jumps
 * straight to each one. Requests really overlap (many are pending at once),
 * but a test with 550 calls of "100 ms" still finishes in milliseconds.
 */
class VirtualTime {
  now = 0;
  private queue: { at: number; seq: number; fire: () => void }[] = [];
  private seq = 0;

  schedule = (ms: number, fire: () => void): (() => void) => {
    const entry = { at: this.now + ms, seq: this.seq++, fire };
    this.queue.push(entry);
    return () => {
      this.queue = this.queue.filter((e) => e !== entry);
    };
  };

  /** Fires timers until `promise` settles. */
  async drive<T>(promise: Promise<T>): Promise<T> {
    let settled = false;
    promise.then(
      () => (settled = true),
      () => (settled = true),
    );
    for (;;) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      if (settled) return promise;
      if (this.queue.length === 0) throw new Error("Nothing scheduled, but the run has not finished.");
      this.queue.sort((a, b) => a.at - b.at || a.seq - b.seq);
      const next = this.queue.shift()!;
      this.now = next.at;
      next.fire();
    }
  }
}

/** How a fake complete-lesson call should behave. `call` counts from 0 per token. */
type Behavior = (token: string, call: number) => { ms: number; status?: number; throws?: boolean; serverTiming?: string };

/** A fake Supabase whose complete-lesson calls take virtual time and track concurrency. */
function fakeSupabase(behavior: Behavior, options: { lessonStatus?: number } = {}) {
  const time = new VirtualTime();
  const callsByToken = new Map<string, number>();
  const inFlightByToken = new Map<string, number>();
  let inFlight = 0;
  const stats = { maxInFlight: 0, maxInFlightPerToken: 0, aborted: 0, completeCalls: 0, tokenOrder: [] as string[] };
  const reply = (status: number, json: unknown, serverTiming: string | null = null) => ({
    status,
    text: async (): Promise<string> => JSON.stringify(json),
    headers: { get: (name: string): string | null => (name === "Server-Timing" ? serverTiming : null) },
  });

  const fetch = jest.fn((url: string, init: Init) => {
    if (url.includes("/rest/v1/lessons?")) {
      const status = options.lessonStatus ?? 200;
      return Promise.resolve(reply(status, status === 200 ? [LESSON] : {}));
    }
    if (!url.endsWith("/functions/v1/complete-lesson")) return Promise.resolve(reply(404, {}));

    const token = init.headers.Authorization.replace("Bearer ", "");
    const call = callsByToken.get(token) ?? 0;
    callsByToken.set(token, call + 1);
    stats.completeCalls++;
    stats.tokenOrder.push(token);
    const plan = behavior(token, call);

    inFlight++;
    inFlightByToken.set(token, (inFlightByToken.get(token) ?? 0) + 1);
    stats.maxInFlight = Math.max(stats.maxInFlight, inFlight);
    stats.maxInFlightPerToken = Math.max(stats.maxInFlightPerToken, inFlightByToken.get(token)!);
    const done = () => {
      inFlight--;
      inFlightByToken.set(token, inFlightByToken.get(token)! - 1);
    };

    return new Promise<ReturnType<typeof reply>>((resolve, reject) => {
      const cancel = time.schedule(plan.ms, () => {
        done();
        if (plan.throws) reject(new TypeError("fetch failed"));
        else resolve(reply(plan.status ?? 200, {}, plan.serverTiming ?? null));
      });
      init.signal?.addEventListener("abort", () => {
        cancel();
        done();
        stats.aborted++;
        reject(new Error("aborted"));
      });
    });
  });

  const client = SupabaseTestClient.of("https://example.supabase.co", "sb_publishable_test", fetch);
  const loadTest = LoadTest.of(client, () => time.now, time.schedule);
  return { loadTest, time, stats, fetch };
}

function session(users: number): LoadSession {
  return { probeToken: "probe", userTokens: Array.from({ length: users }, (_, i) => `user-${i}`) };
}

const userIndex = (token: string): number => Number(token.replace("user-", ""));
const PLAN = { repeatCallsPerUser: 10, timeoutMs: 10_000 };

describe("LoadTest.run", () => {
  it("times the cold start alone, then a burst of first completions, then the sustained loop", async () => {
    // Probe 900 ms; burst: user i takes 100 + i ms; sustained: every call 200 ms.
    const { loadTest, time, stats } = fakeSupabase((token, call) => {
      if (token === "probe") return { ms: 900 };
      return { ms: call === 0 ? 100 + userIndex(token) : 200 };
    });

    const report = await time.drive(loadTest.run(session(50), PLAN));

    expect(report.lessonId).toBe(LESSON.id);
    expect(report.users).toBe(50);
    expect(report.coldStart).toEqual({ outcome: "200", ms: 900 });
    const [burst, sustained] = report.phases;
    // 50 calls of 100..149 ms all in flight together: wall time is the slowest.
    expect(burst).toMatchObject({ requests: 50, ok: 50, failed: 0, p50Ms: 124, p95Ms: 147, maxMs: 149, wallMs: 149 });
    expect(burst.requestsPerSecond).toBeCloseTo(50_000 / 149);
    // 50 users x 10 calls of 200 ms, one at a time per user: 2000 ms of wall time.
    expect(sustained).toMatchObject({ requests: 500, ok: 500, failed: 0, p50Ms: 200, p95Ms: 200, maxMs: 200, wallMs: 2000 });
    expect(sustained.requestsPerSecond).toBe(250);
    expect(report.failed).toBe(0);
    expect(stats.completeCalls).toBe(551);
    // Every call together: 1 x 900 + 50 x 100..149 + 500 x 200. None reaches 1 s.
    expect(report.all).toEqual({ requests: 551, p50Ms: 200, p95Ms: 200, maxMs: 900, targetMs: 1000, overTarget: 0 });
  });

  it("counts every slow call across phases in the all-requests summary, not just one per phase", async () => {
    // Cold start 1200 ms; burst: users 0-3 take 1100 ms, the rest 100; sustained:
    // users 0-1 take 1500 ms on their 3rd call, everything else 300 ms.
    // Per-phase p95s (burst 1100, sustained 300) can't show that 7 calls crossed 1 s.
    const { loadTest, time } = fakeSupabase((token, call) => {
      if (token === "probe") return { ms: 1200 };
      if (call === 0) return { ms: userIndex(token) < 4 ? 1100 : 100 };
      return { ms: call === 3 && userIndex(token) < 2 ? 1500 : 300 };
    });

    const report = await time.drive(loadTest.run(session(10), PLAN));

    expect(report.phases[1].p95Ms).toBe(300);
    expect(report.all).toMatchObject({ requests: 111, maxMs: 1500, targetMs: 1000, overTarget: 7 });
  });

  it("reads each response's Server-Timing header into the phase's server split", async () => {
    // Burst: the server reports db = 1000 + i ms for user i; sustained: every call db 1500.
    const { loadTest, time } = fakeSupabase((token, call) => {
      if (token === "probe") return { ms: 900, serverTiming: "auth;dur=5, db;dur=700, total;dur=720" };
      if (call === 0) {
        const i = userIndex(token);
        return { ms: 1200 + i, serverTiming: `auth;dur=3, db;dur=${1000 + i}, total;dur=${1100 + i}` };
      }
      return { ms: 1800, serverTiming: "auth;dur=2, db;dur=1500, total;dur=1600" };
    });

    const report = await time.drive(loadTest.run(session(50), PLAN));

    expect(report.coldStart).toEqual({ outcome: "200", ms: 900, server: { authMs: 5, dbMs: 700, totalMs: 720 } });
    expect(report.phases[0].server).toEqual({
      samples: 50,
      total: { p50Ms: 1124, p95Ms: 1147, maxMs: 1149 },
      auth: { p50Ms: 3, p95Ms: 3, maxMs: 3 },
      db: { p50Ms: 1024, p95Ms: 1047, maxMs: 1049 },
    });
    expect(report.phases[1].server).toMatchObject({ samples: 500, db: { p50Ms: 1500, p95Ms: 1500, maxMs: 1500 } });
  });

  it("reports zero server samples when the server sends no header, and a malformed header counts as none", async () => {
    const { loadTest, time } = fakeSupabase((token) => ({ ms: 100, ...(token === "user-0" ? { serverTiming: "total;dur=oops" } : {}) }));
    const report = await time.drive(loadTest.run(session(2), { repeatCallsPerUser: 1, timeoutMs: 10_000 }));
    expect(report.coldStart).toEqual({ outcome: "200", ms: 100 });
    expect(report.phases.map((p) => p.server)).toEqual([{ samples: 0 }, { samples: 0 }]);
  });

  it("keeps every user to one request in flight, while all users overlap", async () => {
    const { loadTest, time, stats } = fakeSupabase((token, call) => ({ ms: 50 + ((userIndex(token) * 7 + call * 13) % 40) }));
    await time.drive(loadTest.run(session(50), PLAN));
    expect(stats.maxInFlightPerToken).toBe(1);
    expect(stats.maxInFlight).toBe(50);
  });

  it("counts non-2xx responses by status code", async () => {
    const { loadTest, time } = fakeSupabase((token, call) => {
      if (call === 0 && token === "user-3") return { ms: 100, status: 500 };
      if (call === 0 && token === "user-4") return { ms: 100, status: 500 };
      if (call === 0 && token === "user-9") return { ms: 100, status: 503 };
      if (call === 5 && token === "user-1") return { ms: 100, status: 429 };
      return { ms: 100 };
    });

    const report = await time.drive(loadTest.run(session(50), PLAN));

    expect(report.phases[0]).toMatchObject({ requests: 50, ok: 47, failed: 3, failuresByOutcome: { "500": 2, "503": 1 } });
    expect(report.phases[1]).toMatchObject({ requests: 500, ok: 499, failed: 1, failuresByOutcome: { "429": 1 } });
    expect(report.failed).toBe(4);
  });

  it("aborts a request still open at the timeout and counts it as a timeout", async () => {
    const { loadTest, time, stats } = fakeSupabase((token, call) => ({ ms: token === "user-2" && call === 0 ? 60_000 : 100 }));

    const report = await time.drive(loadTest.run(session(5), { repeatCallsPerUser: 2, timeoutMs: 10_000 }));

    expect(report.phases[0]).toMatchObject({ requests: 5, ok: 4, failed: 1, failuresByOutcome: { timeout: 1 }, maxMs: 10_000 });
    expect(stats.aborted).toBe(1);
    // The timed-out user carries on in the sustained phase.
    expect(report.phases[1]).toMatchObject({ requests: 10, ok: 10, failed: 0 });
  });

  it("counts a fetch that throws as a network failure, and still finishes the run", async () => {
    const { loadTest, time } = fakeSupabase((token, call) => ({ ms: 100, throws: token === "user-0" && call === 1 }));

    const report = await time.drive(loadTest.run(session(3), { repeatCallsPerUser: 2, timeoutMs: 10_000 }));

    expect(report.phases[1]).toMatchObject({ requests: 6, ok: 5, failed: 1, failuresByOutcome: { network: 1 } });
    expect(report.failed).toBe(1);
  });

  it("counts a failed cold-start call in the total", async () => {
    const { loadTest, time } = fakeSupabase((token) => ({ ms: 100, status: token === "probe" ? 502 : 200 }));
    const report = await time.drive(loadTest.run(session(2), { repeatCallsPerUser: 1, timeoutMs: 10_000 }));
    expect(report.coldStart).toEqual({ outcome: "502", ms: 100 });
    expect(report.failed).toBe(1);
  });

  it("stops before sending load when the lesson can't be loaded", async () => {
    const { loadTest, time, stats } = fakeSupabase(() => ({ ms: 100 }), { lessonStatus: 401 });
    await expect(time.drive(loadTest.run(session(2), PLAN))).rejects.toThrow("HTTP 401");
    expect(stats.completeCalls).toBe(0);
  });

  it("sends each user's own token and the first-choice answers", async () => {
    const { loadTest, time, fetch } = fakeSupabase(() => ({ ms: 10 }));
    await time.drive(loadTest.run(session(2), { repeatCallsPerUser: 1, timeoutMs: 10_000 }));

    const completes = fetch.mock.calls.filter(([url]) => url.endsWith("/functions/v1/complete-lesson"));
    expect(completes.map(([, init]) => init.headers.Authorization)).toEqual([
      "Bearer probe",
      "Bearer user-0",
      "Bearer user-1",
      "Bearer user-0",
      "Bearer user-1",
    ]);
    expect(JSON.parse(completes[0][1].body!)).toEqual({
      lessonId: LESSON.id,
      answers: [{ questionId: "q1", choiceId: "a" }],
      timezone: "UTC",
    });
  });

  it.each([
    [{ users: 0, plan: PLAN }, "at least 1 virtual user"],
    [{ users: 1, plan: { ...PLAN, repeatCallsPerUser: 0 } }, "Repeat calls"],
    [{ users: 1, plan: { ...PLAN, timeoutMs: 0 } }, "Timeout"],
  ])("rejects a bad plan %#", async ({ users, plan }, message) => {
    const { loadTest } = fakeSupabase(() => ({ ms: 10 }));
    await expect(loadTest.run(session(users), plan)).rejects.toThrow(message);
  });
});

describe("LoadTest.summarize", () => {
  it("counts partial failures exactly and keeps failed calls in the latencies", () => {
    const calls: Call[] = [
      ...Array.from({ length: 47 }, (_, i) => ({ outcome: "200", ms: 100 + i })),
      { outcome: "500", ms: 5 },
      { outcome: "timeout", ms: 10_000 },
      { outcome: "network", ms: 1 },
    ];
    const report = LoadTest.summarize("burst", calls, 2000);
    expect(report).toEqual({
      phase: "burst",
      requests: 50,
      ok: 47,
      failed: 3,
      failuresByOutcome: { "500": 1, timeout: 1, network: 1 },
      p50Ms: 122,
      p95Ms: 145,
      maxMs: 10_000,
      wallMs: 2000,
      requestsPerSecond: 25,
      server: { samples: 0 },
    });
  });

  it("summarizes the server split only over calls that reported it, failed calls included", () => {
    const calls: Call[] = [
      { outcome: "200", ms: 1800, server: { authMs: 2, dbMs: 1700, totalMs: 1750 } },
      { outcome: "200", ms: 1900, server: { authMs: 4, dbMs: 1600, totalMs: 1650 } },
      { outcome: "500", ms: 900, server: { authMs: 3, dbMs: 800, totalMs: 850 } },
      // A 401: auth ran, the database didn't.
      { outcome: "401", ms: 60, server: { authMs: 1, totalMs: 5 } },
      // No header (e.g. a timeout or a gateway error).
      { outcome: "timeout", ms: 10_000 },
    ];
    expect(LoadTest.summarize("mixed", calls, 10_000).server).toEqual({
      samples: 4,
      total: { p50Ms: 850, p95Ms: 1750, maxMs: 1750 },
      auth: { p50Ms: 2, p95Ms: 4, maxMs: 4 },
      db: { p50Ms: 1600, p95Ms: 1700, maxMs: 1700 },
    });
  });

  it("leaves out a step no call reported", () => {
    const calls: Call[] = [{ outcome: "401", ms: 50, server: { authMs: 1, totalMs: 4 } }];
    expect(LoadTest.summarize("auth only", calls, 50).server).toEqual({
      samples: 1,
      total: { p50Ms: 4, p95Ms: 4, maxMs: 4 },
      auth: { p50Ms: 1, p95Ms: 1, maxMs: 1 },
    });
  });
});

describe("LoadTest.overall", () => {
  it("counts a call of exactly the target as not under it, and one just below as under", () => {
    const calls: Call[] = [
      { outcome: "200", ms: 999 },
      { outcome: "200", ms: 1000 },
      { outcome: "200", ms: 1001 },
    ];
    expect(LoadTest.overall(calls, 1000)).toMatchObject({ requests: 3, overTarget: 2 });
  });

  it("includes failed calls, so a fast failure counts under and a timeout counts over", () => {
    const calls: Call[] = [
      ...Array.from({ length: 18 }, (_, i) => ({ outcome: "200", ms: 100 + i })),
      { outcome: "500", ms: 5 },
      { outcome: "timeout", ms: 10_000 },
    ];
    expect(LoadTest.overall(calls, 1000)).toEqual({
      requests: 20,
      p50Ms: 108,
      p95Ms: 117,
      maxMs: 10_000,
      targetMs: 1000,
      overTarget: 1,
    });
  });
});
