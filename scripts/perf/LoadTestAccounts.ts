import { SupabaseTestClient } from "./SupabaseTestClient";

/** Signed-in tokens for one load run. Kept in memory only, never printed. */
export interface LoadSession {
  /** Account `+load00`: makes the single cold-start call before the load starts. */
  probeToken: string;
  /** Accounts `+load01` to `+loadNN`: one virtual user each. */
  userTokens: string[];
}

/** Settings read from the shell by the entry script. */
export interface LoadAccountsConfig {
  /** The project's secret (service role) key, for the Auth Admin API. Never printed. */
  secretKey: string;
  /** How many virtual users (accounts `+load01`..). One more account, `+load00`, is the probe. */
  userCount: number;
  /** One random password for every load account, made fresh per run. */
  password: string;
}

/** How sign-in backs off when Auth answers 429 (30 sign-ins per 5 minutes per IP by default). */
export interface SignInPacing {
  retryDelayMs: number;
  maxAttempts: number;
}

/**
 * The result of `withAccounts`: what the callback returned, and how cleanup
 * went. A failed cleanup after a good run is reported, not thrown, so the
 * run's results are never lost to it.
 */
export type AccountsOutcome<T> = { result: T } & ({ removedAfter: number } | { cleanupError: string });

const DEFAULT_PACING: SignInPacing = { retryDelayMs: 15_000, maxAttempts: 40 };
/** Asked for, not trusted: the server may cap it, so paging stops only at an empty page. */
const PAGE_SIZE = 1000;

/**
 * Creates, signs in and deletes the throwaway accounts a load run uses,
 * through the Supabase Auth Admin API (`/auth/v1/admin/users`).
 *
 * Every account is `designreps.app+loadNN@gmail.com`. The class refuses to
 * create or delete any other address, so a bug here can never touch a real
 * user. Deleting an auth user cascades to `public.users`, `progress` and
 * `events`, so cleanup also removes every row the run wrote and the metrics
 * queries never see them.
 *
 * `sleep` is injected so tests don't wait for the sign-in back-off.
 */
export class LoadTestAccounts {
  /** The only addresses this class will create or delete. */
  static readonly EMAIL_PATTERN = /^designreps\.app\+load\d{2}@gmail\.com$/;

  private stopRequested = false;

  private constructor(
    private readonly client: SupabaseTestClient,
    private readonly config: LoadAccountsConfig,
    private readonly sleep: (ms: number) => Promise<void>,
    private readonly pacing: SignInPacing,
  ) {}

  /** Validates the config. Errors name the variable or limit, never a value. */
  static of(
    client: SupabaseTestClient,
    config: Partial<LoadAccountsConfig>,
    sleep: (ms: number) => Promise<void>,
    pacing: SignInPacing = DEFAULT_PACING,
  ): LoadTestAccounts {
    if (!config.secretKey) throw new Error("Set SUPABASE_SECRET_KEY in your shell first.");
    const { userCount } = config;
    if (userCount === undefined || !Number.isInteger(userCount) || userCount < 1 || userCount > 99) {
      throw new Error("User count must be a whole number from 1 to 99.");
    }
    if (!config.password || config.password.length < 12) throw new Error("The load-account password must be at least 12 characters.");
    return new LoadTestAccounts(client, config as LoadAccountsConfig, sleep, pacing);
  }

  /** The address of load account `index` (0 is the probe). */
  static emailFor(index: number): string {
    return `designreps.app+load${String(index).padStart(2, "0")}@gmail.com`;
  }

  /**
   * A password that passes Auth's strictest built-in rule (lower and upper
   * case letters, digits and symbols), whatever the project's setting:
   * `random` (e.g. base64url bytes) plus one character of each class.
   */
  static strongPassword(random: string): string {
    return `${random}aA1!`;
  }

  /**
   * Auth's short error code from a response body (e.g. `weak_password`,
   * `email_exists`), formatted for an error message. Empty if there is none.
   * Only the code is shown: the message text can echo the email.
   */
  static authErrorCode(body: string): string {
    const code = (SupabaseTestClient.parse(body) as { error_code?: unknown } | undefined)?.error_code;
    return typeof code === "string" && /^[a-z_]{1,64}$/.test(code) ? `, ${code}` : "";
  }

  /** Throws unless `email` is a load account. */
  static assertLoadEmail(email: string): void {
    if (!LoadTestAccounts.EMAIL_PATTERN.test(email)) {
      throw new Error("Refusing to touch an account that is not a +loadNN test account.");
    }
  }

