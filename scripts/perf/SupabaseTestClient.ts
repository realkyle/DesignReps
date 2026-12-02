/** The subset of `fetch` the perf scripts use, injected so tests can fake the server. */
export type Fetch = (
  input: string,
  init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal },
) => Promise<{ status: number; text(): Promise<string>; headers?: { get(name: string): string | null } }>;

/** A published lesson as PostgREST returns it: only the fields the scripts need. */
export interface LessonRow {
  id: string;
  content: { steps?: { type?: string; id?: string; choices?: { id?: string }[] }[] };
}

/** The `complete-lesson` request body. */
export interface CompletionBody {
  lessonId: string;
  answers: { questionId: string; choiceId: string }[];
  timezone: string;
}

/** Extra options for one request. */
export interface RequestOptions {
  /** A user access token, or a secret key for Auth Admin calls. Sent as `Authorization: Bearer`. */
  bearer?: string | null;
  /** Overrides the `apikey` header (Auth Admin calls send the secret key there). */
  apiKey?: string;
  body?: unknown;
  signal?: AbortSignal;
}

/**
 * A small HTTP client for one Supabase project, shared by the perf scripts
 * (`CompleteLessonBenchmark`, `LoadTest`, `LoadTestAccounts`). It knows the
 * URL, the publishable key and the few endpoints the scripts call; it never
 * prints keys or tokens.
 */
export class SupabaseTestClient {
  private constructor(
    readonly url: string,
    private readonly publishableKey: string,
    private readonly fetch: Fetch,
  ) {}

  /** HTTPS, or plain HTTP only for the local stack on 127.0.0.1 / localhost. */
  static isAllowedUrl(url: string): boolean {
    return /^https:\/\//.test(url) || /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/.test(url);
  }

  /** Trims trailing slashes. Throws if the URL is not allowed (the message never includes it). */
  static of(url: string, publishableKey: string, fetch: Fetch): SupabaseTestClient {
    if (!SupabaseTestClient.isAllowedUrl(url)) {
      throw new Error("EXPO_PUBLIC_SUPABASE_URL must start with https:// (or be the local stack on 127.0.0.1).");
    }
    return new SupabaseTestClient(url.replace(/\/+$/, ""), publishableKey, fetch);
  }

  /**
   * Sends one JSON request and returns the status, raw body and the
   * `Server-Timing` header (null when the server sent none).
   */
  async request(
    method: string,
    path: string,
    options: RequestOptions = {},
  ): Promise<{ status: number; body: string; serverTiming: string | null }> {
    const headers: Record<string, string> = {
      apikey: options.apiKey ?? this.publishableKey,
      "Content-Type": "application/json",
    };
    if (options.bearer) headers.Authorization = `Bearer ${options.bearer}`;
    const init: Parameters<Fetch>[1] = { method, headers };
    if (options.body !== undefined) init.body = JSON.stringify(options.body);
    if (options.signal) init.signal = options.signal;
    const response = await this.fetch(`${this.url}${path}`, init);
    return {
      status: response.status,
      body: await response.text(),
      serverTiming: response.headers?.get("Server-Timing") ?? null,
    };
  }

  /** Password sign-in. Returns the status and, on 200, the access token (kept in memory only). */
  async trySignIn(email: string, password: string): Promise<{ status: number; token: string | null }> {
    const response = await this.request("POST", "/auth/v1/token?grant_type=password", { body: { email, password } });
    const token = (SupabaseTestClient.parse(response.body) as { access_token?: unknown } | undefined)?.access_token;
    return { status: response.status, token: response.status === 200 && typeof token === "string" ? token : null };
  }

  /** Like `trySignIn`, but throws with the HTTP status when it fails. */
  async signIn(email: string, password: string): Promise<string> {
    const { status, token } = await this.trySignIn(email, password);
    if (token === null) {
      throw new Error(`Test account sign-in failed (HTTP ${status}). Check the account exists and is confirmed.`);
    }
    return token;
  }

  /** The lowest-position published lesson: it has no unlock requirement, so any account can complete it. */
  async firstLesson(token: string): Promise<LessonRow> {
    const response = await this.request(
      "GET",
      "/rest/v1/lessons?select=id,content&is_published=eq.true&order=position.asc&limit=1",
      { bearer: token },
    );
    const rows = SupabaseTestClient.parse(response.body);
    if (response.status !== 200 || !Array.isArray(rows) || rows.length === 0) {
      throw new Error(`Could not load a published lesson (HTTP ${response.status}).`);
    }
    return rows[0] as LessonRow;
  }

  /**
   * A completion of `lesson` with one answer per question, using its first
   * choice. The score doesn't change the work the server does, so the scripts
   * never need the answer key.
   */
  static completionBody(lesson: LessonRow): CompletionBody {
    const answers = (lesson.content.steps ?? [])
      .filter((step) => step.type === "question" && step.id && step.choices?.[0]?.id)
      .map((step) => ({ questionId: step.id!, choiceId: step.choices![0].id! }));
    if (answers.length === 0) throw new Error("The first lesson has no questions to answer.");
    return { lessonId: lesson.id, answers, timezone: "UTC" };
  }

  /** JSON.parse that returns undefined instead of throwing. */
  static parse(body: string): unknown {
    try {
      return JSON.parse(body);
    } catch {
      return undefined;
    }
  }
}
