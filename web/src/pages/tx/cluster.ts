// Pure cluster-mempool model for the transaction page: DAG analysis, topological layering,
// feerate diagram geometry, and cluster-aware CPFP / RBF bump math. Zero DOM and zero I/O.
import type { Topic } from "../../lib/live";
import type { Relatives } from "./state";

/** rbitcoin's default cluster limit (`limitclustercount`): graphs above this cap fall back to the list. */
export const MAX_DAG_NODES = 64;
/** Estimated RBF relay increment, sat/vB (matching rbitcoin's 0.1 sat/vB minimum relay feerate). */
export const MIN_RELAY_RATE = 0.1;
/** Bounds for a custom CPFP child transaction size, vB. */
export const MIN_CHILD_VSIZE = 50;
export const MAX_CHILD_VSIZE = 100_000;
/** BIP 431 (TRUC / version 3) maximum child virtual size, sigop-adjusted vB. */
export const TRUC_MAX_CHILD_VSIZE = 1_000;
/** Highest target rate accepted by the bump calculator, sat/vB (keeps integer math safe). */
export const MAX_TARGET_RATE = 100_000;

/** Integer ceiling of `(rateKvb * vsize) / 1000`, avoiding binary float drift (e.g. `1.1 * 100`). */
const ceilFee = (rateKvb: number, vsize: number): number =>
  Math.floor((rateKvb * vsize + 999) / 1000);

/** Converts a known server rate (already sat/kvB ÷ 1000) to integer sat/kvB. */
const toKvb = (rate: number): number => Math.round(rate * 1000);

/** Converts a user target rate (sat/vB) to integer sat/kvB, never rounding a sub-kvB tail downward. */
const targetToKvb = (rate: number): number => Math.ceil(rate * 1000 - 1e-9);

/**
 * Rounds a fee rate (sat/vB) up to the display precision used by {@link formatFeeRateUp}, keeping
 * the result numeric so four-digit rates never break on digit-group spaces.
 */
export function roundFeeRateUp(rate: number): number {
  if (!Number.isFinite(rate) || rate <= 0) return 0;
  if (rate < 10) return Math.ceil(rate * 100 - 1e-9) / 100;
  if (rate < 100) return Math.ceil(rate * 10 - 1e-9) / 10;
  return Math.ceil(rate - 1e-9);
}

/**
 * Parses a plain decimal fee rate string (accepting `.` or `,` as decimal separator, rejecting
 * hex/scientific forms like `0x10` or `1e3`).
 */
export function parseDecimalRate(raw: string): number {
  const s = raw.trim();
  if (!/^\d+(?:[.,]\d+)?$/.test(s)) return Number.NaN;
  const n = Number(s.replace(",", "."));
  return Number.isFinite(n) ? n : Number.NaN;
}

/** Standard single-input, single-output child presets for CPFP. */
export const CHILD_PRESETS = [
  { label: "111 vB", hint: "P2TR", vsize: 111 },
  { label: "141 vB", hint: "P2WPKH", vsize: 141 },
] as const;

export type NodeRelation = "this" | "parent" | "child" | "ancestor" | "descendant" | "related";

export interface ClusterNode {
  txid: string;
  chunk: number;
  fee: number | null;
  vsize: number | null;
  /** Own fee rate in sat/vB when fee and vsize are known. */
  ownRate: number | null;
  /** Effective (chunk) fee rate in sat/vB. */
  chunkRate: number;
  block: number | null;
  parents: string[];
  children: string[];
  relation: NodeRelation;
  /** Position in mining order (0-based across the cluster). */
  order: number;
}

export interface ClusterChunk {
  index: number;
  fee: number;
  vsize: number;
  /** Chunk fee rate in sat/vB. */
  rate: number;
  txs: string[];
  /** Projected block index (0 = next block), or null if unplaced. */
  block: number | null;
  hasSelf: boolean;
  /** True when the chunk's node fee disagrees with its known members' base fees (e.g. fee delta). */
  hasFeeDelta: boolean;
  /** True when chunk vsize exceeds known members (an unseen member not yet in the tracker). */
  hasPendingMember: boolean;
}

export interface ClusterAnalysis {
  selfTxid: string;
  selfChunk: number;
  nodes: ClusterNode[];
  byId: ReadonlyMap<string, ClusterNode>;
  chunks: ClusterChunk[];
  edges: readonly [string, string][];
  ancestors: ReadonlySet<string>;
  descendants: ReadonlySet<string>;
  totalFee: number;
  totalVsize: number;
  /** True when any cluster member is missing its tracker record (fee/vsize null or absent). */
  hasIncompleteMember: boolean;
}

