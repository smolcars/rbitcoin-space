// The difficulty panel's bars: the period's block intervals (docs/API.md "Difficulty adjustment"),
// grouped so each bar is the average time between the blocks of a few in a row.
import { PERIOD } from "../../lib/difficulty";

/** `/app/difficulty/blocks`: `intervals[i]` is the seconds block `start + i` took, or null. */
export interface DifficultyBlocks {
  start: number;
  intervals: (number | null)[];
}

export function isDifficultyBlocks(v: unknown): v is DifficultyBlocks {
  if (typeof v !== "object" || v === null) return false;
  const d = v as Record<string, unknown>;
  return (
    typeof d["start"] === "number" &&
    Array.isArray(d["intervals"]) &&
    d["intervals"].length <= PERIOD &&
    d["intervals"].every((s) => s === null || (typeof s === "number" && Number.isFinite(s)))
  );
}

/** The target spacing, seconds: a bar under it is faster than one block every ten minutes. */
export const SPACING = 600;

/** One bar: a group of the period's blocks. */
export interface Bar {
  /** Average seconds between its blocks mined so far, or undefined while none has an interval. */
  average: number | undefined;
  /** How many of its blocks are mined. */
  mined: number;
}

/**
 * The period's `PERIOD / perBar` bars, oldest first: a group of blocks still to come has none
 * mined. Timestamps need not rise, so an average can be under zero; the drawing floors it.
 */
export function groupBars(intervals: readonly (number | null)[], perBar: number): Bar[] {
  return Array.from({ length: Math.ceil(PERIOD / perBar) }, (_, i) => {
    const group = intervals.slice(i * perBar, (i + 1) * perBar);
    const known = group.filter((s): s is number => s !== null);
    return {
      average: known.length > 0 ? known.reduce((a, b) => a + b, 0) / known.length : undefined,
      mined: group.length,
    };
  });
}

/** The bars in words, for a screen reader: `52 bars so far, 30 faster than 10 minutes`. */
export function barsSummary(bars: readonly Bar[], perBar: number): string {
  const drawn = bars.filter((b) => b.average !== undefined);
  const faster = drawn.filter((b) => (b.average ?? 0) < SPACING).length;
  return `Average time between blocks this period, ${perBar} blocks to a bar: ${drawn.length} ${
    drawn.length === 1 ? "bar" : "bars"
  } so far, ${faster} faster than 10 minutes.`;
}

/**
 * Whether block times stamped with `reply`'s tip may be drawn beside an answer as of `want`: only
 * the same block, by hash, so times from a branch that left the chain, or from before a rollback,
 * are never drawn as current. An answer of unknown tip (read from the page's cache) takes any.
 */
export function sameTip(reply: string | undefined, want: string | undefined): boolean {
  return want === undefined || reply === want;
}
