/** p50, p95 and max of a set of timings, in milliseconds. */
export interface LatencySummary {
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
}

/** Percentile helpers shared by the benchmark and the load test. */
export class LatencyStats {
  private constructor() {}

  /**
   * Nearest-rank percentile: the smallest sample with at least p% of samples
   * at or below it. With 50 samples, p95 is the 48th fastest.
   */
  static percentile(samples: readonly number[], p: number): number {
    if (samples.length === 0) throw new Error("No samples.");
    const sorted = [...samples].sort((a, b) => a - b);
    const rank = Math.ceil((p / 100) * sorted.length);
    return sorted[Math.max(rank, 1) - 1];
  }

  /** p50, p95 and max. Throws on an empty list. */
  static summarize(samples: readonly number[]): LatencySummary {
    return {
      p50Ms: LatencyStats.percentile(samples, 50),
      p95Ms: LatencyStats.percentile(samples, 95),
      maxMs: LatencyStats.percentile(samples, 100),
    };
  }
}