/** Collects all reachable txids from `start` following `next`, excluding `start` itself. */
function traverse(start: string, next: (id: string) => readonly string[]): Set<string> {
  const seen = new Set<string>();
  const stack = [...next(start)];
  while (stack.length > 0) {
    const id = stack.pop();
    if (id === undefined || id === start || seen.has(id)) continue;
    seen.add(id);
    for (const n of next(id)) {
      if (n !== start && !seen.has(n)) stack.push(n);
    }
  }
  return seen;
}

/**
 * Turns a `/app/tx/:txid/relatives` response into a structured cluster graph with chunks,
 * edges, and each transaction's ancestry relative to `selfTxid`.
 */
export function analyzeCluster(r: Relatives, selfTxid: string): ClusterAnalysis {
  const memberSet = new Set(r.txs.map((t) => t.txid));
  const parentsMap = new Map<string, string[]>();
  const childrenMap = new Map<string, string[]>();
  for (const t of r.txs) {
    parentsMap.set(t.txid, []);
    childrenMap.set(t.txid, []);
  }
  const edges: [string, string][] = [];
  const seenEdge = new Set<string>();
  for (const t of r.txs) {
    for (const p of t.parents) {
      if (p === t.txid || !memberSet.has(p)) continue;
      const key = `${p}:${t.txid}`;
      if (seenEdge.has(key)) continue;
      seenEdge.add(key);
      parentsMap.get(t.txid)?.push(p);
      childrenMap.get(p)?.push(t.txid);
      edges.push([p, t.txid]);
    }
  }

  const ancestors = traverse(selfTxid, (id) => parentsMap.get(id) ?? []);
  const descendants = traverse(selfTxid, (id) => childrenMap.get(id) ?? []);
  const directParents = new Set(parentsMap.get(selfTxid));
  const directChildren = new Set(childrenMap.get(selfTxid));

  const relationOf = (txid: string): NodeRelation => {
    if (txid === selfTxid) return "this";
    if (directParents.has(txid)) return "parent";
    if (directChildren.has(txid)) return "child";
    if (ancestors.has(txid)) return "ancestor";
    if (descendants.has(txid)) return "descendant";
    return "related";
  };

  const nodes: ClusterNode[] = r.txs.map((t, order) => {
    const chunk = r.chunks[t.chunk];
    const ownRate = t.fee !== null && t.vsize !== null && t.vsize > 0 ? t.fee / t.vsize : null;
    return {
      txid: t.txid,
      chunk: t.chunk,
      fee: t.fee,
      vsize: t.vsize,
      ownRate,
      chunkRate: chunk?.rate ?? 0,
      block: t.block,
      parents: parentsMap.get(t.txid) ?? [],
      children: childrenMap.get(t.txid) ?? [],
      relation: relationOf(t.txid),
      order,
    };
  });

  const byId = new Map(nodes.map((n) => [n.txid, n]));
  const chunks: ClusterChunk[] = r.chunks.map((c, index) => {
    let block: number | null = null;
    let baseFeeSum = 0;
    let baseVsizeSum = 0;
    let allKnown = true;
    for (const id of c.txs) {
      const m = byId.get(id);
      if (!m || m.fee === null || m.vsize === null) {
        allKnown = false;
      } else {
        baseFeeSum += m.fee;
        baseVsizeSum += m.vsize;
      }
      const b = m?.block ?? null;
      if (b !== null && (block === null || b < block)) block = b;
    }
    // A chunk's sigop-adjusted vsize can never exceed the sum of its known members' vsizes due
    // to rounding (ceil(sum/4) <= sum(ceil/4)), so excess chunk vsize means an unseen member.
    const hasPendingMember = allKnown && c.vsize > baseVsizeSum;
    return {
      index,
      fee: c.fee,
      vsize: c.vsize,
      rate: c.rate,
      txs: c.txs,
      block,
      hasSelf: index === r.chunk,
      hasPendingMember,
      hasFeeDelta: allKnown && !hasPendingMember && baseFeeSum !== c.fee,
    };
  });

  const totalFee = chunks.reduce((sum, c) => sum + c.fee, 0);
  const totalVsize = chunks.reduce((sum, c) => sum + c.vsize, 0);
  const hasIncompleteMember =
    nodes.some((n) => n.fee === null || n.vsize === null) ||
    chunks.some((c) => c.txs.some((id) => !byId.has(id)));

  return {
    selfTxid,
    selfChunk: r.chunk,
    nodes,
    byId,
    chunks,
    edges,
    ancestors,
    descendants,
    totalFee,
    totalVsize,
    hasIncompleteMember,
  };
}

