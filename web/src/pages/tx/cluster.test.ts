import { describe, expect, it } from "vitest";
import {
  analyzeCluster,
  buildFeerateDiagram,
  bumpOverlay,
  clusterFeesTopic,
  computeBump,
  layoutClusterDag,
  MAX_DAG_NODES,
  suggestedRate,
  targetPresets,
} from "./cluster";
import type { Relatives } from "./state";

const id = (c: string) => c.repeat(64);
const A = id("a");
const B = id("b");
const C = id("c");
const D = id("d");
const E = id("e");

/**
 * A diamond-plus-sibling cluster:
 *   A (1 sat/vB, 100 vB) -> B (25 sat/vB, 100 vB)  => Chunk 0: {A, B} at 13.0 sat/vB
 *   A -> C (1 sat/vB, 100 vB) -> D (2 sat/vB, 100 vB) => Chunk 1: {C, D} at 1.5 sat/vB
 *   B -> E (0.5 sat/vB, 200 vB) => Chunk 2: {E} at 0.5 sat/vB
 */
const DIAMOND: Relatives = {
  chunk: 1,
  parents: [A],
  children: [D],
  chunks: [
    { fee: 2600, vsize: 200, rate: 13, txs: [A, B] },
    { fee: 300, vsize: 200, rate: 1.5, txs: [C, D] },
    { fee: 100, vsize: 200, rate: 0.5, txs: [E] },
  ],
  txs: [
    { txid: A, chunk: 0, fee: 100, vsize: 100, block: 0, parents: [] },
    { txid: B, chunk: 0, fee: 2500, vsize: 100, block: 0, parents: [A] },
    { txid: C, chunk: 1, fee: 100, vsize: 100, block: 1, parents: [A] },
    { txid: D, chunk: 1, fee: 200, vsize: 100, block: 1, parents: [C] },
    { txid: E, chunk: 2, fee: 100, vsize: 200, block: 3, parents: [B] },
  ],
};

describe("analyzeCluster", () => {
  it("classifies relations, edges, chunks, and totals from the wire payload", () => {
    const a = analyzeCluster(DIAMOND, C);
    expect(a.totalFee).toBe(3000);
    expect(a.totalVsize).toBe(600);
    expect(a.edges).toStrictEqual([
      [A, B],
      [A, C],
      [C, D],
      [B, E],
    ]);
    expect(a.byId.get(C)?.relation).toBe("this");
    expect(a.byId.get(A)?.relation).toBe("parent");
    expect(a.byId.get(D)?.relation).toBe("child");
    expect(a.byId.get(B)?.relation).toBe("related");
    expect(a.byId.get(E)?.relation).toBe("related");
    expect(a.chunks.map((c) => [c.index, c.block, c.hasSelf])).toStrictEqual([
      [0, 0, false],
      [1, 1, true],
      [2, 3, false],
    ]);
  });

  it("finds transitive ancestors and descendants", () => {
    const a = analyzeCluster({ ...DIAMOND, chunk: 1, parents: [C], children: [] }, D);
    expect(a.byId.get(C)?.relation).toBe("parent");
    expect(a.byId.get(A)?.relation).toBe("ancestor");
    expect(a.ancestors).toStrictEqual(new Set([A, C]));
    expect([...a.descendants]).toStrictEqual([]);
  });

  it("ignores malformed self-edges and out-of-cluster parents without looping on cycles", () => {
    const cyclic: Relatives = {
      chunk: 0,
      parents: [B],
      children: [B],
      chunks: [{ fee: 200, vsize: 200, rate: 1, txs: [A, B] }],
      txs: [
        { txid: A, chunk: 0, fee: 100, vsize: 100, block: 0, parents: [A, B, E] },
        { txid: B, chunk: 0, fee: 100, vsize: 100, block: 0, parents: [A] },
      ],
    };
    const a = analyzeCluster(cyclic, A);
    expect(a.edges).toStrictEqual([
      [B, A],
      [A, B],
    ]);
    expect([...a.ancestors]).toStrictEqual([B]);
    expect([...a.descendants]).toStrictEqual([B]);
  });
});

