// Interactive cluster-mempool panel on unconfirmed transactions: dependency DAG grouped by
// mining chunk, cumulative feerate diagram, and cluster-aware CPFP / RBF bump estimator.
import { createEffect, createMemo, createSignal, For, Match, Show, Switch } from "solid-js";
import { Sats } from "../../components/Amount";
import { FeeRate } from "../../components/FeeRate";
import { Link } from "../../components/Link";
import { More } from "../../components/More";
import { SectionHeader } from "../../components/SectionHeader";
import {
  feeColor,
  formatFeeRate,
  formatFeeRateUp,
  formatSats,
  formatSize,
  groupDigits,
} from "../../lib/format";
import { useTopic } from "../../lib/live";
import { paths } from "../../lib/network";
import {
  analyzeCluster,
  buildFeerateDiagram,
  type BumpMode,
  bumpOverlay,
  CHILD_PRESETS,
  clusterFeesTopic,
  type ClusterNode,
  computeBump,
  type FeeTargets,
  layoutClusterDag,
  MAX_CHILD_VSIZE,
  MAX_DAG_NODES,
  MAX_TARGET_RATE,
  MIN_CHILD_VSIZE,
  MIN_RELAY_RATE,
  type NodeRelation,
  parseDecimalRate,
  PRESET_IDS,
  type PresetId,
  roundFeeRateUp,
  routeEdgePath,
  suggestedRate,
  targetPresets,
  TRUC_MAX_CHILD_VSIZE,
} from "./cluster";
import type { Relatives } from "./state";
import "./Cluster.css";

const RELATION_LABEL: Record<NodeRelation, string> = {
  this: "This tx",
  parent: "Parent",
  child: "Child",
  ancestor: "Ancestor",
  descendant: "Descendant",
  related: "Related",
};

const plural = (n: number, one: string, many = `${one}s`) =>
  `${groupDigits(n)} ${n === 1 ? one : many}`;

/** Shortened txid that fits inside a compact DAG card while keeping both ends legible. */
const shortId = (txid: string) => `${txid.slice(0, 6)}…${txid.slice(-6)}`;

/** Compact satoshi tick label for the feerate diagram's Y axis only. */
function compactSats(sats: number): string {
  if (sats === 0) return "0";
  if (sats < 1000) return String(Math.round(sats));
  if (sats < 1_000_000) {
    const k = sats / 1000;
    return `${k >= 100 ? Math.round(k) : Number(k.toFixed(1))}k`;
  }
  const m = sats / 1_000_000;
  return `${m >= 100 ? Math.round(m) : Number(m.toFixed(2))}M`;
}

function blockLabel(block: number | null, totalBlocks: number): string {
  if (block === null) return "Unplaced";
  if (block === 0) return "Next block";
  if (totalBlocks > 1 && block >= totalBlocks - 1) return `${groupDigits(totalBlocks - 1)}+ blocks`;
  return `~${groupDigits(block + 1)} blocks`;
}

interface MeasuredEdge {
  from: string;
  to: string;
  d: string;
  onSelfPath: boolean;
  fromChunk: number;
  toChunk: number;
}

/**
 * Full-width Cluster panel shown on unconfirmed transactions belonging to a multi-transaction
 * cluster. Subscribes to the live `fees` topic only while mounted so single-transaction and
 * confirmed pages carry zero extra topic traffic.
 */