// ---- Layered DAG ordering -----------------------------------------------------------------------

export interface DagEdge {
  from: string;
  to: string;
  /** True when both endpoints belong to `self`, its ancestors, or its descendants. */
  onSelfPath: boolean;
}

export type DagLayout =
  | {
      capped: false;
      /** Nodes grouped by topological layer (parents strictly above children), crossing-reduced. */
      layers: ClusterNode[][];
      edges: DagEdge[];
    }
  | {
      capped: true;
      count: number;
    };

/**
 * Orders the cluster DAG into top-to-bottom layers (parents strictly above children) with a
 * two-pass barycenter sweep to keep edges tidy. Any malformed cycle is broken cleanly.
 */
export function layoutClusterDag(analysis: ClusterAnalysis): DagLayout {
  if (analysis.nodes.length > MAX_DAG_NODES) {
    return { capped: true, count: analysis.nodes.length };
  }

  // Kahn's topological longest-path layering: every parent sits strictly above its children.
  const inDegree = new Map<string, number>();
  const depth = new Map<string, number>();
  for (const n of analysis.nodes) {
    inDegree.set(n.txid, n.parents.length);
    depth.set(n.txid, 0);
  }
  const queue: string[] = [];
  for (const n of analysis.nodes) {
    if (n.parents.length === 0) queue.push(n.txid);
  }
  let head = 0;
  while (head < queue.length) {
    const id = queue[head++];
    if (id === undefined) break;
    const d = depth.get(id) ?? 0;
    for (const child of analysis.byId.get(id)?.children ?? []) {
      if ((depth.get(child) ?? 0) < d + 1) depth.set(child, d + 1);
      const nextDeg = (inDegree.get(child) ?? 1) - 1;
      inDegree.set(child, nextDeg);
      if (nextDeg === 0) queue.push(child);
    }
  }

  let maxLayer = 0;
  for (const d of depth.values()) {
    if (d > maxLayer) maxLayer = d;
  }
  const layers: ClusterNode[][] = Array.from({ length: maxLayer + 1 }, () => []);
  for (const n of analysis.nodes) {
    layers[depth.get(n.txid) ?? 0]?.push(n);
  }

  // Initial sort within each layer: chunk order, then mining order.
  for (const row of layers) {
    row.sort((a, b) => a.chunk - b.chunk || a.order - b.order);
  }

  // Two barycenter sweeps to reduce crossings on multi-layer clusters.
  const posInLayer = () => {
    const pos = new Map<string, number>();
    for (const row of layers) {
      row.forEach((n, i) => pos.set(n.txid, i));
    }
    return pos;
  };
  const orderByNeighbors = (row: ClusterNode[], neighbors: (n: ClusterNode) => string[]) => {
    const pos = posInLayer();
    const score = (n: ClusterNode) => {
      const nb = neighbors(n)
        .map((id) => pos.get(id))
        .filter((x): x is number => x !== undefined);
      return nb.length === 0 ? (pos.get(n.txid) ?? 0) : nb.reduce((s, x) => s + x, 0) / nb.length;
    };
    const scores = new Map(row.map((n) => [n.txid, score(n)]));
    row.sort(
      (a, b) =>
        (scores.get(a.txid) ?? 0) - (scores.get(b.txid) ?? 0) ||
        a.chunk - b.chunk ||
        a.order - b.order,
    );
  };
  for (let pass = 0; pass < 2; pass++) {
    for (let l = 1; l < layers.length; l++) {
      const row = layers[l];
      if (row) orderByNeighbors(row, (n) => n.parents);
    }
    for (let l = layers.length - 2; l >= 0; l--) {
      const row = layers[l];
      if (row) orderByNeighbors(row, (n) => n.children);
    }
  }

  const onPath = (id: string) =>
    id === analysis.selfTxid || analysis.ancestors.has(id) || analysis.descendants.has(id);

  const edges: DagEdge[] = analysis.edges.map(([from, to]) => ({
    from,
    to,
    onSelfPath: onPath(from) && onPath(to),
  }));

  return { capped: false, layers, edges };
}

/**
 * Builds an SVG path connecting a parent card's bottom edge to a child card's top edge.
 * When any intermediate card lies across the vertical corridor (a skip-layer edge), routes a
 * rounded bypass rail through the empty horizontal gaps above and below the intervening layers
 * and outside every card overlapping the edge's vertical span, ending with a vertical approach
 * into the child card so the arrowhead stays upright and zero points cross any card.
 */
