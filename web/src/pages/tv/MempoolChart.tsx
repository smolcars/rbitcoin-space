// The mempool's last two hours as stacked fee layers, mirrored: "now" at the left edge, on the
// page's "now" line, the past running right as the mined tiles do (docs/DESIGN.md "TV view").
import {
  type Accessor,
  createEffect,
  createMemo,
  createSignal,
  For,
  onCleanup,
  Show,
  untrack,
} from "solid-js";
import { ApiError, fetchApp } from "../../lib/api";
import { formatSize } from "../../lib/format";
import type { Network } from "../../lib/network";
import { type History, isHistory, recentMoment, seriesOf, sizeSummary } from "../mempool/history";
import { chartFloor, chartFrame, chartNote, chartTitle, floorNote, VIEW } from "./tv";

/** A new minute lands about a second after each minute turns (docs/FRONTEND.md); ask just after. */
const REFRESH_OFFSET_MS = 3000;

/** The server runs without a data directory, so it keeps no history: no retry changes that. */
const isNoStore = (e: unknown): boolean =>
  e instanceof ApiError && e.status === 503 && /data directory/i.test(e.message);

export interface HistoryFeed {
  history: Accessor<History | undefined>;
  failed: Accessor<boolean>;
  noStore: Accessor<boolean>;
}

/**
 * The last two hours of the mempool's record, asked again just after each minute is stored and
 * whenever a block lands. The last good answer stays through a failure.
 */
export function createHistory(network: Network, tip: Accessor<string | undefined>): HistoryFeed {
  const [history, setHistory] = createSignal<History>();
  const [failed, setFailed] = createSignal(false);
  const [noStore, setNoStore] = createSignal(false);
  let controller: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let asked = false;
  const load = () => {
    controller?.abort();
    const c = new AbortController();
    controller = c;
    // Later asks follow the record, which an answer from the page's cache would predate.
    const fresh = asked;
    asked = true;
    fetchApp<unknown>(network, "/mempool/history/2h", { signal: c.signal, cached: !fresh }).then(
      (v) => {
        if (c.signal.aborted) return;
        if (isHistory(v)) setHistory(v);
        setFailed(!isHistory(v));
        setNoStore(false);
      },
      (e: unknown) => {
        if (c.signal.aborted) return;
        setFailed(true);
        setNoStore(isNoStore(e));
      },
    );
  };
  const schedule = () => {
    timer = setTimeout(
      () => {
        load();
        schedule();
      },
      60_000 - (Date.now() % 60_000) + REFRESH_OFFSET_MS,
    );
  };
  untrack(load);
  schedule();
  // A block takes transactions out: the record shows it with the next minute, asked at once.
  createEffect(tip, () => load(), { defer: true });
  onCleanup(() => {
    controller?.abort();
    clearTimeout(timer);
  });
  return { history, failed, noStore };
}

/** A position in the viewBox as a share of the frame, for CSS to place a label at. */
const share = (v: number) => String(v / VIEW);

export function MempoolChart(props: { feed: HistoryFeed; off: Accessor<boolean> }) {
  const series = createMemo(() => {
    const h = props.feed.history();
    return h ? seriesOf(h) : undefined;
  });
  const floor = createMemo(
    () => {
      const s = series();
      return s ? chartFloor(s) : { band: 0, from: undefined, hidden: 0 };
    },
    { equals: (a, b) => a.band === b.band && a.hidden === b.hidden },
  );
  const note = () =>
    chartNote({
      off: props.off(),
      noStore: props.feed.noStore(),
      failed: props.feed.failed(),
      history: props.feed.history(),
    });
  const frame = createMemo(() => {
    const h = props.feed.history();
    const s = series();
    return h && s && note() === undefined ? chartFrame(h, s, floor().band) : undefined;
  });
  /** Since when the record runs, when it began inside the two hours. */
  const since = () => {
    const h = props.feed.history();
    return h?.first !== null && h?.first !== undefined && h.first > h.from
      ? `Recorded since ${recentMoment(h.first)}.`
      : undefined;
  };
  const label = () => {
    const h = props.feed.history();
    const parts = [chartTitle(floor()), floorNote(floor()), h ? sizeSummary(h) : undefined];
    return parts.filter(Boolean).join(". ");
  };

  return (
    <section class="tv-history" aria-labelledby="tv-history-title">
      <div class="tv-history__head">
        <h2 id="tv-history-title" class="tv-label">
          {chartTitle(floor())}
        </h2>
        <p class="tv-history__note num">
          <Show when={frame()}>
            <span>{floorNote(floor())}</span>
            <span>{since()}</span>
          </Show>
        </p>
      </div>
      <Show when={frame()} fallback={<p class="tv-history__empty">{note()}</p>}>
        {(f) => (
          <figure class="tv-chart">
            <div class="tv-chart__plot">
              {/* The drawing; the value labels stand in the gutter at its right. */}
              <div class="tv-chart__area">
                <For each={f().values} keyed={false}>
                  {(t) => <span class="tv-chart__grid" style={{ "--y": share(t().y) }} />}
                </For>
                <Show when={f().unrecorded}>
                  {(u) => (
                    <span
                      class="tv-chart__unrecorded"
                      style={{ "--x0": share(u().x0), "--x1": share(u().x1) }}
                    />
                  )}
                </Show>
                <svg
                  class="tv-chart__svg"
                  viewBox={`0 0 ${VIEW} ${VIEW}`}
                  preserveAspectRatio="none"
                  role="img"
                  aria-label={label()}
                >
                  <For each={f().layers} keyed={(l) => l.band}>
                    {(l) => (
                      <path
                        class="tv-chart__layer"
                        d={l().d}
                        style={{ "--band": `var(--fee-${Math.max(1, l().band + 1)})` }}
                      />
                    )}
                  </For>
                </svg>
                <Show when={f().latest}>
                  {(l) => (
                    <p
                      class="tv-chart__latest num"
                      style={{ "--y": share(l().y) }}
                      aria-hidden="true"
                    >
                      <b>{formatSize(l().total)}</b> now
                    </p>
                  )}
                </Show>
              </div>
              <For each={f().values} keyed={false}>
                {(t) => (
                  <span
                    class="tv-chart__value num"
                    style={{ "--y": share(t().y) }}
                    aria-hidden="true"
                  >
                    {t().label}
                  </span>
                )}
              </For>
            </div>
            <div class="tv-chart__axis" aria-hidden="true">
              <For each={f().blocks} keyed={false}>
                {(x) => <span class="tv-chart__block" style={{ "--x": share(x()) }} />}
              </For>
              <For each={f().times} keyed={false}>
                {(t) => (
                  <span
                    class={`tv-chart__time tv-chart__time--${t().anchor}`}
                    style={{ "--x": share(t().x) }}
                  >
                    {t().label}
                  </span>
                )}
              </For>
            </div>
          </figure>
        )}
      </Show>
    </section>
  );
}
