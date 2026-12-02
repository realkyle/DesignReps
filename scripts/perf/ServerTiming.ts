/** The server-side split of one request, from its `Server-Timing` header, in milliseconds. */
export interface ServerSplit {
  authMs?: number;
  dbMs?: number;
  totalMs?: number;
}

/** Header metric name to field. Other metrics (a gateway may add its own) are ignored. */
const FIELDS: Record<string, keyof ServerSplit> = { auth: "authMs", db: "dbMs", total: "totalMs" };

/**
 * Reads the `Server-Timing` header `complete-lesson` sends
 * (api/complete-lesson.md, "Logging and timing"), e.g.
 * `auth;dur=3, db;dur=1700, total;dur=1750`.
 */
export class ServerTiming {
  private constructor() {}

  /**
   * The known metrics in `header`, or null when there is no header or it has
   * no usable `total` (without it the split can't be compared with the
   * client's time). A metric with a missing, negative or non-decimal `dur`
   * is skipped rather than guessed. If a name repeats (a gateway could append
   * its own `total`), the first one, the function's, wins. Parameter names are
   * case-insensitive, as the spec says. A quoted `desc` containing a comma is
   * not supported (the function never sends one).
   */
  static parse(header: string | null | undefined): ServerSplit | null {
    if (!header) return null;
    const split: ServerSplit = {};
    for (const metric of header.split(",")) {
      const [rawName, ...params] = metric.split(";").map((part) => part.trim());
      const field = FIELDS[rawName];
      if (!field || split[field] !== undefined) continue;
      const dur = params.map((p) => p.match(/^dur\s*=\s*(.*)$/i)?.[1]).find((v) => v !== undefined);
      // Plain decimals only: Number() would also accept "", "0x10" and "1e3".
      if (dur !== undefined && /^\d+(\.\d+)?$/.test(dur)) split[field] = Number(dur);
    }
    return split.totalMs === undefined ? null : split;
  }
}