export function routeEdgePath(
  from: { left: number; right: number; bottom: number },
  to: { left: number; right: number; top: number },
  others: readonly { left: number; right: number; top: number; bottom: number }[],
  lane = 0,
): { d: string; maxX: number; routed: boolean } {
  const x1 = (from.left + from.right) / 2;
  const y1 = from.bottom;
  const x2 = (to.left + to.right) / 2;
  const y2 = to.top;
  const f = (n: number) => n.toFixed(1);

  const minX = Math.min(x1, x2) - 8;
  const maxCorridorX = Math.max(x1, x2) + 8;
  const intervening: { left: number; right: number; top: number; bottom: number }[] = [];
  let hasBlocker = false;
  for (const card of others) {
    // Only cards lying strictly between `from`'s layer and `to`'s layer are intervening; a taller
    // sibling in `from`'s or `to`'s own row is handled via the channel bounds below.
    if (card.top < y1 - 1 || card.bottom > y2 + 1) continue;
    intervening.push(card);
    if (card.right > minX && card.left < maxCorridorX) {
      hasBlocker = true;
    }
  }

  if (hasBlocker) {
    let maxRight = Math.max(x1, x2);
    let interveningTop = Infinity;
    let interveningBottom = -Infinity;
    for (const card of intervening) {
      if (card.right > maxRight) maxRight = card.right;
      if (card.top < interveningTop) interveningTop = card.top;
      if (card.bottom > interveningBottom) interveningBottom = card.bottom;
    }
    // Keep horizontal segments strictly inside the empty gaps between layers, even if another
    // card in `from`'s or `to`'s own row is taller than `from` or `to`.
    let channelTopFloor = y1;
    let channelBottomCeil = y2;
    for (const card of others) {
      if (card.bottom <= interveningTop && card.bottom > channelTopFloor) {
        channelTopFloor = card.bottom;
      }
      if (card.top >= interveningBottom && card.top < channelBottomCeil) {
        channelBottomCeil = card.top;
      }
    }

    const railX = maxRight + 20 + lane * 8;
    const baseLeaveY = Math.max(
      y1,
      Math.min(interveningTop, (channelTopFloor + interveningTop) / 2),
    );
    const baseArriveY = Math.min(
      y2,
      Math.max(interveningBottom, (interveningBottom + channelBottomCeil) / 2),
    );
    const stagger = lane === 0 ? 0 : (lane % 2 === 1 ? 1 : -1) * Math.ceil(lane / 2) * 3;
    const leaveY = Math.max(
      channelTopFloor + Math.min(4, (interveningTop - channelTopFloor) / 2),
      Math.min(
        interveningTop - Math.min(4, (interveningTop - channelTopFloor) / 2),
        baseLeaveY + stagger,
      ),
    );
    const arriveY = Math.max(
      interveningBottom + Math.min(4, (channelBottomCeil - interveningBottom) / 2),
      Math.min(
        Math.min(channelBottomCeil, y2 - 4) -
          Math.min(2, Math.max(0, channelBottomCeil - interveningBottom) / 4),
        baseArriveY + stagger,
      ),
    );
    const spanY = Math.max(0, arriveY - leaveY);
    const rTop = Math.max(
      0,
      Math.min(8, leaveY - channelTopFloor, interveningTop - leaveY, (railX - x1) / 2, spanY / 4),
    );
    // Reserve at least 4 px below the final turn so `L x2,y2` enters the child vertically (90°).
    const rBot = Math.max(
      0,
      Math.min(8, arriveY - interveningBottom, y2 - arriveY - 4, (railX - x2) / 2, spanY / 4),
    );
    const d = [
      `M${f(x1)},${f(y1)}`,
      `L${f(x1)},${f(leaveY - rTop)}`,
      `Q${f(x1)},${f(leaveY)} ${f(x1 + rTop)},${f(leaveY)}`,
      `L${f(railX - rTop)},${f(leaveY)}`,
      `Q${f(railX)},${f(leaveY)} ${f(railX)},${f(leaveY + rTop)}`,
      `L${f(railX)},${f(arriveY - rBot)}`,
      `Q${f(railX)},${f(arriveY)} ${f(railX - rBot)},${f(arriveY)}`,
      `L${f(x2 + rBot)},${f(arriveY)}`,
      `Q${f(x2)},${f(arriveY)} ${f(x2)},${f(arriveY + rBot)}`,
      `L${f(x2)},${f(y2)}`,
    ].join(" ");
    return { d, maxX: railX + 4, routed: true };
  }

  const dy = Math.max(16, Math.abs(y2 - y1) * 0.5);
  return {
    d: `M${f(x1)},${f(y1)} C${f(x1)},${f(y1 + dy)} ${f(x2)},${f(y2 - dy)} ${f(x2)},${f(y2)}`,
    maxX: Math.max(x1, x2) + 4,
    routed: false,
  };
}