export function Cluster(props: {
  relatives: Relatives;
  txid: string;
  blocks: number;
  version?: number;
}) {
  const analysis = createMemo(() => analyzeCluster(props.relatives, props.txid));
  const dag = createMemo(() => layoutClusterDag(analysis()));
  const dagLayout = () => {
    const d = dag();
    return d.capped ? undefined : d;
  };
  const diagram = createMemo(() => buildFeerateDiagram(analysis()));
  // Stable primitive keys so periodic /relatives refreshes update cards and buttons in place
  // without recreating DOM nodes or dropping keyboard focus.
  const chunkCount = createMemo(() => analysis().chunks.length);
  const chunkIndices = createMemo(() => Array.from({ length: chunkCount() }, (_, i) => i));
  const layerCount = createMemo(() => dagLayout()?.layers.length ?? 0);
  const layerIndices = createMemo(() => Array.from({ length: layerCount() }, (_, i) => i));
  const layerTxids = (layerIdx: number) => (dagLayout()?.layers[layerIdx] ?? []).map((n) => n.txid);

  // Live fee targets for the bump estimator; keep the last snapshot across a brief reconnect.
  const [fees, setFees] = createSignal<FeeTargets | null | undefined>();
  useTopic(clusterFeesTopic, {
    message: (m) => setFees(m),
    resync: () => {
      // Each fees message is the whole state: the snapshot after a reconnect replaces it.
    },
  });

  // Clear pinned/hovered chunk indices if the cluster shrinks past them, so a stale pin can
  // neither dim the panel nor re-activate later if the cluster grows again. Track card hover and
  // focus by txid so chunk reassignment on refresh updates the highlight and layer moves restore
  // keyboard focus to the surviving card link.
  const [pinnedChunk, setPinnedChunk] = createSignal<number | null>(null);
  const [hoveredChunk, setHoveredChunk] = createSignal<number | null>(null);
  const [hoveredTxid, setHoveredTxid] = createSignal<string | null>(null);
  const [focusedTxid, setFocusedTxid] = createSignal<string | null>(null);
  let hoveredCardEl: HTMLAnchorElement | null = null;
  let focusedCardTxid: string | null = null;
  const setHoveredCard = (id: string | null, el: HTMLAnchorElement | null) => {
    hoveredCardEl = el;
    setHoveredTxid(id);
  };
  const setFocusedCard = (id: string | null) => {
    focusedCardTxid = id;
    setFocusedTxid(id);
  };
  createEffect(chunkCount, (len) => {
    setPinnedChunk((cur) => (cur !== null && cur >= len ? null : cur));
    setHoveredChunk((cur) => (cur !== null && cur >= len ? null : cur));
  });
  const validIndex = (idx: number | null) =>
    idx !== null && idx >= 0 && idx < chunkCount() ? idx : null;
  const txChunk = (id: string | null) =>
    id === null ? null : validIndex(analysis().byId.get(id)?.chunk ?? null);
  const validPinned = () => validIndex(pinnedChunk());
  const activeChunk = () =>
    validIndex(hoveredChunk()) ?? txChunk(hoveredTxid()) ?? txChunk(focusedTxid()) ?? validPinned();
  const toggleChunk = (idx: number) => setPinnedChunk((cur) => (cur === idx ? null : idx));

  // What-if bump estimator state.
  const [mode, setMode] = createSignal<BumpMode>("cpfp");
  const [chosenTarget, setChosenTarget] = createSignal<string | undefined>();
  const [customRate, setCustomRate] = createSignal<string | undefined>();
  const [childChoice, setChildChoice] = createSignal<string>("141");
  const [customVsize, setCustomVsize] = createSignal<string>("200");

  const selfChunkRate = () => analysis().chunks[analysis().selfChunk]?.rate ?? 0;
  const presets = createMemo(() => targetPresets(fees()));
  const presetMap = createMemo(() => new Map(presets().map((p) => [p.id, p])));
  const presetById = (id: PresetId) => presetMap().get(id);

  // Default to the fastest preset that actually raises the transaction's rate, else Custom.
  const activeTargetId = createMemo(() => {
    const picked = chosenTarget();
    if (picked === "custom") return "custom";
    if (picked !== undefined && presets().some((p) => p.id === picked)) return picked;
    const higher = presets().find((p) => p.rate > selfChunkRate());
    return higher ? higher.id : "custom";
  });

  const defaultCustomRate = () => String(suggestedRate(selfChunkRate(), fees()));
  const displayedCustomRate = () => customRate() ?? defaultCustomRate();

  const targetRate = createMemo(() => {
    const id = activeTargetId();
    if (id === "custom") return parseDecimalRate(displayedCustomRate());
    const preset = presets().find((p) => p.id === id);
    return preset ? roundFeeRateUp(preset.rate) : Number.NaN;
  });

  const childVsize = createMemo(() => {
    const choice = childChoice();
    if (choice !== "custom") return Number(choice);
    const trimmed = customVsize().trim();
    if (!/^\d+$/.test(trimmed)) return Number.NaN;
    return Number(trimmed);
  });

  const bump = createMemo(() =>
    computeBump(analysis(), targetRate(), mode(), childVsize(), props.version),
  );
  const overlay = createMemo(() => bumpOverlay(diagram(), bump()));

  // Measure DOM node card positions so SVG edges stay exact at every font size and zoom, and
  // route skip-layer edges around intervening cards so no direct spend disappears behind a card.
  let stageEl: HTMLDivElement | undefined;
  const [edges, setEdges] = createSignal<MeasuredEdge[]>([]);
  const [stageBox, setStageBox] = createSignal({ w: 0, h: 0 });

  const measureEdges = () => {
    const stage = stageEl;
    const layout = dag();
    if (!stage || layout.capped) {
      setEdges([]);
      return;
    }
    const root = stage.getBoundingClientRect();
    if (root.width === 0 || root.height === 0) return;
    const cards = new Map<string, { left: number; right: number; top: number; bottom: number }>();
    for (const el of stage.querySelectorAll<HTMLElement>("[data-cluster-txid]")) {
      const id = el.dataset["clusterTxid"];
      if (!id) continue;
      const r = el.getBoundingClientRect();
      cards.set(id, {
        left: r.left - root.left,
        right: r.right - root.left,
        top: r.top - root.top,
        bottom: r.bottom - root.top,
      });
    }
    const a = analysis();
    const out: MeasuredEdge[] = [];
    let maxRight = root.width;
    let skipLane = 0;
    for (const e of layout.edges) {
      const fromRect = cards.get(e.from);
      const toRect = cards.get(e.to);
      if (!fromRect || !toRect) continue;
      const others: { left: number; right: number; top: number; bottom: number }[] = [];
      for (const [id, rect] of cards) {
        if (id !== e.from && id !== e.to) others.push(rect);
      }
      const routed = routeEdgePath(fromRect, toRect, others, skipLane);
      if (routed.routed) skipLane++;
      if (routed.maxX > maxRight) maxRight = routed.maxX;
      out.push({
        from: e.from,
        to: e.to,
        d: routed.d,
        onSelfPath: e.onSelfPath,
        fromChunk: a.byId.get(e.from)?.chunk ?? -1,
        toChunk: a.byId.get(e.to)?.chunk ?? -1,
      });
    }
    setStageBox({ w: Math.ceil(maxRight), h: Math.ceil(root.height) });
    setEdges(out);
  };

  createEffect(
    () => ({ layout: dag(), known: analysis().byId }),
    ({ layout, known }) => {
      if (layout.capped) {
        setHoveredCard(null, null);
        setFocusedCard(null);
      } else {
        // Removing a hovered link during a layer move never delivers `mouseleave`: clear hover if
        // the previously hovered element was replaced or its tx left the cluster.
        if (hoveredCardEl !== null && !hoveredCardEl.isConnected) {
          setHoveredCard(null, null);
        } else {
          setHoveredTxid((cur) => (cur !== null && !known.has(cur) ? null : cur));
        }
        const want = focusedCardTxid;
        if (want !== null) {
          const live = stageEl
            ? [...stageEl.querySelectorAll<HTMLAnchorElement>("a[data-cluster-txid]")].find(
                (el) => el.dataset["clusterTxid"] === want,
              )
            : undefined;
          if (!live) {
            setFocusedCard(null);
          } else if (document.activeElement !== live) {
            live.focus({ preventScroll: true });
          }
        }
      }
      const stage = stageEl;
      if (!stage) return undefined;
      let raf = requestAnimationFrame(measureEdges);
      const watch =
        typeof ResizeObserver === "undefined"
          ? undefined
          : new ResizeObserver(() => {
              cancelAnimationFrame(raf);
              raf = requestAnimationFrame(measureEdges);
            });
      watch?.observe(stage);
      return () => {
        cancelAnimationFrame(raf);
        watch?.disconnect();
      };
    },
  );

  // Feerate diagram SVG geometry (fixed viewBox with generous margins so axis labels never clip).
  const W = 360;
  const H = 210;
  const PAD = { l: 64, r: 16, t: 16, b: 30 };
  const plotW = W - PAD.l - PAD.r;
  const plotH = H - PAD.t - PAD.b;

  const scale = createMemo(() => {
    const d = diagram();
    const ov = overlay();
    const maxX = Math.max(1, d.totalVsize, ov?.x1 ?? 0);
    const maxY = Math.max(1, d.totalFee, ov?.y1 ?? 0);
    return {
      maxX,
      maxY,
      x: (v: number) => PAD.l + (v / maxX) * plotW,
      y: (f: number) => PAD.t + plotH - (f / maxY) * plotH,
    };
  });

  const lead = () => {
    const a = analysis();
    const txWord = plural(a.nodes.length, "connected transaction");
    const chunkWord = plural(a.chunks.length, "mining chunk");
    if (a.chunks.length === 1) {
      return `rbitcoin packs these ${txWord} into 1 mining chunk at ${formatFeeRate(selfChunkRate())} sat/vB.`;
    }
    return `rbitcoin orders these ${txWord} into ${chunkWord}, steepest fee rate first. This transaction sits in chunk ${groupDigits(a.selfChunk + 1)}.`;
  };

  const nodeCardContent = (n: () => ClusterNode) => (
    <>
      <span class="tx-cluster__node-top">
        <span class="tx-cluster__node-role">{RELATION_LABEL[n().relation]}</span>
        <span class="tx-cluster__node-chunk num">Chunk {groupDigits(n().chunk + 1)}</span>
      </span>
      <span class="tx-cluster__node-id mono" title={n().txid}>
        {shortId(n().txid)}
      </span>
      <span class="tx-cluster__node-meta num">
        <Show when={n().ownRate !== null} fallback="–">
          <FeeRate rate={n().ownRate ?? 0} />
        </Show>
        <Show when={n().vsize !== null}>
          <span class="tx-cluster__node-size">{formatSize(n().vsize ?? 0)}</span>
        </Show>
      </span>
      <Show when={n().parents.length > 0}>
        <span class="visually-hidden">
          {", "}spends {n().parents.map(shortId).join(", ")}
        </span>
      </Show>
    </>
  );

  const chunkFiguresText = (idx: number) => {
    const seg = diagram().segments[idx];
    if (!seg) return "";
    const base = `, ${formatSats(seg.fee)} sats (cumulative ${formatSats(seg.y1)} sats at ${formatSize(seg.x1)})`;
    const step = diagram().inner.find((s) => s.chunk === idx);
    if (!step || step.points.length <= 2) return base;
    const innerSteps = step.points
      .slice(1, -1)
      .map((p) => `${formatSats(p.y)} sats at ${formatSize(p.x)}`)
      .join("; ");
    return `${base}; member steps: ${innerSteps}`;
  };

  return (
    <section class="panel tx-cluster" aria-labelledby="tx-cluster-title">
      <SectionHeader title="Cluster" id="tx-cluster-title">
        <span class="num">
          {plural(analysis().nodes.length, "transaction")},{" "}
          {plural(analysis().chunks.length, "chunk")}, {formatSize(analysis().totalVsize)}
        </span>
      </SectionHeader>
      <div class="tx-cluster__intro">
        <p class="tx-cluster__lead">{lead()}</p>
        <More label="How cluster mining works">
          <p>
            Unconfirmed transactions that spend each other form a cluster. rbitcoin linearizes every
            cluster into chunks in descending fee-rate order and selects chunks into blocks steepest
            first. On the feerate diagram, each segment’s slope is its chunk’s fee rate; a dashed
            inner line shows a low-fee parent pulled up by a higher-fee child.
          </p>
        </More>
      </div>

      <div class="tx-cluster__grid">
        {/* Left: Dependency DAG grouped by topological layer and coloured by chunk. */}
        <div class="tx-cluster__pane">
          <div class="tx-cluster__subhead">
            <h3>Dependency graph</h3>
            <div class="tx-cluster__chunks" role="group" aria-label="Highlight chunk">
              <For each={chunkIndices()}>
                {(idx) => {
                  const c = () => analysis().chunks[idx];
                  return (
                    <button
                      type="button"
                      class="btn tx-cluster__chunk-btn"
                      aria-pressed={validPinned() === idx ? "true" : "false"}
                      onClick={() => toggleChunk(idx)}
                      onMouseEnter={() => setHoveredChunk(idx)}
                      onMouseLeave={() => setHoveredChunk(null)}
                    >
                      <span
                        class="tx-cluster__swatch"
                        style={{ "--swatch": feeColor(c()?.rate ?? 0) }}
                        aria-hidden="true"
                      />
                      <span class="num">Chunk {groupDigits(idx + 1)}</span>
                    </button>
                  );
                }}
              </For>
            </div>
          </div>

          <Show
            when={!dag().capped}
            fallback={
              <p class="tx-cluster__capped">
                This cluster holds {plural(analysis().nodes.length, "transaction")}, past the graph
                display limit of {groupDigits(MAX_DAG_NODES)}. See the chunks and feerate diagram
                beside it.
              </p>
            }
          >
            <div class="tx-cluster__dag-well">
              <div
                class="tx-cluster__stage"
                ref={(el) => {
                  stageEl = el;
                }}
              >
                <svg
                  class="tx-cluster__edges"
                  width={stageBox().w}
                  height={stageBox().h}
                  viewBox={`0 0 ${Math.max(1, stageBox().w)} ${Math.max(1, stageBox().h)}`}
                  aria-hidden="true"
                >
                  <defs>
                    <marker
                      id="tx-cluster-arrow"
                      viewBox="0 0 8 8"
                      refX="7"
                      refY="4"
                      markerWidth="6"
                      markerHeight="6"
                      orient="auto"
                    >
                      <path class="tx-cluster__arrow" d="M0,1 L7,4 L0,7 Z" />
                    </marker>
                    <marker
                      id="tx-cluster-arrow-path"
                      viewBox="0 0 8 8"
                      refX="7"
                      refY="4"
                      markerWidth="6"
                      markerHeight="6"
                      orient="auto"
                    >
                      <path
                        class="tx-cluster__arrow tx-cluster__arrow--path"
                        d="M0,1 L7,4 L0,7 Z"
                      />
                    </marker>
                  </defs>
                  <For each={edges()}>
                    {(e) => {
                      const dim = () =>
                        activeChunk() !== null &&
                        e.fromChunk !== activeChunk() &&
                        e.toChunk !== activeChunk();
                      return (
                        <path
                          d={e.d}
                          class={[
                            "tx-cluster__edge",
                            {
                              "is-path": e.onSelfPath,
                              "is-dim": dim(),
                            },
                          ]}
                          marker-end={
                            e.onSelfPath ? "url(#tx-cluster-arrow-path)" : "url(#tx-cluster-arrow)"
                          }
                        />
                      );
                    }}
                  </For>
                </svg>
                <ol
                  class="tx-cluster__layers"
                  aria-label="Cluster transactions, parents above children"
                >
                  <For each={layerIndices()}>
                    {(layerIdx) => (
                      <li class="tx-cluster__layer-wrap">
                        <ul class="tx-cluster__layer" aria-label={`Layer ${layerIdx + 1}`}>
                          <For each={layerTxids(layerIdx)}>
                            {(txid) => {
                              const node = () => analysis().byId.get(txid);
                              return (
                                <Show when={node()}>
                                  {(n) => {
                                    const muted = () =>
                                      activeChunk() !== null && n().chunk !== activeChunk();
                                    const lit = () => activeChunk() === n().chunk;
                                    const style = () => ({
                                      "--chunk-color": feeColor(n().chunkRate),
                                    });
                                    return (
                                      <li class="tx-cluster__node-wrap">
                                        <Show
                                          when={n().relation !== "this"}
                                          fallback={
                                            <div
                                              data-cluster-txid={txid}
                                              class={[
                                                "tx-cluster__node tx-cluster__node--self",
                                                { "is-muted": muted(), "is-lit": lit() },
                                              ]}
                                              style={style()}
                                            >
                                              {nodeCardContent(n)}
                                            </div>
                                          }
                                        >
                                          <Link
                                            href={paths.tx(txid)}
                                            data-cluster-txid={txid}
                                            class={[
                                              "tx-cluster__node tx-cluster__node--link",
                                              { "is-muted": muted(), "is-lit": lit() },
                                            ]}
                                            style={style()}
                                            onMouseEnter={(e) =>
                                              setHoveredCard(txid, e.currentTarget)
                                            }
                                            onMouseLeave={(e) => {
                                              if (hoveredCardEl === e.currentTarget) {
                                                setHoveredCard(null, null);
                                              }
                                            }}
                                            onFocus={() => setFocusedCard(txid)}
                                            onBlur={(e) => {
                                              // Chromium fires `blur` while the link is still
                                              // connected during DOM removal; check after the
                                              // synchronous DOM patch so layer moves keep focus.
                                              const el = e.currentTarget;
                                              queueMicrotask(() => {
                                                if (
                                                  el.isConnected &&
                                                  focusedCardTxid === txid &&
                                                  document.activeElement !== el
                                                ) {
                                                  setFocusedCard(null);
                                                }
                                              });
                                            }}
                                          >
                                            {nodeCardContent(n)}
                                          </Link>
                                        </Show>
                                      </li>
                                    );
                                  }}
                                </Show>
                              );
                            }}
                          </For>
                        </ul>
                      </li>
                    )}
                  </For>
                </ol>
              </div>
            </div>
          </Show>
        </div>

        {/* Right: Feerate diagram (cumulative vsize vs cumulative fee) and chunk breakdown. */}
        <div class="tx-cluster__pane">
          <div class="tx-cluster__subhead">
            <h3>Feerate diagram</h3>
            <span class="tx-cluster__axis-note">Cumulative fee over virtual size</span>
          </div>
          <div class="tx-cluster__diagram-well">
            <svg
              class="tx-cluster__svg"
              viewBox={`0 0 ${W} ${H}`}
              role="img"
              aria-label={`Feerate diagram of ${analysis().chunks.length} chunks totaling ${formatSats(analysis().totalFee)} sats over ${formatSize(analysis().totalVsize)}`}
            >
              {/* Grid and axes */}
              <line class="tx-cluster__gridline" x1={PAD.l} y1={PAD.t} x2={W - PAD.r} y2={PAD.t} />
              <line
                class="tx-cluster__gridline"
                x1={PAD.l}
                y1={PAD.t + plotH / 2}
                x2={W - PAD.r}
                y2={PAD.t + plotH / 2}
              />
              <line class="tx-cluster__axis" x1={PAD.l} y1={PAD.t} x2={PAD.l} y2={PAD.t + plotH} />
              <line
                class="tx-cluster__axis"
                x1={PAD.l}
                y1={PAD.t + plotH}
                x2={W - PAD.r}
                y2={PAD.t + plotH}
              />

              {/* Y ticks (sats) */}
              <text class="tx-cluster__tick" x={PAD.l - 8} y={PAD.t + 4} text-anchor="end">
                {compactSats(scale().maxY)}
              </text>
              <text
                class="tx-cluster__tick"
                x={PAD.l - 8}
                y={PAD.t + plotH / 2 + 4}
                text-anchor="end"
              >
                {compactSats(scale().maxY / 2)}
              </text>
              <text class="tx-cluster__tick" x={PAD.l - 8} y={PAD.t + plotH + 4} text-anchor="end">
                0
              </text>

              {/* X ticks (vB) */}
              <text class="tx-cluster__tick" x={PAD.l} y={H - 8} text-anchor="start">
                0 vB
              </text>
              <text class="tx-cluster__tick" x={W - PAD.r} y={H - 8} text-anchor="end">
                {formatSize(Math.round(scale().maxX))}
              </text>

              {/* Inner per-transaction steps inside multi-tx chunks (shows CPFP dip & lift). */}
              <For each={diagram().inner}>
                {(step) => {
                  const pts = () =>
                    step.points
                      .map((p) => `${scale().x(p.x).toFixed(1)},${scale().y(p.y).toFixed(1)}`)
                      .join(" ");
                  const dim = () => activeChunk() !== null && step.chunk !== activeChunk();
                  return (
                    <polyline
                      class={["tx-cluster__inner", { "is-dim": dim() }]}
                      points={pts()}
                      fill="none"
                    />
                  );
                }}
              </For>

              {/* Chunk segments: slope = chunk fee rate, coloured by the 12-band fee ramp. */}
              <For each={diagram().segments}>
                {(s) => {
                  const lit = () => activeChunk() === s.chunk;
                  const dim = () => activeChunk() !== null && activeChunk() !== s.chunk;
                  return (
                    <g class={{ "is-dim": dim() }}>
                      <Show when={s.hasSelf || lit()}>
                        <line
                          class="tx-cluster__seg-halo"
                          x1={scale().x(s.x0)}
                          y1={scale().y(s.y0)}
                          x2={scale().x(s.x1)}
                          y2={scale().y(s.y1)}
                        />
                      </Show>
                      <line
                        class="tx-cluster__seg"
                        x1={scale().x(s.x0)}
                        y1={scale().y(s.y0)}
                        x2={scale().x(s.x1)}
                        y2={scale().y(s.y1)}
                        stroke={feeColor(s.rate)}
                      />
                      <circle
                        class={["tx-cluster__dot", { "is-self": s.hasSelf }]}
                        cx={scale().x(s.x1)}
                        cy={scale().y(s.y1)}
                        r={s.hasSelf ? 4.5 : 3.5}
                        fill={feeColor(s.rate)}
                      />
                    </g>
                  );
                }}
              </For>

              {/* Simulated bump ray when the estimator proposes a higher rate. */}
              <Show when={overlay()}>
                {(ov) => (
                  <g>
                    <line
                      class="tx-cluster__bump-ray"
                      x1={scale().x(ov().x0)}
                      y1={scale().y(ov().y0)}
                      x2={scale().x(ov().x1)}
                      y2={scale().y(ov().y1)}
                    />
                    <circle
                      class="tx-cluster__bump-dot"
                      cx={scale().x(ov().x1)}
                      cy={scale().y(ov().y1)}
                      r="4"
                    />
                  </g>
                )}
              </Show>
            </svg>
          </div>

          {/* Chunk table: exact figures and screen-reader alternative for the diagram. */}
          <ol class="tx-cluster__chunk-list" aria-label="Chunks in mining order">
            <For each={chunkIndices()}>
              {(idx) => {
                const c = () => analysis().chunks[idx];
                return (
                  <Show when={c()}>
                    {(chunk) => (
                      <li
                        class={[
                          "tx-cluster__chunk-row",
                          {
                            "is-self": chunk().hasSelf,
                            "is-lit": activeChunk() === idx,
                          },
                        ]}
                      >
                        <span class="tx-cluster__chunk-name">
                          <span
                            class="tx-cluster__swatch"
                            style={{ "--swatch": feeColor(chunk().rate) }}
                            aria-hidden="true"
                          />
                          <span class="num">Chunk {groupDigits(idx + 1)}</span>
                          <Show when={chunk().hasSelf}>
                            <span class="tx-cluster__here">here</span>
                          </Show>
                        </span>
                        <span class="tx-cluster__chunk-rate">
                          <FeeRate rate={chunk().rate} />
                        </span>
                        <span class="tx-cluster__chunk-meta num">
                          {plural(chunk().txs.length, "tx")}, {formatSize(chunk().vsize)},{" "}
                          {blockLabel(chunk().block, props.blocks)}
                          <span class="visually-hidden">{chunkFiguresText(idx)}</span>
                        </span>
                      </li>
                    )}
                  </Show>
                );
              }}
            </For>
          </ol>
        </div>
      </div>

      {/* Bottom: Cluster-aware What-if bump estimator. */}
      <div class="tx-cluster__bump">
        <h3 id="tx-cluster-bump-title">Estimate a fee bump</h3>
        <div class="tx-cluster__controls">
          <div class="tx-cluster__control">
            <span class="tx-cluster__label" id="tx-bump-method-label">
              Method
            </span>
            <div class="tx-cluster__choices" role="group" aria-labelledby="tx-bump-method-label">
              <button
                type="button"
                class="btn"
                aria-pressed={mode() === "cpfp" ? "true" : "false"}
                onClick={() => setMode("cpfp")}
              >
                CPFP
              </button>
              <button
                type="button"
                class="btn"
                aria-pressed={mode() === "rbf" ? "true" : "false"}
                onClick={() => setMode("rbf")}
              >
                RBF
              </button>
            </div>
          </div>

          <div class="tx-cluster__control">
            <span class="tx-cluster__label" id="tx-bump-target-label">
              Target rate
            </span>
            <div class="tx-cluster__choices" role="group" aria-labelledby="tx-bump-target-label">
              {/* Keyed by stable level id so live fee updates update text in place without dropping focus. */}
              <For each={PRESET_IDS}>
                {(id) => (
                  <Show when={presetById(id) !== undefined}>
                    <button
                      type="button"
                      class="btn"
                      aria-pressed={activeTargetId() === id ? "true" : "false"}
                      onClick={() => setChosenTarget(id)}
                    >
                      {presetById(id)?.label} ({formatFeeRateUp(presetById(id)?.rate ?? 0)})
                    </button>
                  </Show>
                )}
              </For>
              <button
                type="button"
                class="btn"
                aria-pressed={activeTargetId() === "custom" ? "true" : "false"}
                onClick={() => setChosenTarget("custom")}
              >
                Custom
              </button>
              <Show when={activeTargetId() === "custom"}>
                <span class="tx-cluster__input-wrap">
                  <label class="visually-hidden" for="tx-bump-rate">
                    Target fee rate in sat per vB
                  </label>
                  <input
                    id="tx-bump-rate"
                    class="tx-cluster__input num"
                    type="text"
                    inputmode="decimal"
                    value={displayedCustomRate()}
                    onInput={(e) => {
                      setChosenTarget("custom");
                      setCustomRate(e.currentTarget.value);
                    }}
                  />
                  <span class="tx-cluster__unit">sat/vB</span>
                </span>
              </Show>
            </div>
          </div>

          <Show when={mode() === "cpfp"}>
            <div class="tx-cluster__control">
              <span class="tx-cluster__label" id="tx-bump-size-label">
                Child size
              </span>
              <div class="tx-cluster__choices" role="group" aria-labelledby="tx-bump-size-label">
                <For each={CHILD_PRESETS}>
                  {(p) => (
                    <button
                      type="button"
                      class="btn"
                      aria-pressed={childChoice() === String(p.vsize) ? "true" : "false"}
                      onClick={() => setChildChoice(String(p.vsize))}
                    >
                      {p.label} ({p.hint})
                    </button>
                  )}
                </For>
                <button
                  type="button"
                  class="btn"
                  aria-pressed={childChoice() === "custom" ? "true" : "false"}
                  onClick={() => setChildChoice("custom")}
                >
                  Custom
                </button>
                <Show when={childChoice() === "custom"}>
                  <span class="tx-cluster__input-wrap">
                    <label class="visually-hidden" for="tx-bump-vsize">
                      Child virtual size in vB
                    </label>
                    <input
                      id="tx-bump-vsize"
                      class="tx-cluster__input num"
                      type="text"
                      inputmode="numeric"
                      value={customVsize()}
                      onInput={(e) => setCustomVsize(e.currentTarget.value)}
                    />
                    <span class="tx-cluster__unit">vB</span>
                  </span>
                </Show>
              </div>
            </div>
          </Show>
        </div>

        {/* No aria-live: live fee ticks must not interrupt screen readers (docs/DESIGN.md). */}
        <div class="tx-cluster__result">
          <Switch>
            <Match when={bump().status === "invalid"}>
              <p class="tx-cluster__detail">
                <Show
                  when={
                    mode() === "cpfp" &&
                    (!Number.isSafeInteger(childVsize()) ||
                      childVsize() < MIN_CHILD_VSIZE ||
                      childVsize() > (props.version === 3 ? TRUC_MAX_CHILD_VSIZE : MAX_CHILD_VSIZE))
                  }
                  fallback={
                    <>
                      Enter a target fee rate above 0 and at most {groupDigits(MAX_TARGET_RATE)}{" "}
                      sat/vB.
                    </>
                  }
                >
                  Enter a child virtual size between {groupDigits(MIN_CHILD_VSIZE)} and{" "}
                  {groupDigits(props.version === 3 ? TRUC_MAX_CHILD_VSIZE : MAX_CHILD_VSIZE)} vB.
                </Show>
              </p>
            </Match>
            <Match
              when={
                bump().status === "unavailable" &&
                (bump() as Extract<ReturnType<typeof bump>, { status: "unavailable" }>)
              }
            >
              {(res) => (
                <p class="tx-cluster__detail">
                  <Switch>
                    <Match when={res().reason === "truc_has_parent"}>
                      Version 3 (TRUC) transactions with an unconfirmed parent cannot have an
                      unconfirmed child — switch to RBF to replace this transaction instead.
                    </Match>
                    <Match when={res().reason === "cluster_limit"}>
                      This cluster already holds {plural(analysis().nodes.length, "transaction")},
                      at rbitcoin’s default cluster limit of {groupDigits(MAX_DAG_NODES)} — switch
                      to RBF to replace this transaction instead.
                    </Match>
                    <Match when={res().reason === "truc_child_size"}>
                      Version 3 (TRUC) child transactions are limited to{" "}
                      {groupDigits(TRUC_MAX_CHILD_VSIZE)} vB — enter a size of at most{" "}
                      {groupDigits(TRUC_MAX_CHILD_VSIZE)} vB or switch to RBF.
                    </Match>
                  </Switch>
                </p>
              )}
            </Match>
            <Match
              when={
                bump().status === "incomplete" &&
                (bump() as Extract<ReturnType<typeof bump>, { status: "incomplete" }>)
              }
            >
              {(res) => (
                <p class="tx-cluster__detail">
                  <Show
                    when={res().reason === "delta"}
                    fallback="This cluster changed a moment ago; the estimate updates with the next snapshot."
                  >
                    This cluster carries a node fee adjustment, so exact bump fees cannot be
                    estimated from base fees alone.
                  </Show>
                </p>
              )}
            </Match>
            <Match
              when={
                bump().status === "already_met" &&
                (bump() as Extract<ReturnType<typeof bump>, { status: "already_met" }>)
              }
            >
              {(res) => (
                <p class="tx-cluster__answer">
                  Already at or above <FeeRate rate={res().targetRate} />: its chunk pays{" "}
                  <FeeRate rate={res().currentRate} />.
                </p>
              )}
            </Match>
            <Match
              when={
                bump().status === "ok" &&
                (bump() as Extract<ReturnType<typeof bump>, { status: "ok" }>).mode === "cpfp" &&
                (bump() as Extract<ReturnType<typeof bump>, { status: "ok"; mode: "cpfp" }>)
              }
            >
              {(res) => (
                <>
                  <p class="tx-cluster__answer">
                    Add a <span class="num">{formatSize(res().childVsize)}</span>
                    {props.version === 3 ? " version 3 (TRUC)" : ""} child paying{" "}
                    <strong>
                      <Sats sats={res().childFee} />
                    </strong>{" "}
                    <span class="tx-cluster__nowrap">
                      (<FeeRate rate={res().childRate} />
                      ).
                    </span>
                  </p>
                  <p class="tx-cluster__detail">
                    Lifts {plural(res().liftedCount, "transaction")} (
                    <span class="num">{formatSize(res().liftedVsize)}</span>) to{" "}
                    <FeeRate rate={res().resultingRate} /> (current chunk pays{" "}
                    <FeeRate rate={res().currentRate} />
                    ).
                    <Show when={res().alreadyLiftedCount > 0}>
                      {" "}
                      {plural(res().alreadyLiftedCount, "ancestor")}{" "}
                      {res().alreadyLiftedCount === 1 ? "is" : "are"} already in a higher-fee chunk
                      and {res().alreadyLiftedCount === 1 ? "does" : "do"} not need to be paid for
                      again.
                    </Show>
                  </p>
                  <Show when={res().trucSiblingEviction}>
                    <p class="tx-cluster__warn">
                      <svg class="tx-cluster__warn-icon" viewBox="0 0 16 16" aria-hidden="true">
                        <path
                          d="M8 2.2 14.2 13.5H1.8L8 2.2Z"
                          fill="none"
                          stroke="currentColor"
                          stroke-width="1.5"
                          stroke-linejoin="round"
                        />
                        <path
                          d="M8 6.4v3.4M8 11.6v.2"
                          stroke="currentColor"
                          stroke-width="1.5"
                          stroke-linecap="round"
                        />
                      </svg>
                      <span>
                        Version 3 (TRUC) transactions allow at most one unconfirmed child: a new
                        child must beat both the fee (
                        <Sats sats={res().evictedSiblingFee} />) and fee rate of the existing child,
                        evicting it rather than combining with it.
                      </span>
                    </p>
                  </Show>
                </>
              )}
            </Match>
            <Match
              when={
                bump().status === "ok" &&
                (bump() as Extract<ReturnType<typeof bump>, { status: "ok" }>).mode === "rbf" &&
                (bump() as Extract<ReturnType<typeof bump>, { status: "ok"; mode: "rbf" }>)
              }
            >
              {(res) => (
                <>
                  <p class="tx-cluster__answer">
                    Replace this <span class="num">{formatSize(res().selfVsize)}</span> transaction
                    with a fee of{" "}
                    <strong>
                      <Sats sats={res().replacementFee} />
                    </strong>{" "}
                    <span class="tx-cluster__nowrap">
                      (<FeeRate rate={res().replacementRate} />,
                    </span>{" "}
                    <span class="tx-cluster__nowrap num">
                      +<Sats sats={res().extraFee} />
                      ).
                    </span>
                  </p>
                  <p class="tx-cluster__detail">
                    Effective rate for {plural(res().liftedCount, "transaction")} (
                    <span class="num">{formatSize(res().liftedVsize)}</span>):{" "}
                    <FeeRate rate={res().resultingRate} />.
                    <Show when={res().alreadyLiftedCount > 0}>
                      {" "}
                      {plural(res().alreadyLiftedCount, "ancestor")}{" "}
                      {res().alreadyLiftedCount === 1 ? "is" : "are"} already in a higher-fee chunk.
                    </Show>
                  </p>
                  <Show when={res().evictedDescendants > 0}>
                    <p class="tx-cluster__warn">
                      <svg class="tx-cluster__warn-icon" viewBox="0 0 16 16" aria-hidden="true">
                        <path
                          d="M8 2.2 14.2 13.5H1.8L8 2.2Z"
                          fill="none"
                          stroke="currentColor"
                          stroke-width="1.5"
                          stroke-linejoin="round"
                        />
                        <path
                          d="M8 6.4v3.4M8 11.6v.2"
                          stroke="currentColor"
                          stroke-width="1.5"
                          stroke-linecap="round"
                        />
                      </svg>
                      <span>
                        Replacing this transaction drops{" "}
                        {plural(res().evictedDescendants, "unconfirmed descendant")}
                        <Show when={res().evictedBound}>
                          ; this absolute-fee estimate beats the combined fee of this transaction
                          and its descendants (<Sats sats={res().evictedFee} />) plus a{" "}
                          <FeeRate rate={MIN_RELAY_RATE} /> relay increment (some nodes accept lower
                          direct-conflict rates)
                        </Show>
                        .
                      </span>
                    </p>
                  </Show>
                </>
              )}
            </Match>
          </Switch>
          <p class="tx-cluster__caveat">
            Estimate from this node’s current cluster and base fees (assuming no offsetting
            per-transaction fee adjustments); other miners may hold different transactions.
          </p>
        </div>
      </div>
    </section>
  );
}
