import { LoadTestAccounts } from "../LoadTestAccounts";
import { SupabaseTestClient } from "../SupabaseTestClient";

type Init = { method: string; headers: Record<string, string>; body?: string };

const SECRET = "sb_secret_test";
const CONFIG = { secretKey: SECRET, userCount: 3, password: "a-long-random-password" };
const PACING = { retryDelayMs: 15_000, maxAttempts: 3 };

/**
 * A fake Auth server holding a list of users. Admin calls must carry the
 * secret key; sign-in returns `token-<email>`.
 */
function fakeAuth(
  options: {
    existing?: { id: string; email: string }[];
    signInStatuses?: (email: string, attempt: number) => number;
    createStatus?: (email: string) => number;
    deleteStatus?: (email: string) => number;
    listStatus?: number;
  } = {},
) {
  const users = [...(options.existing ?? [])];
  const attempts = new Map<string, number>();
  const log: string[] = [];
  let nextId = 1;
  const reply = (status: number, json: unknown) => ({ status, text: async (): Promise<string> => JSON.stringify(json) });
  const isAdmin = (init: Init) => init.headers.apikey === SECRET && init.headers.Authorization === `Bearer ${SECRET}`;

  const fetch = jest.fn(async (url: string, init: Init) => {
    const path = url.replace("http://127.0.0.1:54321", "");
    if (path.startsWith("/auth/v1/admin/users")) {
      if (!isAdmin(init)) return reply(401, {});
      if (init.method === "GET") {
        log.push("list");
        if (options.listStatus) return reply(options.listStatus, {});
        // One page holds everyone; later pages are empty, as with GoTrue.
        const page = Number(new URL(url).searchParams.get("page"));
        return reply(200, { users: page === 1 ? users.map((u) => ({ ...u })) : [] });
      }
      if (init.method === "POST") {
        const body = JSON.parse(init.body!);
        log.push(`create ${body.email}`);
        const status = options.createStatus?.(body.email) ?? 200;
        if (status !== 200) return reply(status, { code: status, error_code: "weak_password", msg: `rejected ${body.email}` });
        if (body.email_confirm !== true) return reply(400, {});
        users.push({ id: `id-${nextId++}`, email: body.email });
        return reply(200, { id: users[users.length - 1].id });
      }
      if (init.method === "DELETE") {
        const id = path.split("/").pop()!;
        const email = users.find((u) => u.id === id)?.email ?? "";
        log.push(`delete ${email}`);
        const status = options.deleteStatus?.(email) ?? 200;
        if (status !== 200) return reply(status, {});
        users.splice(
          users.findIndex((u) => u.id === id),
          1,
        );
        return reply(200, {});
      }
    }
    if (path === "/auth/v1/token?grant_type=password") {
      const { email, password } = JSON.parse(init.body!);
      const attempt = (attempts.get(email) ?? 0) + 1;
      attempts.set(email, attempt);
      log.push(`sign-in ${email}`);
      const status = options.signInStatuses?.(email, attempt) ?? 200;
      if (status !== 200 || password !== CONFIG.password) return reply(status === 200 ? 400 : status, {});
      return reply(200, { access_token: `token-${email}` });
    }
    return reply(404, {});
  });

  const client = SupabaseTestClient.of("http://127.0.0.1:54321", "sb_publishable_test", fetch);
  const sleep = jest.fn(async (_ms: number): Promise<void> => {});
  return { client, sleep, users, log, fetch };
}

const REAL_USER = { id: "real-1", email: "designreps.app+t01@gmail.com" };
const OWNER = { id: "real-2", email: "designreps.app@gmail.com" };

describe("LoadTestAccounts.of", () => {
  it("names SUPABASE_SECRET_KEY when it is missing, without printing values", () => {
    const { client, sleep } = fakeAuth();
    expect(() => LoadTestAccounts.of(client, { ...CONFIG, secretKey: undefined }, sleep)).toThrow(
      "Set SUPABASE_SECRET_KEY in your shell first.",
    );
  });

  it.each([0, 100, 2.5])("rejects a user count of %p", (userCount) => {
    const { client, sleep } = fakeAuth();
    expect(() => LoadTestAccounts.of(client, { ...CONFIG, userCount }, sleep)).toThrow("1 to 99");
  });

  it("rejects a short password", () => {
    const { client, sleep } = fakeAuth();
    expect(() => LoadTestAccounts.of(client, { ...CONFIG, password: "short" }, sleep)).toThrow("12 characters");
  });
});

describe("LoadTestAccounts email guard", () => {
  it("builds two-digit +load addresses, and only those pass the guard", () => {
    expect(LoadTestAccounts.emailFor(0)).toBe("designreps.app+load00@gmail.com");
    expect(LoadTestAccounts.emailFor(50)).toBe("designreps.app+load50@gmail.com");
    expect(() => LoadTestAccounts.assertLoadEmail("designreps.app+load07@gmail.com")).not.toThrow();
    for (const email of [OWNER.email, REAL_USER.email, "designreps.app+monitor@gmail.com", "x+load01@gmail.com", "designreps.app+load1@gmail.com"]) {
      expect(() => LoadTestAccounts.assertLoadEmail(email)).toThrow("not a +loadNN");
    }
  });
});

