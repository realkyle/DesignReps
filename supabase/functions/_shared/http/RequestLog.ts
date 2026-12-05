/** How serious a log line is: info, warn (client's fault) or error (ours). */
export type LogLevel = "info" | "warn" | "error";

/** What one request's summary line records. Never a user ID, token or request body. */
export interface RequestSummary {
  fn: string;
  status: number;
  ms: number;
  /** The API error code from the response body, when there was one. */
  code?: string;
  /** Time spent checking the access token; absent if no token was checked. */
  authMs?: number;
  /** Time spent in the database call (gateway, PostgREST, pool, Postgres); absent if it never ran. */
  dbMs?: number;
}

/**
 * Builds the JSON log lines every Edge Function writes, so all of them have
 * one shape. In the dashboard (Logs, Log Type Edge Function) the line is the
 * `event_message` in its request row's Raw JSON.
 *
 * Only builds strings; the entry point does the actual `console.*` call, so
 * this stays a pure, testable class.
 */
export class RequestLog {
  private constructor() {}

  /** Status → level: below 400 is info, 4xx is warn (the client's fault), 5xx is error (ours). */
  static levelFor(status: number): LogLevel {
    if (status >= 500) return "error";
    if (status >= 400) return "warn";
    return "info";
  }

  /**
   * One line per request, e.g.
   * `{"fn":"complete-lesson","level":"warn","status":404,"code":"LESSON_NOT_FOUND","ms":87,"authMs":2,"dbMs":80}`.
   * Step times are left out when the step never ran, so a missing `dbMs`
   * means the request never reached the database.
   */
  static summary({ fn, status, ms, code, authMs, dbMs }: RequestSummary): string {
    return JSON.stringify({
      fn,
      level: RequestLog.levelFor(status),
      status,
      ...(code ? { code } : {}),
      ms: Math.round(ms),
      ...(authMs !== undefined ? { authMs: Math.round(authMs) } : {}),
      ...(dbMs !== undefined ? { dbMs: Math.round(dbMs) } : {}),
    });
  }

  /**
   * One line for an unexpected failure. Copies only `name`, `code` and
   * `message` from the error: database and auth errors can also carry
   * `details` or `hint` with row data, which the privacy policy doesn't
   * promise to log.
   */
  static failure(fn: string, message: string, error: unknown): string {
    return JSON.stringify({ fn, level: "error", msg: message, error: RequestLog.safeError(error) });
  }

  /** Reads `error.code` from a response body in the API's error shape, or undefined. */
  static errorCodeOf(body: string | null): string | undefined {
    if (!body) return undefined;
    try {
      const code = (JSON.parse(body) as { error?: { code?: unknown } })?.error?.code;
      return typeof code === "string" ? code : undefined;
    } catch {
      return undefined;
    }
  }

  private static safeError(error: unknown): { name?: string; code?: string; message: string } {
    if (typeof error !== "object" || error === null) return { message: String(error) };
    const { name, code, message } = error as { name?: unknown; code?: unknown; message?: unknown };
    return {
      ...(typeof name === "string" ? { name } : {}),
      ...(typeof code === "string" ? { code } : {}),
      message: typeof message === "string" ? message : "unknown error",
    };
  }
}
