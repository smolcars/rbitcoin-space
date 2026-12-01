import { describe, expect, it } from "vitest";
import { barsSummary, groupBars, isDifficultyBlocks, sameTip } from "./difficulty-bars";

describe("groupBars", () => {
  it("averages each group of blocks, and leaves the groups to come empty", () => {
    const bars = groupBars([600, 300, 900, 1200, 0], 2);
    expect(bars).toHaveLength(1008);
    expect(bars.slice(0, 4)).toStrictEqual([
      { average: 450, mined: 2 },
      { average: 1050, mined: 2 },
      // A group part mined: the average of what is there.
      { average: 0, mined: 1 },
      { average: undefined, mined: 0 },
    ]);
  });

  it("skips the chain's first block, which has no interval, and keeps a negative one", () => {
    const bars = groupBars([null, 700, -100, 400], 12);
    expect(bars).toHaveLength(168);
    expect(bars[0]).toStrictEqual({ average: 1000 / 3, mined: 4 });
    expect(groupBars([null], 12)[0]).toStrictEqual({ average: undefined, mined: 1 });
  });
});

describe("barsSummary", () => {
  it("counts the bars drawn and how many beat ten minutes", () => {
    expect(barsSummary(groupBars([540, 660, 600], 1), 1)).toBe(
      "Average time between blocks this period, 1 blocks to a bar: 3 bars so far, 1 faster than 10 minutes.",
    );
    expect(barsSummary(groupBars([540], 12), 12)).toContain("1 bar so far");
  });
});

describe("isDifficultyBlocks", () => {
  it("reads the route's shape and refuses anything else", () => {
    expect(isDifficultyBlocks({ start: 2016, intervals: [null, 600, -5] })).toBe(true);
    expect(isDifficultyBlocks({ start: 2016, intervals: ["600"] })).toBe(false);
    expect(isDifficultyBlocks({ intervals: [] })).toBe(false);
    expect(isDifficultyBlocks({ start: 0, intervals: Array.from({ length: 2017 }, () => 1) })).toBe(
      false,
    );
  });
});

describe("sameTip", () => {
  it("takes block times only from the answer's own tip, by hash", () => {
    const tip = "ab".repeat(32);
    expect(sameTip(tip, tip)).toBe(true);
    // The same height on another branch, a rollback's older tip, or no stamp at all.
    expect(sameTip("cd".repeat(32), tip)).toBe(false);
    expect(sameTip(undefined, tip)).toBe(false);
    // An answer of unknown tip has nothing to compare with.
    expect(sameTip("cd".repeat(32), undefined)).toBe(true);
  });
});