describe("LoadTestAccounts helpers", () => {
  it("makes a password with lower, upper, digit and symbol even from a random part with none", () => {
    const password = LoadTestAccounts.strongPassword("------------");
    for (const pattern of [/[a-z]/, /[A-Z]/, /\d/, /[!@#$%^&*]/]) expect(password).toMatch(pattern);
  });

  it("reads only Auth's short error code, never the message", () => {
    expect(LoadTestAccounts.authErrorCode('{"code":422,"error_code":"weak_password","msg":"Password should contain..."}')).toBe(", weak_password");
    expect(LoadTestAccounts.authErrorCode('{"msg":"someone@example.com already registered"}')).toBe("");
    expect(LoadTestAccounts.authErrorCode('{"error_code":"has spaces @ example.com"}')).toBe("");
    expect(LoadTestAccounts.authErrorCode("not json")).toBe("");
  });
});

describe("LoadTestAccounts.withAccounts", () => {
  it("clears leftovers, creates confirmed accounts, passes the tokens, then deletes them", async () => {
    const leftover = { id: "old-1", email: "designreps.app+load02@gmail.com" };
    const { client, sleep, users, log } = fakeAuth({ existing: [OWNER, REAL_USER, leftover] });
    const accounts = LoadTestAccounts.of(client, CONFIG, sleep, PACING);

    const seen = jest.fn(async () => "ran");
    const outcome = await accounts.withAccounts(seen);

    expect(seen).toHaveBeenCalledWith({
      probeToken: "token-designreps.app+load00@gmail.com",
      userTokens: [1, 2, 3].map((i) => `token-designreps.app+load0${i}@gmail.com`),
    });
    expect(outcome).toEqual({ result: "ran", removedAfter: 4 });
    // Real accounts are never deleted; only +load ones are.
    expect(users).toEqual([OWNER, REAL_USER]);
    expect(log.filter((l) => l.startsWith("delete"))).toEqual([
      "delete designreps.app+load02@gmail.com",
      "delete designreps.app+load00@gmail.com",
      "delete designreps.app+load01@gmail.com",
      "delete designreps.app+load02@gmail.com",
      "delete designreps.app+load03@gmail.com",
    ]);
    expect(log.filter((l) => l.startsWith("create"))).toHaveLength(4);
  });

  it("deletes the accounts even when the run throws, and rethrows the error", async () => {
    const { client, sleep, users } = fakeAuth({ existing: [REAL_USER] });
    const accounts = LoadTestAccounts.of(client, CONFIG, sleep, PACING);

    await expect(accounts.withAccounts(async () => Promise.reject(new Error("run broke")))).rejects.toThrow("run broke");
    expect(users).toEqual([REAL_USER]);
  });

  it("cleans up the accounts it made when a create fails partway", async () => {
    const { client, sleep, users } = fakeAuth({
      createStatus: (email) => (email === "designreps.app+load02@gmail.com" ? 422 : 200),
    });
    const accounts = LoadTestAccounts.of(client, CONFIG, sleep, PACING);

    await expect(accounts.withAccounts(async () => "never")).rejects.toThrow("Could not create load account 2 (HTTP 422, weak_password).");
    expect(users).toEqual([]);
  });

  it("waits and retries a rate-limited sign-in, outside the timed run", async () => {
    const { client, sleep } = fakeAuth({
      signInStatuses: (email, attempt) => (email.includes("load02") && attempt < 3 ? 429 : 200),
    });
    const accounts = LoadTestAccounts.of(client, CONFIG, sleep, PACING);

    const outcome = await accounts.withAccounts(async (s) => s.userTokens.length);

    expect(outcome.result).toBe(3);
    expect(sleep.mock.calls).toEqual([[15_000], [15_000]]);
  });

  it("gives up after the last attempt and still cleans up", async () => {
    const { client, sleep, users } = fakeAuth({ signInStatuses: (email) => (email.includes("load01") ? 429 : 200) });
    const accounts = LoadTestAccounts.of(client, CONFIG, sleep, PACING);

    await expect(accounts.withAccounts(async () => "never")).rejects.toThrow("still rate-limited after 3 attempts");
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(users).toEqual([]);
  });

  it("stops at once on a sign-in error that isn't a rate limit", async () => {
    const { client, sleep } = fakeAuth({ signInStatuses: () => 500 });
    const accounts = LoadTestAccounts.of(client, CONFIG, sleep, PACING);
    await expect(accounts.withAccounts(async () => "never")).rejects.toThrow("Load account 0 sign-in failed (HTTP 500).");
    expect(sleep).not.toHaveBeenCalled();
  });

  it("keeps a good run's result when only the final cleanup fails", async () => {
    const { client, sleep, fetch } = fakeAuth();
    const accounts = LoadTestAccounts.of(client, CONFIG, sleep, PACING);
    const run = jest.fn(async () => {
      // Break the admin API after the run, so only the final cleanup fails.
      fetch.mockImplementation(async () => ({ status: 503, text: async () => "{}" }));
      return "report";
    });

    expect(await accounts.withAccounts(run)).toEqual({
      result: "report",
      cleanupError: "Could not list accounts (HTTP 503). Check SUPABASE_SECRET_KEY. Run npm run perf:load:cleanup.",
    });
  });

  it("stops setup at the next step on stop(), then deletes everything it made", async () => {
    const { client, sleep, users, log } = fakeAuth({ existing: [REAL_USER] });
    const accounts = LoadTestAccounts.of(client, CONFIG, sleep, PACING);
    // Ask to stop while account 1 is being created (as Ctrl+C would).
    jest.spyOn(log, "push").mockImplementation(function (this: string[], ...items: string[]) {
      if (items[0] === "create designreps.app+load01@gmail.com") accounts.stop();
      return Array.prototype.push.apply(this, items);
    });
    const run = jest.fn(async () => "never");

    await expect(accounts.withAccounts(run)).rejects.toThrow("Stopped.");
    expect(run).not.toHaveBeenCalled();
    expect(users).toEqual([REAL_USER]);
    // No create after the cleanup's list.
    expect(log.slice(log.lastIndexOf("list")).some((l) => l.startsWith("create"))).toBe(false);
  });

  it("says so when the cleanup after a failure also fails", async () => {
    const { client, sleep, fetch } = fakeAuth();
    const accounts = LoadTestAccounts.of(client, CONFIG, sleep, PACING);
    const run = jest.fn(async () => {
      // Break the admin API while the run is going.
      fetch.mockImplementation(async () => ({ status: 503, text: async () => "{}" }));
      throw new Error("run broke");
    });

    await expect(accounts.withAccounts(run)).rejects.toThrow("run broke Cleanup also failed: run npm run perf:load:cleanup.");
  });
});

describe("LoadTestAccounts.removeAll", () => {
  it("names the key when the admin API refuses the list", async () => {
    const { client, sleep } = fakeAuth({ listStatus: 401 });
    const accounts = LoadTestAccounts.of(client, CONFIG, sleep, PACING);
    await expect(accounts.removeAll()).rejects.toThrow("Could not list accounts (HTTP 401). Check SUPABASE_SECRET_KEY.");
  });

  it("tries every delete when one fails, then throws with the count left", async () => {
    const existing = [1, 2, 3].map((i) => ({ id: `id-${i}`, email: LoadTestAccounts.emailFor(i) }));
    const { client, sleep, users } = fakeAuth({
      existing: [REAL_USER, ...existing],
      deleteStatus: (email) => (email.includes("load02") ? 500 : 200),
    });
    const accounts = LoadTestAccounts.of(client, CONFIG, sleep, PACING);

    await expect(accounts.removeAll()).rejects.toThrow("Could not delete 1 of 3 load accounts (HTTP 500).");
    expect(users).toEqual([REAL_USER, existing[1]]);
  });

  it("keeps paging past a short page until an empty one, in case the server caps per_page", async () => {
    const capped = Array.from({ length: 50 }, (_, i) => ({ id: `p1-${i}`, email: `someone${i}@example.com` }));
    const { client, sleep, fetch } = fakeAuth();
    const reply = (json: unknown) => ({ status: 200, text: async () => JSON.stringify(json) });
    fetch.mockImplementation(async (url: string) => {
      if (url.includes("page=1&")) return reply({ users: capped });
      if (url.includes("page=2&")) return reply({ users: [{ id: "load-9", email: "designreps.app+load09@gmail.com" }] });
      return reply({ users: [] });
    });
    const accounts = LoadTestAccounts.of(client, CONFIG, sleep, PACING);

    expect(await accounts.removeAll()).toBe(1);
    expect(fetch.mock.calls.some(([url, init]) => init.method === "DELETE" && url.endsWith("/admin/users/load-9"))).toBe(true);
  });

  it("reads every page of users", async () => {
    const many = Array.from({ length: 1000 }, (_, i) => ({ id: `p1-${i}`, email: `someone${i}@example.com` }));
    const { client, sleep, fetch } = fakeAuth();
    const reply = (json: unknown) => ({ status: 200, text: async () => JSON.stringify(json) });
    fetch.mockImplementation(async (url: string) => {
      if (url.includes("page=1&")) return reply({ users: many });
      if (url.includes("page=2&")) return reply({ users: [{ id: "load-9", email: "designreps.app+load09@gmail.com" }] });
      return reply({ users: [] });
    });
    const accounts = LoadTestAccounts.of(client, CONFIG, sleep, PACING);

    expect(await accounts.removeAll()).toBe(1);
    expect(fetch.mock.calls.some(([url, init]) => init.method === "DELETE" && url.endsWith("/admin/users/load-9"))).toBe(true);
  });
});
