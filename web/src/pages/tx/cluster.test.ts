import { describe, expect, it } from "vitest";
import {
  analyzeCluster,
  buildFeerateDiagram,
  bumpOverlay,
  clusterFeesTopic,
  computeBump,
  layoutClusterDag,
  MAX_DAG_NODES,
  parseDecimalRate,
  roundFeeRateUp,
  routeEdgePath,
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
    expect(a.chunks.map((c) => [c.index, c.block, c.hasSelf, c.hasFeeDelta])).toStrictEqual([
      [0, 0, false, false],
      [1, 1, true, false],
      [2, 3, false, false],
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

describe("layoutClusterDag and routeEdgePath", () => {
  it("places every parent in a strictly earlier layer than its children", () => {
    const a = analyzeCluster(DIAMOND, C);
    const l = layoutClusterDag(a);
    expect(l.capped).toBe(false);
    if (l.capped) return;
    const layerOf = new Map<string, number>();
    l.layers.forEach((row, idx) => {
      for (const n of row) layerOf.set(n.txid, idx);
    });
    for (const [p, c] of a.edges) {
      expect(layerOf.get(p) ?? -1).toBeLessThan(layerOf.get(c) ?? -1);
    }
    // Only A -> C and C -> D are on C's ancestor/descendant path.
    expect(l.edges.filter((e) => e.onSelfPath).map((e) => [e.from, e.to])).toStrictEqual([
      [A, C],
      [C, D],
    ]);
  });

  it("routes skip-layer edges around multi-column rows and arrives vertically", () => {
    const sampleSvgPath = (
      d: string,
    ): { pts: [number, number][]; lastLine: [number, number, number, number] | undefined } => {
      const tokens = [...d.matchAll(/[MLQ]|-?\d+(?:\.\d+)?/g)].map((m) => m[0]);
      const pts: [number, number][] = [];
      let cx = 0;
      let cy = 0;
      let lastLine: [number, number, number, number] | undefined;
      let i = 0;
      while (i < tokens.length) {
        const cmd = tokens[i++];
        if (cmd === "M") {
          cx = Number(tokens[i++]);
          cy = Number(tokens[i++]);
          pts.push([cx, cy]);
        } else if (cmd === "L") {
          const x = Number(tokens[i++]);
          const y = Number(tokens[i++]);
          for (let s = 1; s <= 20; s++) {
            pts.push([cx + ((x - cx) * s) / 20, cy + ((y - cy) * s) / 20]);
          }
          lastLine = [cx, cy, x, y];
          cx = x;
          cy = y;
        } else if (cmd === "Q") {
          const qx = Number(tokens[i++]);
          const qy = Number(tokens[i++]);
          const x = Number(tokens[i++]);
          const y = Number(tokens[i++]);
          for (let s = 1; s <= 20; s++) {
            const t = s / 20;
            const u = 1 - t;
            pts.push([
              u * u * cx + 2 * u * t * qx + t * t * x,
              u * u * cy + 2 * u * t * qy + t * t * y,
            ]);
          }
          cx = x;
          cy = y;
        }
      }
      return { pts, lastLine };
    };

    const assertClearsAll = (
      from: { left: number; right: number; top: number; bottom: number },
      to: { left: number; right: number; top: number; bottom: number },
      others: { left: number; right: number; top: number; bottom: number }[],
    ) => {
      const skip = routeEdgePath(from, to, others);
      const { pts, lastLine } = sampleSvgPath(skip.d);
      expect(pts.length).toBeGreaterThan(20);
      for (const [px, py] of pts) {
        for (const card of others) {
          const inside = px >= card.left && px <= card.right && py >= card.top && py <= card.bottom;
          expect(inside).toBe(false);
        }
      }
      // Final segment enters the child vertically (90°) so the SVG arrowhead is never sideways.
      const toCenterX = Number(((to.left + to.right) / 2).toFixed(1));
      expect(lastLine).toBeDefined();
      expect(lastLine?.[0]).toBe(toCenterX);
      expect(lastLine?.[2]).toBe(toCenterX);
      expect(lastLine?.[3]).toBe(Number(to.top.toFixed(1)));
      expect(lastLine?.[1] ?? Infinity).toBeLessThan(to.top);
      return skip;
    };

    // 1. Single column (180 px cards).
    const top = { left: 100, right: 280, top: 0, bottom: 76 };
    const mid = { left: 100, right: 280, top: 108, bottom: 184 };
    const bot = { left: 100, right: 280, top: 216, bottom: 292 };
    expect(routeEdgePath(top, mid, [bot]).maxX).toBe(194);
    expect(assertClearsAll(top, bot, [mid]).maxX).toBe(mid.right + 24);

    // 2. 1-3-1 fanout at both desktop (16 px) and phone (8 px) card gaps: rail must clear D too.
    for (const gap of [16, 8]) {
      const b = { left: 0, right: 180, top: 108, bottom: 184 };
      const c = { left: 180 + gap, right: 360 + gap, top: 108, bottom: 184 };
      const d = { left: 360 + gap * 2, right: 540 + gap * 2, top: 108, bottom: 184 };
      const a = { left: c.left, right: c.right, top: 0, bottom: 76 };
      const e = { left: c.left, right: c.right, top: 216, bottom: 292 };
      const skip = assertClearsAll(a, e, [b, c, d]);
      expect(skip.maxX).toBe(d.right + 24);
    }

    // 3. Asymmetric 1-2-2 layout (A -> B, C; D spends A, B; E spends C): A -> D rail clears C.
    const a2 = { left: 98, right: 278, top: 0, bottom: 76 };
    const b2 = { left: 0, right: 180, top: 108, bottom: 184 };
    const c2 = { left: 196, right: 376, top: 108, bottom: 184 };
    const d2 = { left: 0, right: 180, top: 216, bottom: 292 };
    const e2 = { left: 196, right: 376, top: 216, bottom: 292 };
    expect(assertClearsAll(a2, d2, [b2, c2, e2]).maxX).toBe(c2.right + 24);

    // 4. Taller sibling in the source row (`bottom: 90` vs `from.bottom: 76`): departure must
    // drop below the taller sibling before turning right, never crossing it.
    const shortFrom = { left: 0, right: 180, top: 0, bottom: 76 };
    const tallSibling = { left: 196, right: 376, top: 0, bottom: 90 };
    const midRow = { left: 0, right: 180, top: 122, bottom: 198 };
    const lowTo = { left: 0, right: 180, top: 230, bottom: 306 };
    assertClearsAll(shortFrom, lowTo, [tallSibling, midRow]);

    // 5. Multiple skip edges over the same layers use distinct staggered lanes.
    const lane0 = routeEdgePath(top, bot, [mid], 0);
    const lane1 = routeEdgePath(top, bot, [mid], 1);
    expect(lane0.routed).toBe(true);
    expect(lane1.routed).toBe(true);
    expect(lane1.maxX).toBe(lane0.maxX + 8);
    expect(lane1.d).not.toBe(lane0.d);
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
    // Bumping C to 5 sat/vB with a 100 vB child only needs to lift C (not A, and not lower-paying D):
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
      includesChunkMates: false,
      alreadyLiftedCount: 1,
      trucSiblingEviction: false,
      evictedSiblingFee: 0,
    });
  });

  it("accounts for TRUC (v3) sibling eviction instead of relying on an existing child's fee", () => {
    // Version 3 parent (100 sat, 100 vB) with existing v3 child (3000 sat, 100 vB): chunk rate 15.5 sat/vB.
    // Adding a second 100 vB child at 20 sat/vB evicts the existing child under TRUC policy:
    // cannot use the child's 3000 sat fee, so must pay max(20 * 200 - 100 = 3900, 3000 + 10 = 3010) = 3900 sats.
    const truc: Relatives = {
      chunk: 0,
      parents: [],
      children: [B],
      chunks: [{ fee: 3100, vsize: 200, rate: 15.5, txs: [A, B] }],
      txs: [
        { txid: A, chunk: 0, fee: 100, vsize: 100, block: 1, parents: [] },
        { txid: B, chunk: 0, fee: 3000, vsize: 100, block: 1, parents: [A] },
      ],
    };
    const res = computeBump(analyzeCluster(truc, A), 20, "cpfp", 100, 3);
    expect(res).toMatchObject({
      status: "ok",
      mode: "cpfp",
      childFee: 3900,
      includesChunkMates: false,
      trucSiblingEviction: true,
      evictedSiblingFee: 3000,
    });

    // Unequal child size (200 vB vs 100 vB sibling paying 3000 sats = 30 sat/vB):
    // target 20 sat/vB alone would be 5900 sats, but rbitcoin requires strictly higher feerate
    // than the evicted sibling: floor(3000 * 200 / 100) + 1 = 6001 sats.
    const larger = computeBump(analyzeCluster(truc, A), 20, "cpfp", 200, 3);
    expect(larger).toMatchObject({
      status: "ok",
      mode: "cpfp",
      childFee: 6001,
      trucSiblingEviction: true,
      evictedSiblingFee: 3000,
    });

    // BIP 431 caps TRUC child size at 1,000 vB.
    expect(computeBump(analyzeCluster(truc, A), 20, "cpfp", 1000, 3)).toMatchObject({
      status: "ok",
      mode: "cpfp",
    });
    expect(computeBump(analyzeCluster(truc, A), 20, "cpfp", 1001, 3)).toStrictEqual({
      status: "unavailable",
      reason: "truc_child_size",
    });

    // Viewing the v3 child B (which already has unconfirmed parent A): CPFP is disallowed under
    // BIP 431 (no unconfirmed grandchild), while RBF remains available.
    const trucChild: Relatives = { ...truc, parents: [A], children: [] };
    expect(computeBump(analyzeCluster(trucChild, B), 20, "cpfp", 141, 3)).toStrictEqual({
      status: "unavailable",
      reason: "truc_has_parent",
    });
    expect(computeBump(analyzeCluster(trucChild, B), 20, "rbf", 141, 3)).toMatchObject({
      status: "ok",
      mode: "rbf",
    });

    // If the tracker has replaced the v3 child so the old child record is null (missing parent
    // edge), withhold the quote rather than treating the parent as childless.
    const staleTruc: Relatives = {
      chunk: 0,
      parents: [],
      children: [],
      chunks: [{ fee: 3100, vsize: 200, rate: 15.5, txs: [A, B] }],
      txs: [
        { txid: A, chunk: 0, fee: 100, vsize: 100, block: 1, parents: [] },
        { txid: B, chunk: 0, fee: null, vsize: null, block: 1, parents: [] },
      ],
    };
    expect(computeBump(analyzeCluster(staleTruc, A), 20, "cpfp", 100, 3)).toStrictEqual({
      status: "incomplete",
      reason: "missing",
    });
  });

  it("refuses CPFP when a non-TRUC cluster is already at the 64-tx default limit, while allowing RBF", () => {
    const ids = Array.from({ length: MAX_DAG_NODES }, (_, i) => i.toString(16).padStart(64, "0"));
    const selfId = ids[0] ?? A;
    const full: Relatives = {
      chunk: 0,
      parents: [],
      children: [],
      chunks: [{ fee: MAX_DAG_NODES * 100, vsize: MAX_DAG_NODES * 100, rate: 1, txs: ids }],
      txs: ids.map((txid, i) => ({
        txid,
        chunk: 0,
        fee: 100,
        vsize: 100,
        block: 2,
        parents: i === 0 ? [] : [selfId],
      })),
    };
    expect(computeBump(analyzeCluster(full, selfId), 5, "cpfp", 141, 2)).toStrictEqual({
      status: "unavailable",
      reason: "cluster_limit",
    });
    expect(computeBump(analyzeCluster(full, selfId), 5, "rbf", 141, 2)).toMatchObject({
      status: "ok",
      mode: "rbf",
    });
  });

  it("uses high-fee chunk-mates when including self's chunk lowers the CPFP child fee", () => {
    // P (200 sat, 200 vB) + high-fee child D (3000 sat, 150 vB) => chunk at 9.142 sat/vB.
    // Viewing P, targeting 12 sat/vB with a 141 vB child:
    //   {P, new child}: 12 * 341 - 200 = 3892 sats
    //   {P, D, new child}: 12 * 491 - 3200 = 2692 sats (cheaper because D pays 20 > 12 sat/vB!)
    const pair: Relatives = {
      chunk: 0,
      parents: [],
      children: [D],
      chunks: [{ fee: 3200, vsize: 350, rate: 9.142, txs: [A, D] }],
      txs: [
        { txid: A, chunk: 0, fee: 200, vsize: 200, block: 1, parents: [] },
        { txid: D, chunk: 0, fee: 3000, vsize: 150, block: 1, parents: [A] },
      ],
    };
    const res = computeBump(analyzeCluster(pair, A), 12, "cpfp", 141);
    expect(res).toMatchObject({
      status: "ok",
      mode: "cpfp",
      childFee: 2692,
      liftedCount: 2,
      liftedVsize: 350,
      liftedFee: 3200,
      includesChunkMates: true,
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

  it("avoids floating-point over-rounding on 1.1 and never rounds sub-kvB targets like 1.0004 down", () => {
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
    const a = analyzeCluster(low, A);
    // 1.1 * (100 + 100) = 220 sats total; A paid 50 => exact 170 sats (not 171 from float drift).
    expect(computeBump(a, 1.1, "cpfp", 100)).toMatchObject({
      status: "ok",
      mode: "cpfp",
      childFee: 170,
    });
    // 1.0004 * 200 = 200.08 => ceil 201 sats total; A paid 50 => 151 sats (never rounded down to 150).
    expect(computeBump(a, 1.0004, "cpfp", 100)).toMatchObject({
      status: "ok",
      mode: "cpfp",
      childFee: 151,
    });
  });

  it("withholds exact bump figures for fee deltas and pending unseen members separately", () => {
    // Parent paid 1000 sats base, but node applied a -900 sat priority delta so chunk fee is 100 (same vsize).
    const prioritised: Relatives = {
      chunk: 0,
      parents: [],
      children: [B],
      chunks: [{ fee: 100, vsize: 100, rate: 1, txs: [A] }],
      txs: [
        { txid: A, chunk: 0, fee: 1000, vsize: 100, block: 2, parents: [] },
        { txid: B, chunk: 0, fee: 100, vsize: 100, block: 2, parents: [A] },
      ],
    };
    expect(computeBump(analyzeCluster(prioritised, A), 5, "cpfp", 100)).toStrictEqual({
      status: "incomplete",
      reason: "delta",
    });

    // Chunk counts a brand-new member not yet in `txs` (both fee and vsize exceed sum of known members).
    const pending: Relatives = {
      chunk: 0,
      parents: [],
      children: [B],
      chunks: [{ fee: 500, vsize: 250, rate: 2, txs: [A] }],
      txs: [
        { txid: A, chunk: 0, fee: 100, vsize: 100, block: 2, parents: [] },
        { txid: B, chunk: 0, fee: 100, vsize: 100, block: 2, parents: [A] },
      ],
    };
    expect(computeBump(analyzeCluster(pending, A), 5, "cpfp", 100)).toStrictEqual({
      status: "incomplete",
      reason: "missing",
    });

    // Chunk counts a brand-new zero-fee member not yet in `txs` (vsize exceeds sum even when fees match).
    const pendingZeroFee: Relatives = {
      chunk: 0,
      parents: [],
      children: [B],
      chunks: [{ fee: 100, vsize: 200, rate: 0.5, txs: [A] }],
      txs: [
        { txid: A, chunk: 0, fee: 100, vsize: 100, block: 2, parents: [] },
        { txid: B, chunk: 0, fee: 100, vsize: 100, block: 2, parents: [A] },
      ],
    };
    expect(computeBump(analyzeCluster(pendingZeroFee, A), 5, "cpfp", 100)).toStrictEqual({
      status: "incomplete",
      reason: "missing",
    });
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
      reason: "missing",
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
  it("parses the fees topic, rounds four-digit rates numerically, and parses strict decimals", () => {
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
      { id: "low", label: "1 hour", rate: 2.1 },
    ]);
    expect(clusterFeesTopic.parse({ type: "unavailable" })).toBeNull();
    expect(clusterFeesTopic.parse({ type: "fees", levels: [] })).toBeUndefined();

    // Four-digit rates stay numeric (never NaN from digit-group spaces).
    expect(roundFeeRateUp(1234.5)).toBe(1235);
    expect(roundFeeRateUp(12.34)).toBe(12.4);
    expect(roundFeeRateUp(1.231)).toBe(1.24);
    expect(suggestedRate(2, { high: 1500, medium: 1200, low: 1000 })).toBe(1500);
    expect(suggestedRate(10, parsed)).toBe(15);

    // Decimal parser accepts comma decimals and rejects hex / scientific notation.
    expect(parseDecimalRate("1,5")).toBe(1.5);
    expect(parseDecimalRate("12.34")).toBe(12.34);
    expect(Number.isNaN(parseDecimalRate("0x10"))).toBe(true);
    expect(Number.isNaN(parseDecimalRate("1e3"))).toBe(true);
  });
});
