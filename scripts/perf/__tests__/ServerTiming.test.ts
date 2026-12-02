import { ServerTiming } from "../ServerTiming";

describe("ServerTiming.parse", () => {
  it("reads auth, db and total", () => {
    expect(ServerTiming.parse("auth;dur=3, db;dur=1700, total;dur=1750")).toEqual({ authMs: 3, dbMs: 1700, totalMs: 1750 });
  });

  it("reads a partial split (a 401 has no db step)", () => {
    expect(ServerTiming.parse("auth;dur=4, total;dur=5")).toEqual({ authMs: 4, totalMs: 5 });
  });

  it("accepts decimals, extra spaces and other params", () => {
    expect(ServerTiming.parse(' db ; desc="rpc" ; dur=12.5 ,total;dur=20')).toEqual({ dbMs: 12.5, totalMs: 20 });
  });

  it("ignores metrics it doesn't know (a gateway may add its own)", () => {
    expect(ServerTiming.parse("cdn-cache;desc=HIT, edge;dur=9, total;dur=30")).toEqual({ totalMs: 30 });
  });

  it.each([
    ["no header", null],
    ["undefined", undefined],
    ["an empty header", ""],
    ["no total", "auth;dur=3, db;dur=1700"],
    ["a total without dur", "total"],
    ["a total with an empty dur", "total;dur="],
    ["a non-numeric total", "total;dur=fast"],
    ["a negative total", "total;dur=-5"],
    ["an infinite total", "total;dur=Infinity"],
    ["a hex total", "total;dur=0x10"],
    ["an exponent total", "total;dur=1e3"],
  ])("returns null for %s", (_label, header) => {
    expect(ServerTiming.parse(header)).toBeNull();
  });

  it("treats the dur parameter name case-insensitively, with spaces around =", () => {
    expect(ServerTiming.parse("db;DUR=7, total; dur = 9")).toEqual({ dbMs: 7, totalMs: 9 });
  });

  it("keeps the first of a repeated metric (a gateway appending its own total doesn't replace ours)", () => {
    expect(ServerTiming.parse("db;dur=1700, total;dur=1750, total;dur=5")).toEqual({ dbMs: 1700, totalMs: 1750 });
  });

  it("skips a malformed step but keeps the rest", () => {
    expect(ServerTiming.parse("auth;dur=abc, db;dur=-1, total;dur=40")).toEqual({ totalMs: 40 });
  });
});
