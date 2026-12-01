import { type Accessor, createEffect, createMemo, createSignal, For, onCleanup } from "solid-js";
import { fetchAppStamped, withRetry } from "../../lib/api";
import { type DifficultyAdjustment, PERIOD } from "../../lib/difficulty";
import type { Network } from "../../lib/network";
import {
  barsSummary,
  type DifficultyBlocks,
  groupBars,
  isDifficultyBlocks,
  sameTip,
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
export const BEHIND_RETRY_MS = 1_500;
const BEHIND_TRIES = 4;

/**
 * The period so far as bars, each the average time between a few blocks in a row: `--series-1`
 * when faster than ten minutes, `--series-2` when slower, over a dashed ten-minute line, with a
 * stub for each group still to come. Asked again whenever the answer moves to a new tip, and drawn
 * only when stamped with that same tip. A phone's width groups twice as many blocks to a bar.
 */
export function DifficultyBars(props: {
  network: Network;
  answer: Accessor<DifficultyAdjustment | undefined>;
  /** The hash of the tip the answer is as of. */
  tip: Accessor<string | undefined>;
}) {
  const narrow = typeof matchMedia === "function" ? matchMedia("(max-width: 40em)") : undefined;
  const [phone, setPhone] = createSignal(narrow?.matches ?? false);
  if (narrow) {
    // Rotating a phone or resizing a window regroups the bars, as a reload would.
    const follow = (e: MediaQueryListEvent) => setPhone(e.matches);
    narrow.addEventListener("change", follow);
    onCleanup(() => narrow.removeEventListener("change", follow));
  }
  const perBar = () => (phone() ? 24 : 12);
  const [data, setData] = createSignal<DifficultyBlocks>();
  let controller: AbortController | undefined;
  let behind: ReturnType<typeof setTimeout> | undefined;
  let tries = 0;

  const load = (want: string | undefined) => {
    controller?.abort();
    clearTimeout(behind);
    const c = new AbortController();
    controller = c;
    // Never the page's cache: an answer from it carries no tip to compare.
    withRetry(
      () => fetchAppStamped<unknown>(props.network, "/difficulty/blocks", { signal: c.signal }),
      c.signal,
    ).then(
      ({ value, tip }) => {
        if (c.signal.aborted || !isDifficultyBlocks(value)) return;
        if (sameTip(tip?.hash, want)) {
          setData(value);
          tries = 0;
        } else if (tries < BEHIND_TRIES) {
          // Times from another tip than the answer's: the server is still reading, or the reply
          // is from a branch that left the chain. The last bars drawn stay while it is asked again.
          tries++;
          behind = setTimeout(() => load(want), BEHIND_RETRY_MS);
        } else {
          // Still not the answer's tip: the bars drawn may be of a branch that left the chain.
          setData(undefined);
        }
      },
      // The bars are a picture beside the figures: a failure leaves the last ones, or the stubs.
      () => undefined,
    );
  };
  createEffect(
    () => (props.answer() ? { want: props.tip() } : undefined),
    (asked) => {
      if (asked === undefined) return;
      tries = 0;
      load(asked.want);
    },
  );
  onCleanup(() => {
    controller?.abort();
    clearTimeout(behind);
  });

  const bars = createMemo(() => groupBars(data()?.intervals ?? [], perBar()));
  const height = (seconds: number) =>
    Math.max(STUB, (Math.min(TOP, Math.max(0, seconds)) / TOP) * HEIGHT);
  const width = () => Math.ceil(PERIOD / perBar()) * SLOT;
  const ten = HEIGHT - (SPACING / TOP) * HEIGHT;

  return (
    <div class="home-diffbars">
      <svg
        class="home-diffbars__plot"
        viewBox={`0 0 ${width()} ${HEIGHT}`}
        preserveAspectRatio="none"
        role="img"
        aria-label={barsSummary(bars(), perBar())}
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
        <line class="home-diffbars__ten" x1={0} x2={width()} y1={ten} y2={ten} />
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
        <span>Each bar is {perBar()} blocks</span>
      </p>
    </div>
  );
}