describe("layoutClusterDag", () => {
  it("places every parent strictly above its children with no overlapping cards", () => {
    const a = analyzeCluster(DIAMOND, C);
    const l = layoutClusterDag(a);
    expect(l.capped).toBe(false);
    if (l.capped) return;
    const byId = new Map(l.nodes.map((n) => [n.node.txid, n]));
    for (const [p, c] of a.edges) {
      const parent = byId.get(p);
      const child = byId.get(c);
      expect(parent && child && parent.y + parent.height < child.y).toBe(true);
    }
    // No two cards overlap.
    for (let i = 0; i < l.nodes.length; i++) {
      for (let j = i + 1; j < l.nodes.length; j++) {
        const u = l.nodes[i];
        const v = l.nodes[j];
        if (!u || !v) continue;
        const apart =
          u.x + u.width <= v.x ||
          v.x + v.width <= u.x ||
          u.y + u.height <= v.y ||
          v.y + v.height <= u.y;
        expect(apart).toBe(true);
      }
    }
    // Only A -> C and C -> D are on C's ancestor/descendant path.
    expect(l.edges.filter((e) => e.onSelfPath).map((e) => [e.from, e.to])).toStrictEqual([
      [A, C],
      [C, D],
    ]);
  });

  it("caps visual DAG rendering above rbitcoin's default cluster limit", () => {
    const count = MAX_DAG_NODES + 1;
    const ids = Array.from({ length: count }, (_, i) => i.toString(16).padStart(64, "0"));
    const big: Relatives = {
      chunk: 0,
      parents: [],
      children: [],
      chunks: [{ fee: count * 100, vsize: count * 100, rate: 1, txs: ids }],
      txs: ids.map((txid, i) => ({
        txid,
        chunk: 0,
        fee: 100,
        vsize: 100,
        block: 0,
        parents: i === 0 ? [] : [ids[i - 1] ?? ""],
      })),
    };
    const l = layoutClusterDag(analyzeCluster(big, ids[0] ?? ""));
    expect(l).toStrictEqual({ capped: true, count });
  });
});

describe("buildFeerateDiagram", () => {
  it("builds cumulative chunk segments and inner per-tx polylines for multi-tx chunks", () => {
    const d = buildFeerateDiagram(analyzeCluster(DIAMOND, C));
    expect(d.totalVsize).toBe(600);
    expect(d.totalFee).toBe(3000);
    expect(d.segments).toStrictEqual([
      {
        chunk: 0,
        x0: 0,
        y0: 0,
        x1: 200,
        y1: 2600,
        rate: 13,
        fee: 2600,
        vsize: 200,
        hasSelf: false,
      },
      {
        chunk: 1,
        x0: 200,
        y0: 2600,
        x1: 400,
        y1: 2900,
        rate: 1.5,
        fee: 300,
        vsize: 200,
        hasSelf: true,
      },
      {
        chunk: 2,
        x0: 400,
        y0: 2900,
        x1: 600,
        y1: 3000,
        rate: 0.5,
        fee: 100,
        vsize: 200,
        hasSelf: false,
      },
    ]);
    // Chunk 0 (A then B) dips below the chord at (100, 100) then climbs to (200, 2600).
    expect(d.inner[0]).toStrictEqual({
      chunk: 0,
      points: [
        { x: 0, y: 0 },
        { x: 100, y: 100 },
        { x: 200, y: 2600 },
      ],
    });
    // Single-tx chunk 2 has no inner polyline.
    expect(d.inner.map((s) => s.chunk)).toStrictEqual([0, 1]);
  });
});