// ---- Feerate diagram ----------------------------------------------------------------------------

export interface DiagramSegment {
  chunk: number;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  rate: number;
  fee: number;
  vsize: number;
  hasSelf: boolean;
}

export interface DiagramInnerStep {
  chunk: number;
  points: readonly { x: number; y: number }[];
}

export interface FeerateDiagram {
  segments: DiagramSegment[];
  /** Per-tx inner polylines for multi-tx chunks, showing how a child lifts a low-fee parent. */
  inner: DiagramInnerStep[];
  totalVsize: number;
  totalFee: number;
}

/**
 * Builds the cluster's cumulative feerate diagram: cumulative vsize (X) vs cumulative fee (Y),
 * one segment per chunk in mining order (slope = chunk fee rate). Multi-tx chunks also record
 * their member-by-member polyline inside the chunk chord when every member's fee and vsize are known
 * and no node fee delta distorts the chunk's base fees.
 */
export function buildFeerateDiagram(analysis: ClusterAnalysis): FeerateDiagram {
  const segments: DiagramSegment[] = [];
  const inner: DiagramInnerStep[] = [];
  let x = 0;
  let y = 0;
  for (const c of analysis.chunks) {
    const x0 = x;
    const y0 = y;
    const x1 = x0 + c.vsize;
    const y1 = y0 + c.fee;
    segments.push({
      chunk: c.index,
      x0,
      y0,
      x1,
      y1,
      rate: c.rate,
      fee: c.fee,
      vsize: c.vsize,
      hasSelf: c.hasSelf,
    });
    if (c.txs.length > 1 && !c.hasFeeDelta && !c.hasPendingMember) {
      const members = c.txs.map((id) => analysis.byId.get(id));
      const complete = members.every(
        (m): m is ClusterNode => m !== undefined && m.fee !== null && m.vsize !== null,
      );
      if (complete) {
        const sumV = members.reduce((s, m) => s + (m.vsize ?? 0), 0);
        const sumF = members.reduce((s, m) => s + (m.fee ?? 0), 0);
        // Scale member steps onto the chunk's exact span so rounding differences never break continuity.
        const pts: { x: number; y: number }[] = [{ x: x0, y: y0 }];
        let mx = 0;
        let my = 0;
        for (const m of members) {
          mx += m.vsize ?? 0;
          my += m.fee ?? 0;
          pts.push({
            x: sumV > 0 ? x0 + (mx / sumV) * c.vsize : x1,
            y: sumF > 0 ? y0 + (my / sumF) * c.fee : y1,
          });
        }
        inner.push({ chunk: c.index, points: pts });
      }
    }
    x = x1;
    y = y1;
  }
  return { segments, inner, totalVsize: x, totalFee: y };
}

// ---- Cluster-aware What-if bump calculator ------------------------------------------------------

export type BumpMode = "cpfp" | "rbf";

export type BumpResult =
  | { status: "invalid" }
  | { status: "incomplete"; reason: "missing" | "delta" }
  | { status: "unavailable"; reason: "truc_has_parent" | "truc_child_size" | "cluster_limit" }
  | {
      status: "already_met";
      currentRate: number;
      targetRate: number;
    }
  | {
      status: "ok";
      mode: "cpfp";
      targetRate: number;
      currentRate: number;
      childVsize: number;
      /** Fee the new child transaction must pay, in sats. */
      childFee: number;
      /** Fee rate of the new child transaction alone, in sat/vB. */
      childRate: number;
      /** Effective fee rate of the lifted set + child, in sat/vB. */
      resultingRate: number;
      /** Number of existing transactions lifted together with the new child. */
      liftedCount: number;
      liftedVsize: number;
      liftedFee: number;
      /** True when high-fee chunk-mates of `self` help subsidize the bump. */
      includesChunkMates: boolean;
      /** Ancestors already in chunks at or above `targetRate` (not subsidized twice). */
      alreadyLiftedCount: number;
      /** True when `self` is a v3 (TRUC) transaction with an existing child that a new child evicts. */
      trucSiblingEviction: boolean;
      /** Fee of evicted TRUC sibling(s) when `trucSiblingEviction` is true, else 0. */
      evictedSiblingFee: number;
    }
  | {
      status: "ok";
      mode: "rbf";
      targetRate: number;
      currentRate: number;
      selfVsize: number;
      /** Total fee the replacement transaction must pay, in sats. */
      replacementFee: number;
      /** Extra sats above this transaction's current fee. */
      extraFee: number;
      /** Fee rate of the replacement transaction alone, in sat/vB. */
      replacementRate: number;
      /** Effective fee rate of unlifted ancestors + replacement, in sat/vB. */
      resultingRate: number;
      /** Existing transactions (unlifted ancestors + replacement) mined together. */
      liftedCount: number;
      liftedVsize: number;
      /** Total fee of unlifted ancestors plus replacement, in sats. */
      liftedTotalFee: number;
      alreadyLiftedCount: number;
      /** Unconfirmed descendants that replacing this transaction would drop. */
      evictedDescendants: number;
      /** Combined fee of this transaction and all its evicted descendants, in sats. */
      evictedFee: number;
      /** True when outbidding the evicted set forced the fee above the target rate. */
      evictedBound: boolean;
    };

