import { type Accessor, createEffect, createMemo, createSignal, For, onCleanup } from "solid-js";
import { fetchApp, withRetry } from "../../lib/api";
import { type DifficultyAdjustment, PERIOD } from "../../lib/difficulty";
import type { Network } from "../../lib/network";
import {
  barsSummary,
  type DifficultyBlocks,
  groupBars,
  isDifficultyBlocks,
  SPACING,
} from "./difficulty-bars";

/** The bars' scale tops out at twice the target spacing, so ten minutes is half way up. */
const TOP = 2 * SPACING;
/** Each slot's width in the drawing's units, and the bar's within it. */
const SLOT = 6;
const BAR = 4.6;
const HEIGHT = 72;
/** A slot still to come is a stub this tall. */
const STUB = 3;
/** The blocks' times trail a new answer by a moment; ask again this often, this many times. */
const BEHIND_RETRY_MS = 1_500;
const BEHIND_TRIES = 4;

/**
 * The period so far as bars, each the average time between a few blocks in a row: `--series-1`
 * when faster than ten minutes, `--series-2` when slower, over a dashed ten-minute line, with a
 * stub for each group still to come. Asked again whenever the answer moves to a new tip.
 */
export function DifficultyBars(props: {
  network: Network;
  answer: Accessor<DifficultyAdjustment | undefined>;
}) {
  const phone = typeof matchMedia === "function" && matchMedia("(max-width: 40em)").matches;
  const perBar = phone ? 24 : 12;
  const [data, setData] = createSignal<DifficultyBlocks>();
  let controller: AbortController | undefined;
  let behind: ReturnType<typeof setTimeout> | undefined;
  let tries = 0;
  let asked = false;

  const load = (tip: number) => {
    controller?.abort();
    clearTimeout(behind);
    const c = new AbortController();
    controller = c;
    const fresh = asked;
    asked = true;
    withRetry(
      () =>
        fetchApp<unknown>(props.network, "/difficulty/blocks", {
          signal: c.signal,
          cached: !fresh,
        }),
      c.signal,
    ).then(
      (v) => {
        if (c.signal.aborted || !isDifficultyBlocks(v)) return;
        setData(v);
        if (v.start + v.intervals.length - 1 < tip && tries < BEHIND_TRIES) {
          tries++;
          behind = setTimeout(() => load(tip), BEHIND_RETRY_MS);
        } else tries = 0;
      },
      // The bars are a picture beside the figures: a failure leaves the last ones, or the stubs.
      () => undefined,
    );
  };
  createEffect(
    () => {
      const a = props.answer();
      return a ? a.nextRetargetHeight - a.remainingBlocks : undefined;
    },
    (tip) => {
      if (tip === undefined) return;
      tries = 0;
      load(tip);
    },
  );
  onCleanup(() => {
    controller?.abort();
    clearTimeout(behind);
  });

  const bars = createMemo(() => groupBars(data()?.intervals ?? [], perBar));
  const height = (seconds: number) =>
    Math.max(STUB, (Math.min(TOP, Math.max(0, seconds)) / TOP) * HEIGHT);
  const width = Math.ceil(PERIOD / perBar) * SLOT;
  const ten = HEIGHT - (SPACING / TOP) * HEIGHT;

  return (
    <div class="home-diffbars">
      <svg
        class="home-diffbars__plot"
        viewBox={`0 0 ${width} ${HEIGHT}`}
        preserveAspectRatio="none"
        role="img"
        aria-label={barsSummary(bars(), perBar)}
      >
        <For each={bars()}>
          {(b, i) => {
            const h = b.average === undefined ? STUB : height(b.average);
            return (
              <rect
                class={
                  b.average === undefined
                    ? "home-diffbars__slot"
                    : b.average < SPACING
                      ? "home-diffbars__bar home-diffbars__bar--fast"
                      : "home-diffbars__bar home-diffbars__bar--slow"
                }
                x={i() * SLOT}
                y={HEIGHT - h}
                width={BAR}
                height={h}
              />
            );
          }}
        </For>
        <line class="home-diffbars__ten" x1={0} x2={width} y1={ten} y2={ten} />
      </svg>
      <p class="home-diffbars__key">
        <span>
          <i class="home-diffbars__swatch home-diffbars__swatch--fast" aria-hidden="true" />
          Faster than 10 min
        </span>
        <span>
          <i class="home-diffbars__swatch home-diffbars__swatch--slow" aria-hidden="true" />
          Slower
        </span>
        <span>Each bar is {perBar} blocks</span>
      </p>
    </div>
  );
}