  /**
   * Removes leftovers from an aborted run, creates fresh accounts, signs them
   * in, runs `fn`, and always deletes the accounts afterwards, even if `fn`
   * or setup throws (the original error is then rethrown). If `fn` succeeds
   * but the final cleanup fails, the outcome carries `cleanupError`.
   */
  async withAccounts<T>(fn: (session: LoadSession) => Promise<T>): Promise<AccountsOutcome<T>> {
    await this.removeAll();
    let result: T;
    try {
      await this.createAll();
      const tokens = await this.signInAll();
      result = await fn({ probeToken: tokens[0], userTokens: tokens.slice(1) });
    } catch (error) {
      await this.removeAll().catch(() => {
        throw new Error(`${LoadTestAccounts.message(error)} Cleanup also failed: run npm run perf:load:cleanup.`);
      });
      throw error;
    }
    try {
      return { result, removedAfter: await this.removeAll() };
    } catch (error) {
      return { result, cleanupError: `${LoadTestAccounts.message(error)} Run npm run perf:load:cleanup.` };
    }
  }

  /**
   * Asks setup to stop at its next step (used on Ctrl+C). `withAccounts` then
   * throws "Stopped." and cleans up through its normal failure path, after any
   * create already in flight has finished, so nothing is created after the
   * cleanup's list. A run already sending load finishes first (a few seconds).
   */
  stop(): void {
    this.stopRequested = true;
  }

  private throwIfStopped(): void {
    if (this.stopRequested) throw new Error("Stopped.");
  }

  /**
   * Deletes every `+loadNN` account in the project. Returns how many were
   * deleted. Tries every account even if one delete fails, then throws with
   * the count left behind.
   */
  async removeAll(): Promise<number> {
    const ids = await this.findLoadAccountIds();
    const failedStatuses: number[] = [];
    for (const id of ids) {
      const response = await this.admin("DELETE", `/auth/v1/admin/users/${id}`);
      if (response.status !== 200) failedStatuses.push(response.status);
    }
    if (failedStatuses.length > 0) {
      throw new Error(
        `Could not delete ${failedStatuses.length} of ${ids.length} load accounts (HTTP ${[...new Set(failedStatuses)].join(", ")}).`,
      );
    }
    return ids.length;
  }

  private async findLoadAccountIds(): Promise<string[]> {
    const ids: string[] = [];
    for (let page = 1; ; page++) {
      const response = await this.admin("GET", `/auth/v1/admin/users?page=${page}&per_page=${PAGE_SIZE}`);
      const users = (SupabaseTestClient.parse(response.body) as { users?: { id?: unknown; email?: unknown }[] } | undefined)?.users;
      if (response.status !== 200 || !Array.isArray(users)) {
        throw new Error(`Could not list accounts (HTTP ${response.status}). Check SUPABASE_SECRET_KEY.`);
      }
      for (const user of users) {
        if (typeof user.id === "string" && typeof user.email === "string" && LoadTestAccounts.EMAIL_PATTERN.test(user.email)) {
          ids.push(user.id);
        }
      }
      if (users.length === 0) return ids;
    }
  }

  private async createAll(): Promise<void> {
    for (let i = 0; i <= this.config.userCount; i++) {
      this.throwIfStopped();
      const email = LoadTestAccounts.emailFor(i);
      LoadTestAccounts.assertLoadEmail(email);
      // email_confirm: the account is confirmed at once, so no email is sent.
      const response = await this.admin("POST", "/auth/v1/admin/users", {
        email,
        password: this.config.password,
        email_confirm: true,
      });
      if (response.status !== 200) {
        throw new Error(`Could not create load account ${i} (HTTP ${response.status}${LoadTestAccounts.authErrorCode(response.body)}).`);
      }
    }
  }

  /** Signs in one account at a time, waiting and retrying on 429. Setup only: never timed. */
  private async signInAll(): Promise<string[]> {
    const tokens: string[] = [];
    for (let i = 0; i <= this.config.userCount; i++) {
      this.throwIfStopped();
      tokens.push(await this.signInWithBackoff(LoadTestAccounts.emailFor(i), i));
    }
    return tokens;
  }

  private async signInWithBackoff(email: string, index: number): Promise<string> {
    for (let attempt = 1; ; attempt++) {
      const { status, token } = await this.client.trySignIn(email, this.config.password);
      if (token !== null) return token;
      if (status !== 429) throw new Error(`Load account ${index} sign-in failed (HTTP ${status}).`);
      if (attempt >= this.pacing.maxAttempts) {
        throw new Error(`Load account ${index} sign-in still rate-limited after ${attempt} attempts.`);
      }
      await this.sleep(this.pacing.retryDelayMs);
      this.throwIfStopped();
    }
  }

  private static message(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }

  private admin(method: string, path: string, body?: unknown): Promise<{ status: number; body: string }> {
    return this.client.request(method, path, { apiKey: this.config.secretKey, bearer: this.config.secretKey, body });
  }
}