/**
 * Computes the cluster-aware fee needed to lift `analysis.selfTxid` to `targetRate` (sat/vB),
 * either by appending a child (`cpfp`) or replacing the transaction (`rbf`).
 *
 * Ancestors already in earlier chunks whose chunk rate >= `targetRate` are not subsidized again:
 * miners already select those chunks before reaching `targetRate`. For CPFP, also checks whether
 * including `self`'s existing chunk-mates (such as an existing high-fee child) lowers the required
 * child fee, taking the cheaper valid closed set.
 */
export function computeBump(
  analysis: ClusterAnalysis,
  targetRate: number,
  mode: BumpMode,
  childVsize = 141,
  selfVersion?: number,
): BumpResult {
  if (analysis.hasIncompleteMember) {
    return { status: "incomplete", reason: "missing" };
  }
  if (mode === "cpfp" && selfVersion === 3 && analysis.ancestors.size > 0) {
    return { status: "unavailable", reason: "truc_has_parent" };
  }
  if (!Number.isFinite(targetRate) || targetRate <= 0 || targetRate > MAX_TARGET_RATE) {
    return { status: "invalid" };
  }
  const targetKvb = targetToKvb(targetRate);
  if (targetKvb <= 0) return { status: "invalid" };
  const self = analysis.byId.get(analysis.selfTxid);
  const selfChunk = analysis.chunks[analysis.selfChunk];
  if (!self || !selfChunk) return { status: "incomplete", reason: "missing" };

  if (mode === "cpfp") {
    if (!Number.isSafeInteger(childVsize) || childVsize < MIN_CHILD_VSIZE) {
      return { status: "invalid" };
    }
    if (selfVersion === 3 && childVsize > TRUC_MAX_CHILD_VSIZE) {
      return { status: "unavailable", reason: "truc_child_size" };
    }
    if (childVsize > MAX_CHILD_VSIZE) {
      return { status: "invalid" };
    }
  }

  if (toKvb(selfChunk.rate) >= targetKvb) {
    return { status: "already_met", currentRate: selfChunk.rate, targetRate };
  }

  const chunkKvbOf = (n: ClusterNode) => toKvb(analysis.chunks[n.chunk]?.rate ?? 0);
  const chunkIncomplete = (n: ClusterNode): "missing" | "delta" | null => {
    const ch = analysis.chunks[n.chunk];
    if (ch?.hasPendingMember) return "missing";
    if (ch?.hasFeeDelta) return "delta";
    return null;
  };

  if (mode === "cpfp") {
    // TRUC (BIP 431, version 3) allows at most one unconfirmed child: adding a second child
    // evicts the existing one rather than stacking fees with it (so cluster count does not grow).
    const trucSiblingEviction = selfVersion === 3 && analysis.descendants.size > 0;
    if (!trucSiblingEviction && analysis.nodes.length >= MAX_DAG_NODES) {
      return { status: "unavailable", reason: "cluster_limit" };
    }
    const ancestorsClosure = (seeds: readonly string[]): Set<string> => {
      const closed = new Set(seeds);
      const stack = [...seeds];
      while (stack.length > 0) {
        const id = stack.pop();
        if (id === undefined) continue;
        for (const p of analysis.byId.get(id)?.parents ?? []) {
          if (!closed.has(p)) {
            closed.add(p);
            stack.push(p);
          }
        }
      }
      return closed;
    };

    const evaluateSet = (
      seeds: readonly string[],
      includesChunkMates: boolean,
    ):
      | { ok: false; reason: "missing" | "delta" }
      | {
          ok: true;
          childFee: number;
          liftedCount: number;
          liftedVsize: number;
          liftedFee: number;
          alreadyLiftedCount: number;
          includesChunkMates: boolean;
        } => {
      const closed = ancestorsClosure(seeds);
      const lifted: ClusterNode[] = [];
      let alreadyLiftedCount = 0;
      for (const id of closed) {
        const n = analysis.byId.get(id);
        if (!n) return { ok: false, reason: "missing" };
        if (!seeds.includes(id) && chunkKvbOf(n) >= targetKvb) {
          alreadyLiftedCount++;
        } else {
          lifted.push(n);
        }
      }
      let liftedFee = 0;
      let liftedVsize = 0;
      for (const n of lifted) {
        if (n.fee === null || n.vsize === null) return { ok: false, reason: "missing" };
        const bad = chunkIncomplete(n);
        if (bad) return { ok: false, reason: bad };
        liftedFee += n.fee;
        liftedVsize += n.vsize;
      }
      const totalVsize = liftedVsize + childVsize;
      const childFee = Math.max(
        ceilFee(targetKvb, totalVsize) - liftedFee,
        ceilFee(targetKvb, childVsize),
      );
      return {
        ok: true,
        childFee,
        liftedCount: lifted.length,
        liftedVsize,
        liftedFee,
        alreadyLiftedCount,
        includesChunkMates,
      };
    };

    const selfOnly = evaluateSet([analysis.selfTxid], false);
    if (!selfOnly.ok) return { status: "incomplete", reason: selfOnly.reason };

    let best = selfOnly;
    let evictedSiblingFee = 0;
    if (trucSiblingEviction) {
      let evictedSiblingVsize = 0;
      for (const id of analysis.descendants) {
        const d = analysis.byId.get(id);
        if (!d || d.fee === null || d.vsize === null || d.vsize <= 0) {
          return { status: "incomplete", reason: "missing" };
        }
        const bad = chunkIncomplete(d);
        if (bad) return { status: "incomplete", reason: bad };
        evictedSiblingFee += d.fee;
        evictedSiblingVsize += d.vsize;
      }
      const minInc = Math.max(1, ceilFee(toKvb(MIN_RELAY_RATE), childVsize));
      // rbitcoin's replacement policy requires both higher absolute fee + incremental relay fee
      // and a strictly higher feerate than the evicted sibling: floor(fee * childVsize / vsize) + 1.
      const strictRateFloor = Number(
        (BigInt(evictedSiblingFee) * BigInt(childVsize)) / BigInt(evictedSiblingVsize) + 1n,
      );
      best = {
        ...selfOnly,
        childFee: Math.max(selfOnly.childFee, evictedSiblingFee + minInc, strictRateFloor),
      };
    } else if (selfChunk.txs.length > 1) {
      const withChunk = evaluateSet(selfChunk.txs, true);
      if (withChunk.ok && withChunk.childFee < best.childFee) {
        best = withChunk;
      }
    }

    const totalVsize = best.liftedVsize + childVsize;
    return {
      status: "ok",
      mode: "cpfp",
      targetRate,
      currentRate: selfChunk.rate,
      childVsize,
      childFee: best.childFee,
      childRate: best.childFee / childVsize,
      resultingRate: (best.liftedFee + best.childFee) / totalVsize,
      liftedCount: best.liftedCount,
      liftedVsize: best.liftedVsize,
      liftedFee: best.liftedFee,
      includesChunkMates: best.includesChunkMates,
      alreadyLiftedCount: best.alreadyLiftedCount,
      trucSiblingEviction,
      evictedSiblingFee,
    };
  }

  // RBF mode: replace this transaction at its own virtual size.
  if (self.fee === null || self.vsize === null || self.vsize === 0) {
    return { status: "incomplete", reason: "missing" };
  }
  const selfBad = chunkIncomplete(self);
  if (selfBad) {
    return { status: "incomplete", reason: selfBad };
  }
  const liftedAncestors: ClusterNode[] = [];
  let alreadyLiftedCount = 0;
  for (const id of analysis.ancestors) {
    const n = analysis.byId.get(id);
    if (!n) return { status: "incomplete", reason: "missing" };
    if (chunkKvbOf(n) >= targetKvb) {
      alreadyLiftedCount++;
    } else {
      liftedAncestors.push(n);
    }
  }
  let ancFee = 0;
  let ancVsize = 0;
  for (const n of liftedAncestors) {
    if (n.fee === null || n.vsize === null) return { status: "incomplete", reason: "missing" };
    const bad = chunkIncomplete(n);
    if (bad) return { status: "incomplete", reason: bad };
    ancFee += n.fee;
    ancVsize += n.vsize;
  }
  let descendantsFee = 0;
  for (const id of analysis.descendants) {
    const d = analysis.byId.get(id);
    if (!d || d.fee === null) return { status: "incomplete", reason: "missing" };
    const bad = chunkIncomplete(d);
    if (bad) return { status: "incomplete", reason: bad };
    descendantsFee += d.fee;
  }

  const liftedVsize = ancVsize + self.vsize;
  const rateFee = Math.max(
    ceilFee(targetKvb, liftedVsize) - ancFee,
    ceilFee(targetKvb, self.vsize),
  );
  const evictedFee = self.fee + descendantsFee;
  const minIncrement = Math.max(1, ceilFee(toKvb(MIN_RELAY_RATE), self.vsize));
  const rbfMinFee = evictedFee + minIncrement;
  const replacementFee = Math.max(rateFee, rbfMinFee);
  const liftedTotalFee = ancFee + replacementFee;
  return {
    status: "ok",
    mode: "rbf",
    targetRate,
    currentRate: selfChunk.rate,
    selfVsize: self.vsize,
    replacementFee,
    extraFee: Math.max(0, replacementFee - self.fee),
    replacementRate: replacementFee / self.vsize,
    resultingRate: liftedTotalFee / liftedVsize,
    liftedCount: liftedAncestors.length + 1,
    liftedVsize,
    liftedTotalFee,
    alreadyLiftedCount,
    evictedDescendants: analysis.descendants.size,
    evictedFee,
    evictedBound: rbfMinFee > rateFee,
  };
}

