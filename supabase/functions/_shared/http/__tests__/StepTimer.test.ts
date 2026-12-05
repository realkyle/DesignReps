import { StepTimer } from "../StepTimer.ts";

/** A clock the test moves by hand. */
class FakeClock {
  t = 1000;
  now = (): number => this.t;
  advance(ms: number): void {
    this.t += ms;
  }
}

describe("StepTimer", () => {
  it("times a step that succeeds and returns its result", async () => {
    const clock = new FakeClock();
    const timer = StepTimer.start(clock.now);

    const result = await timer.time("db", async () => {
      clock.advance(1700);
      return "row";
    });

    expect(result).toBe("row");
    expect(timer.ms("db")).toBe(1700);
  });

  it("still records the time when the step throws, and rethrows the same error", async () => {
    const clock = new FakeClock();
    const timer = StepTimer.start(clock.now);
    const boom = new Error("connection reset");

    await expect(
      timer.time("db", async () => {
        clock.advance(250);
        throw boom;
      }),
    ).rejects.toBe(boom);
    expect(timer.ms("db")).toBe(250);
  });

  it("returns undefined for a step that never ran", () => {
    const timer = StepTimer.start(new FakeClock().now);
    expect(timer.ms("auth")).toBeUndefined();
    expect(timer.ms("db")).toBeUndefined();
  });

  it("adds up a step that runs twice", async () => {
    const clock = new FakeClock();
    const timer = StepTimer.start(clock.now);
    await timer.time("db", async () => clock.advance(10));
    await timer.time("db", async () => clock.advance(15));
    expect(timer.ms("db")).toBe(25);
  });

  it("measures the total from start, including time outside any step", async () => {
    const clock = new FakeClock();
    const timer = StepTimer.start(clock.now);
    clock.advance(5); // body parsing, not a timed step
    await timer.time("auth", async () => clock.advance(3));
    expect(timer.totalMs()).toBe(8);
  });

  describe("serverTiming", () => {
    it("lists auth, db and total in whole milliseconds", async () => {
      const clock = new FakeClock();
      const timer = StepTimer.start(clock.now);
      // Run db first to prove the header order doesn't follow the call order.
      await timer.time("db", async () => clock.advance(1700.4));
      await timer.time("auth", async () => clock.advance(2.6));
      clock.advance(47);
      expect(timer.serverTiming()).toBe("auth;dur=3, db;dur=1700, total;dur=1750");
    });

    it("leaves out steps that never ran (e.g. a 401 before the database)", async () => {
      const clock = new FakeClock();
      const timer = StepTimer.start(clock.now);
      await timer.time("auth", async () => clock.advance(4));
      expect(timer.serverTiming()).toBe("auth;dur=4, total;dur=4");
    });

    it("uses a total passed in, so the header matches the logged ms", async () => {
      const clock = new FakeClock();
      const timer = StepTimer.start(clock.now);
      clock.advance(10);
      const logged = timer.totalMs();
      clock.advance(3); // time spent writing the log line
      expect(timer.serverTiming(logged)).toBe("total;dur=10");
    });

    it("has only the total when no step ran (e.g. a 405)", () => {
      const timer = StepTimer.start(new FakeClock().now);
      expect(timer.serverTiming()).toBe("total;dur=0");
    });
  });
});
