// The TV view's music (docs/DESIGN.md "TV view"): a toggle in the kiosk's controls that loads the
// engine only when wanted, feeds it the chain while it is on, and remembers the choice, so a
// screen that reloads after a deploy plays again.
import { type Accessor, createEffect, createSignal, onCleanup } from "solid-js";
import type { createMusic, Music } from "./music/music";

/** Local storage: "on" while music is wanted, across reloads. */
const KEY = "tv-music";
/** How soon after a start, and then how often, it looks whether the browser lets it sound. */
export const CHECK_MS = 500;

/**
 * The button's `data-music`: off; on and starting; on but held until a press, since the browser
 * sounds a page only after one; or sounding.
 */
export type MusicState = "off" | "starting" | "waiting" | "playing";

interface Engine {
  createMusic: typeof createMusic;
}
let loading: Promise<Engine> | undefined;
/** The engine's code, fetched once; a failed fetch (a deploy removed it) is asked again next time. */
function load(): Promise<Engine> {
  loading ??= import("./music/music").catch((e: unknown) => {
    loading = undefined;
    throw e;
  });
  return loading;
}

export function MusicToggle(props: {
  /** Whether the controls show: the engine is fetched then, ahead of a press. */
  controls: Accessor<boolean>;
  tip: Accessor<string | undefined>;
  /** The next block's median fee rate, sat/vB. */
  fees: Accessor<number | undefined>;
  /** What arrives in the mempool, vB/s. */
  arrivals: Accessor<number | undefined>;
}) {
  let music: Music | undefined;
  let on = remembered();
  let gone = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const [state, setState] = createSignal<MusicState>(on ? "starting" : "off");

  const later = () => {
    clearTimeout(timer);
    timer = setTimeout(check, CHECK_MS);
  };
  /** Whether it sounds yet, looked at until it does. */
  const check = () => {
    timer = undefined;
    if (!on || !music) return;
    const running = music.stats().state === "running";
    setState(running ? "playing" : "waiting");
    if (!running) later();
  };
  const begin = (m: Music) => {
    if (!on || gone) return;
    const fees = props.fees();
    const arrivals = props.arrivals();
    if (fees !== undefined) m.setFees(fees);
    if (arrivals !== undefined) m.setArrivals(arrivals);
    m.start();
    later();
  };
  const play = () => {
    if (music) {
      begin(music);
      return;
    }
    load().then(
      ({ createMusic }) => {
        music ??= createMusic();
        begin(music);
      },
      () => {
        // No engine to be had: the button stands off; the choice is kept for the next load.
        if (gone) return;
        on = false;
        setState("off");
      },
    );
  };
  const press = () => {
    // A press while it waits for one is the one it waited for.
    if (on && state() !== "waiting") {
      on = false;
      remember(false);
      clearTimeout(timer);
      music?.stop();
      setState("off");
      return;
    }
    on = true;
    remember(true);
    if (!music) setState("starting");
    play();
  };

  // A reload with music on starts it at once: a browser that allows it sounds, any other waits
  // for the first press, a key or a pointer, anywhere on the view.
  if (on) play();
  const wake = () => {
    if (!on || !music || state() === "playing") return;
    music.start();
    later();
  };
  window.addEventListener("keydown", wake, true);
  window.addEventListener("pointerdown", wake, true);
  // A touch lets a page sound at its end, not its start.
  window.addEventListener("pointerup", wake, true);

  createEffect(props.controls, (shown) => {
    if (shown) void load().catch(() => undefined);
  });
  createEffect(props.fees, (rate) => {
    if (on && rate !== undefined) music?.setFees(rate);
  });
  createEffect(props.arrivals, (vbps) => {
    if (on && vbps !== undefined) music?.setArrivals(vbps);
  });
  // The first tip is the page arriving, not a block.
  createEffect(props.tip, (now, before) => {
    if (on && before !== undefined && now !== undefined && now !== before) music?.block();
  });

  onCleanup(() => {
    gone = true;
    clearTimeout(timer);
    window.removeEventListener("keydown", wake, true);
    window.removeEventListener("pointerdown", wake, true);
    window.removeEventListener("pointerup", wake, true);
    music?.stop();
  });

  return (
    <button
      type="button"
      class="btn tv-controls__btn"
      aria-pressed={state() === "off" ? "false" : "true"}
      data-music={state()}
      title={state() === "waiting" ? "Plays after a press: a key or a tap" : undefined}
      onClick={press}
    >
      <svg viewBox="0 0 20 20" aria-hidden="true">
        <path d="M7.5 14.5V5.5l9-2V13" />
        <circle cx="5.5" cy="14.5" r="2" />
        <circle cx="14.5" cy="13" r="2" />
      </svg>
      Music
    </button>
  );
}

function remembered(): boolean {
  try {
    return localStorage.getItem(KEY) === "on";
  } catch {
    return false;
  }
}

function remember(on: boolean): void {
  try {
    if (on) localStorage.setItem(KEY, "on");
    else localStorage.removeItem(KEY);
  } catch {
    // Storage blocked (private mode): the choice holds for this page only.
  }
}
