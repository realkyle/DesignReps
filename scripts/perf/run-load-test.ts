/**
 * Load test for complete-lesson: 50 users at once against a Supabase project.
 *
 *   npm run perf:load               # create accounts, run, delete accounts
 *   npm run perf:load -- 50 10      # users, repeat calls per user (defaults 50 and 10)
 *   npm run perf:load:cleanup       # delete leftover +loadNN accounts only
 *
 * Needs three shell variables (this script never reads .env files and never
 * prints their values):
 *   EXPO_PUBLIC_SUPABASE_URL, EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY,
 *   SUPABASE_SECRET_KEY (service role; creates and deletes the load accounts).
 *
 * Writes only to the designreps.app+loadNN@gmail.com accounts, and deletes
 * them (and, by cascade, their progress and events rows) at the end, even
 * after a failure or Ctrl+C (press it twice to quit without cleaning up).
 * Exits with 1 if any request did not return 200 or cleanup failed.
 */
import { randomBytes } from "node:crypto";

import type { LatencySummary } from "./LatencyStats";
import { LoadTest, type PhaseReport } from "./LoadTest";
import { LoadTestAccounts } from "./LoadTestAccounts";
import { SupabaseTestClient } from "./SupabaseTestClient";

const DEFAULT_USERS = 50;
const DEFAULT_REPEAT_CALLS = 10;
const TIMEOUT_MS = 10_000;

function positiveInt(raw: string | undefined, fallback: number, name: string): number {
  const value = Number(raw ?? fallback);
  if (!Number.isInteger(value) || value < 1) throw new Error(`${name} must be a positive whole number.`);
  return value;
}

async function main(): Promise<void> {
  const url = process.env.EXPO_PUBLIC_SUPABASE_URL;
  const publishableKey = process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
  if (!url) throw new Error("Set EXPO_PUBLIC_SUPABASE_URL in your shell first.");
  if (!publishableKey) throw new Error("Set EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY in your shell first.");

  const cleanupOnly = process.argv[2] === "cleanup";
  const users = cleanupOnly ? 1 : positiveInt(process.argv[2], DEFAULT_USERS, "User count");
  const repeatCallsPerUser = cleanupOnly ? 1 : positiveInt(process.argv[3], DEFAULT_REPEAT_CALLS, "Repeat calls");

  const client = SupabaseTestClient.of(url, publishableKey, (input, init) => fetch(input, init));
  const accounts = LoadTestAccounts.of(
    client,
    { secretKey: process.env.SUPABASE_SECRET_KEY, userCount: users, password: LoadTestAccounts.strongPassword(randomBytes(24).toString("base64url")) },
    (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  );

  if (cleanupOnly) {
    console.log(`Deleted ${await accounts.removeAll()} load accounts.`);
    return;
  }

  const target = new URL(url).host;
  const startedAt = new Date().toISOString();
  console.log(`Setting up ${users + 1} load accounts on ${target} (sign-in is paced for the auth rate limit)...`);

  const loadTest = LoadTest.of(
    client,
    () => performance.now(),
    (ms, onFire) => {
      const handle = setTimeout(onFire, ms);
      return () => clearTimeout(handle);
    },
  );
  stopCleansUp(accounts);
  const outcome = await accounts.withAccounts((session) => {
    console.log("Accounts ready. Running...");
    return loadTest.run(session, { repeatCallsPerUser, timeoutMs: TIMEOUT_MS });
  });
  const r = outcome.result;

  const ms = (n: number): string => `${Math.round(n)} ms`;
  const stats = (name: string, s: LatencySummary | undefined): string =>
    s ? `${name} p50 ${ms(s.p50Ms)} / p95 ${ms(s.p95Ms)} / max ${ms(s.maxMs)}` : `${name} not reported`;
  // The server's own split (Server-Timing): total is inside the function, db is the
  // complete_lesson call (gateway, PostgREST, pool, Postgres), auth is the token check.
  const server = (p: PhaseReport): string =>
    p.server.samples === 0
      ? "server: no Server-Timing header in any response"
      : `server (${p.server.samples} of ${p.requests}): ${[stats("total", p.server.total), stats("db", p.server.db), stats("auth", p.server.auth)].join("   ")}`;
  const failures = (p: PhaseReport): string =>
    p.failed === 0 ? "none" : Object.entries(p.failuresByOutcome).map(([k, n]) => `${k} x${n}`).join(", ");

  console.log(`\ncomplete-lesson load test on ${target}, started ${startedAt} (UTC), lesson ${r.lessonId}`);
  console.log(`  ${r.users} concurrent users, ${repeatCallsPerUser} repeat calls each, timeout ${ms(TIMEOUT_MS)}`);
  const cold = r.coldStart.server;
  const coldSplit = cold ? `; server total ${ms(cold.totalMs!)}, db ${cold.dbMs === undefined ? "n/a" : ms(cold.dbMs)}` : "";
  console.log(`  cold start (1 call before the load): ${ms(r.coldStart.ms)}, outcome ${r.coldStart.outcome}${coldSplit}`);
  for (const p of r.phases) {
    console.log(`  ${p.phase}: ${p.requests} requests in ${ms(p.wallMs)} (${p.requestsPerSecond.toFixed(1)} req/s)`);
    console.log(`    p50 ${ms(p.p50Ms)}   p95 ${ms(p.p95Ms)}   max ${ms(p.maxMs)}   ok ${p.ok}   failed ${p.failed} (${failures(p)})`);
    console.log(`    ${server(p)}`);
  }
  const a = r.all;
  const under = (100 * (a.requests - a.overTarget)) / a.requests;
  console.log(`  all requests (${a.requests}, cold start included): p50 ${ms(a.p50Ms)}   p95 ${ms(a.p95Ms)}   max ${ms(a.maxMs)}`);
  console.log(`    ${a.overTarget} at or over ${ms(a.targetMs)}; ${a.requests - a.overTarget} under (${under.toFixed(1)}%; the target is 95%)`);
  const total = a.requests;
  console.log(`  total: ${total} requests, ${r.failed} failed (${((100 * r.failed) / total).toFixed(2)}% error rate)`);
  if ("removedAfter" in outcome) {
    console.log(`  cleanup: deleted ${outcome.removedAfter} load accounts`);
  } else {
    console.error(`  cleanup FAILED: ${outcome.cleanupError}`);
  }
  if (r.failed > 0 || "cleanupError" in outcome) process.exitCode = 1;
}

/**
 * Ctrl+C (SIGINT) or a kill (SIGTERM) would end the process before
 * withAccounts' cleanup, so ask setup to stop instead: withAccounts then
 * deletes the accounts and rethrows "Stopped.". A second signal quits at once.
 */
function stopCleansUp(accounts: LoadTestAccounts): void {
  let stopping = false;
  const onSignal = (signal: NodeJS.Signals): void => {
    if (stopping) process.exit(130);
    stopping = true;
    process.exitCode = 130;
    console.error(`\n${signal}: stopping, then deleting the load accounts (press again to quit without cleanup)...`);
    accounts.stop();
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  if (process.exitCode !== 130) process.exitCode = 1;
});