/**
 * The dashed target chord overlaid on the feerate diagram for an active bump: starts after the
 * last chunk already at or above `targetRate`, and shows the bumped chunk's steeper slope.
 */
export function bumpOverlay(
  diagram: FeerateDiagram,
  bump: BumpResult,
): { x0: number; y0: number; x1: number; y1: number } | undefined {
  if (bump.status !== "ok") return undefined;
  const targetKvb = targetToKvb(bump.targetRate);
  let x0 = 0;
  let y0 = 0;
  for (const s of diagram.segments) {
    if (toKvb(s.rate) >= targetKvb) {
      x0 = s.x1;
      y0 = s.y1;
    } else {
      break;
    }
  }
  const dx = bump.mode === "cpfp" ? bump.liftedVsize + bump.childVsize : bump.liftedVsize;
  const dy = bump.mode === "cpfp" ? bump.liftedFee + bump.childFee : bump.liftedTotalFee;
  return { x0, y0, x1: x0 + dx, y1: y0 + dy };
}

// ---- Live fee targets (local parser so the transaction route shares no chunk with HomePage) -----

export interface FeeTargets {
  high: number;
  medium: number;
  low: number;
}

const isCount = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;

/** Subscribes to the server's `fees` topic for live Next-block / 30-min / 1-hour targets. */
export const clusterFeesTopic: Topic<FeeTargets | null> = {
  name: "fees",
  parse(m) {
    if (m["type"] === "unavailable") return null;
    if (m["type"] !== "fees" || !Array.isArray(m["levels"])) return undefined;
    const found = new Map<string, number>();
    for (const item of m["levels"] as unknown[]) {
      if (typeof item !== "object" || item === null) return undefined;
      const { name, rate } = item as Record<string, unknown>;
      if (typeof name !== "string" || !isCount(rate)) return undefined;
      found.set(name, rate / 1000);
    }
    const high = found.get("high");
    const medium = found.get("medium");
    const low = found.get("low");
    if (high === undefined || medium === undefined || low === undefined) return undefined;
    return { high, medium, low };
  },
};