describe("computeBump", () => {
  it("skips ancestors already lifted by an earlier chunk above the target rate (CPFP)", () => {
    // C (100 sats, 100 vB) is in chunk 1 (1.5 sat/vB). Its parent A is ALREADY in chunk 0 (13 sat/vB).
    // Bumping C to 5 sat/vB with a 100 vB child only needs to lift C (not A!):
    // target = 5 * (100 + 100) = 1000 sats total; C paid 100 => child needs 900 sats (9.00 sat/vB).
    const res = computeBump(analyzeCluster(DIAMOND, C), 5, "cpfp", 100);
    expect(res).toStrictEqual({
      status: "ok",
      mode: "cpfp",
      targetRate: 5,
      currentRate: 1.5,
      childVsize: 100,
      childFee: 900,
      childRate: 9,
      resultingRate: 5,
      liftedCount: 1,
      liftedVsize: 100,
      liftedFee: 100,
      alreadyLiftedCount: 1,
    });
  });

  it("includes ancestors in chunks below the target rate (CPFP)", () => {
    // Viewing D (child of C, grandchild of A), target = 20 sat/vB (> chunk 0's 13 sat/vB!):
    // Neither A (chunk 0 at 13) nor C (chunk 1 at 1.5) meets 20, so all three {A, C, D} (300 vB, 400 sats)
    // must be lifted with a 100 vB child: 20 * 400 - 400 = 7600 sats.
    const a = analyzeCluster({ ...DIAMOND, chunk: 1, parents: [C], children: [] }, D);
    const res = computeBump(a, 20, "cpfp", 100);
    expect(res).toMatchObject({
      status: "ok",
      mode: "cpfp",
      childFee: 7600,
      liftedCount: 3,
      liftedVsize: 300,
      liftedFee: 400,
      alreadyLiftedCount: 0,
    });
  });

  it("avoids floating-point over-rounding on decimal targets like 1.1 sat/vB", () => {
    // In JS, 1.1 * 100 === 110.00000000000001; integer sat/kvB math must give exact 110, not 111.
    const low: Relatives = {
      chunk: 0,
      parents: [],
      children: [B],
      chunks: [{ fee: 100, vsize: 200, rate: 0.5, txs: [A, B] }],
      txs: [
        { txid: A, chunk: 0, fee: 50, vsize: 100, block: 2, parents: [] },
        { txid: B, chunk: 0, fee: 50, vsize: 100, block: 2, parents: [A] },
      ],
    };
    const res = computeBump(analyzeCluster(low, A), 1.1, "cpfp", 100);
    // 1.1 * (100 + 100) = 220 sats total; A paid 50 => exact 170 sats.
    expect(res).toMatchObject({ status: "ok", mode: "cpfp", childFee: 170 });
  });

  it("reports already_met when the current chunk already reaches the target", () => {
    const res = computeBump(analyzeCluster(DIAMOND, C), 1.5, "cpfp", 141);
    expect(res).toStrictEqual({ status: "already_met", currentRate: 1.5, targetRate: 1.5 });
  });

  it("accounts for evicted descendants in RBF mode and flags when eviction binds", () => {
    // Viewing C (100 sats, 100 vB), descendant D (200 sats, 100 vB), parent A already in chunk 0 (13 sat/vB).
    // At target 2 sat/vB: rateFee = 200 sats, but evictedFee = 100 + 200 = 300 sats + 10 sat relay increment = 310 sats!
    const res = computeBump(analyzeCluster(DIAMOND, C), 2, "rbf");
    expect(res).toMatchObject({
      status: "ok",
      mode: "rbf",
      replacementFee: 310,
      extraFee: 210,
      evictedDescendants: 1,
      evictedFee: 300,
      evictedBound: true,
      alreadyLiftedCount: 1,
    });
  });

  it("rejects out-of-range inputs and incomplete mempool entries", () => {
    const a = analyzeCluster(DIAMOND, C);
    expect(computeBump(a, 0, "cpfp", 141)).toStrictEqual({ status: "invalid" });
    expect(computeBump(a, Number.NaN, "cpfp", 141)).toStrictEqual({ status: "invalid" });
    expect(computeBump(a, 5, "cpfp", 10)).toStrictEqual({ status: "invalid" });
    const missing: Relatives = {
      ...DIAMOND,
      txs: DIAMOND.txs.map((t) => (t.txid === C ? { ...t, fee: null } : t)),
    };
    expect(computeBump(analyzeCluster(missing, C), 5, "cpfp", 141)).toStrictEqual({
      status: "incomplete",
    });
  });

  it("anchors the bump overlay after chunks already at or above target rate", () => {
    const a = analyzeCluster(DIAMOND, C);
    const d = buildFeerateDiagram(a);
    const bump = computeBump(a, 5, "cpfp", 100);
    // Chunk 0 (rate 13 >= 5) ends at (200, 2600); bumped chunk adds (200 vB, 1000 sats).
    expect(bumpOverlay(d, bump)).toStrictEqual({ x0: 200, y0: 2600, x1: 400, y1: 3600 });
  });
});

describe("fee target helpers", () => {
  it("parses the fees topic and deduplicates identical rounded presets", () => {
    const parsed = clusterFeesTopic.parse({
      type: "fees",
      source: "projected",
      levels: [
        { name: "high", blocks: 1, minutes: 10, rate: 4200 },
        { name: "medium", blocks: 3, minutes: 30, rate: 2100 },
        { name: "low", blocks: 6, minutes: 60, rate: 2100 },
        { name: "no_rush", blocks: 144, minutes: 1440, rate: 150 },
      ],
    });
    expect(parsed).toStrictEqual({ high: 4.2, medium: 2.1, low: 2.1 });
    expect(targetPresets(parsed)).toStrictEqual([
      { id: "high", label: "Next block", rate: 4.2 },
      { id: "medium", label: "30 min", rate: 2.1 },
    ]);
    expect(clusterFeesTopic.parse({ type: "unavailable" })).toBeNull();
    expect(clusterFeesTopic.parse({ type: "fees", levels: [] })).toBeUndefined();
    expect(suggestedRate(1.5, parsed)).toBe(4.2);
    expect(suggestedRate(10, parsed)).toBe(15);
  });
});