export type PresetId = "high" | "medium" | "low";

export interface TargetPreset {
  id: PresetId;
  label: string;
  rate: number;
}

/** Stable preset order so the DOM buttons keep their identity and focus across live fee updates. */
export const PRESET_IDS: readonly PresetId[] = ["high", "medium", "low"];

/**
 * Target rate presets for the bump calculator, fastest first. All three levels stay present while
 * fee recommendations are available so rate convergence never removes a focused or selected button.
 */
export function targetPresets(fees: FeeTargets | null | undefined): TargetPreset[] {
  if (!fees) return [];
  const raw: TargetPreset[] = [
    { id: "high", label: "Next block", rate: fees.high },
    { id: "medium", label: "30 min", rate: fees.medium },
    { id: "low", label: "1 hour", rate: fees.low },
  ];
  return raw.filter((p) => p.rate > 0);
}

/** A sensible default custom rate above the transaction's current chunk rate, sat/vB. */
export function suggestedRate(currentRate: number, fees: FeeTargets | null | undefined): number {
  if (fees && fees.high > currentRate) {
    return roundFeeRateUp(fees.high);
  }
  if (currentRate < 1) return Math.ceil((currentRate + 0.5) * 10) / 10;
  if (currentRate < 10) return Math.ceil(currentRate * 1.5);
  return Math.ceil((currentRate * 1.25) / 5) * 5;
}
