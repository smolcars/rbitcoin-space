// What lets the TV view run unattended on a wall screen (docs/DESIGN.md "TV view"): controls that
// show on input, a cursor that hides, Escape to leave, the palette's shortcut, the screen kept
// awake, and a reload once the server runs a new release. All of it ends when the page is left.
import { useNavigate } from "@solidjs/router";
import { createEffect, createSignal, onSettled, Show } from "solid-js";
import { loadConfig } from "../../lib/config";
import { type Network, onNetwork, paths } from "../../lib/network";
import { underBase } from "../../lib/site";
import { PaletteKey } from "../../palette/PaletteKey";
import { ThemeToggle } from "../../shell/ThemeToggle";
import {
  CALM_RETRY_MS,
  CHECK_MS,
  calm,
  changed,
  IDLE_MS,
  idleTimer,
  mayReload,
  moved,
  type Point,
  type Release,
  readRelease,
  releaseKey,
  retryDelay,
} from "./kiosk";

/** The root's class while the cursor is hidden (TvPage.css). */
const CURSORLESS = "tv-cursorless";
/** Session storage: the release this tab last reloaded for. */
const RELOADED = "tv-reload";
/** An Escape this soon after full screen ended was the one that ended it. */
const FULL_ESCAPE_MS = 1000;

/**
 * Whether something is open over the page that Escape or a reload must leave alone: the palette,
 * or a note (the only pop-up on this page; its element is in the page only while it shows).
 */
const somethingOpen = () => document.querySelector("dialog[open], .note") !== null;

export function KioskMode(props: { network: Network; tip: () => string | undefined }) {
  const navigate = useNavigate();
  const root = document.documentElement;
  const canFull = document.fullscreenEnabled && typeof root.requestFullscreen === "function";
  const [shown, setShown] = createSignal(false);
  const [full, setFull] = createSignal(document.fullscreenElement !== null);
  let bar: HTMLDivElement | undefined;
  /** When the last block and the last input came, for the reload's calm moment. */
  let lastBlock = Number.NEGATIVE_INFINITY;
  let lastInput = Number.NEGATIVE_INFINITY;

  // The first tip is the page arriving, not a block.
  createEffect(props.tip, (now, before) => {
    if (before !== undefined && now !== undefined && now !== before) lastBlock = Date.now();
  });

  const leave = () => navigate(onNetwork(props.network, paths.home()));
  const toggleFull = () => {
    const done = full() ? document.exitFullscreen() : root.requestFullscreen();
    // Refused (no user gesture, a policy): the button stays as it was, quietly.
    void done.catch(() => undefined);
  };

  onSettled(() => {
    const controls = idleTimer(IDLE_MS, (idle) => {
      setShown(!idle);
      // A button a mouse pressed keeps focus, out of sight once the bar goes: let it go too.
      const focused = document.activeElement;
      if (idle && focused instanceof HTMLElement && bar?.contains(focused)) focused.blur();
    });
    const cursor = idleTimer(IDLE_MS, (idle) => root.classList.toggle(CURSORLESS, idle), false);
    cursor.poke();
    const input = () => {
      lastInput = Date.now();
      controls.poke();
    };

    let at: Point | undefined;
    const onMove = (e: PointerEvent) => {
      if (e.pointerType === "touch") return;
      const now = { x: e.screenX, y: e.screenY };
      const real = moved(at, now);
      at = now;
      if (!real) return;
      cursor.poke();
      input();
    };
    const onDown = (e: PointerEvent) => {
      if (e.pointerType !== "touch") cursor.poke();
      input();
    };
    let fullEnded = Number.NEGATIVE_INFINITY;
    const onKey = (e: KeyboardEvent) => {
      input();
      if (e.key !== "Escape" || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      if (e.isComposing || somethingOpen()) return;
      // In full screen the browser's Escape ends full screen, and only that.
      if (document.fullscreenElement !== null || Date.now() - fullEnded < FULL_ESCAPE_MS) return;
      leave();
    };
    const onFull = () => {
      const on = document.fullscreenElement !== null;
      if (!on) fullEnded = Date.now();
      setFull(on);
    };
    // Keyboard focus in the bar keeps it; a mouse's press leaves it free to go.
    const onFocusIn = (e: FocusEvent) =>
      controls.hold(e.target instanceof Element && e.target.matches(":focus-visible"));
    const onFocusOut = (e: FocusEvent) =>
      controls.hold(e.relatedTarget instanceof Node && bar?.contains(e.relatedTarget) === true);

    document.addEventListener("pointermove", onMove, { passive: true });
    document.addEventListener("pointerdown", onDown, { passive: true });
    // Capture, before a note's own Escape closes it and leaves nothing to tell it was open.
    window.addEventListener("keydown", onKey, true);
    document.addEventListener("fullscreenchange", onFull);
    bar?.addEventListener("focusin", onFocusIn);
    bar?.addEventListener("focusout", onFocusOut);
    const awake = keepAwake();
    const release = watchRelease(() => !calm(Date.now(), lastBlock, lastInput, somethingOpen()));
    return () => {
      controls.stop();
      cursor.stop();
      root.classList.remove(CURSORLESS);
      document.removeEventListener("pointermove", onMove);
      document.removeEventListener("pointerdown", onDown);
      window.removeEventListener("keydown", onKey, true);
      document.removeEventListener("fullscreenchange", onFull);
      bar?.removeEventListener("focusin", onFocusIn);
      bar?.removeEventListener("focusout", onFocusOut);
      awake();
      release();
    };
  });

  return (
    <>
      {/* The header carries the palette's shortcut on every other page. */}
      <PaletteKey typed={() => ""} query={() => ""} keyOnly />
      <div
        ref={bar}
        class={["tv-controls", { "tv-controls--shown": shown() }]}
        role="group"
        aria-label="TV view controls"
      >
        <Show when={canFull}>
          <button
            type="button"
            class="btn tv-controls__btn"
            aria-pressed={full() ? "true" : "false"}
            onClick={toggleFull}
          >
            <svg viewBox="0 0 20 20" aria-hidden="true">
              <path d="M3.5 8V3.5H8M12 3.5h4.5V8M16.5 12v4.5H12M8 16.5H3.5V12" />
            </svg>
            Full screen
          </button>
        </Show>
        <ThemeToggle />
        <button
          type="button"
          class="btn tv-controls__btn"
          onClick={() => {
            if (document.fullscreenElement !== null)
              void document.exitFullscreen().catch(() => undefined);
            leave();
          }}
        >
          <svg viewBox="0 0 20 20" aria-hidden="true">
            <path d="M8 4.5H4.5v11H8M9 10h7.5M13.5 7l3 3-3 3" />
          </svg>
          Leave TV view
        </button>
      </div>
    </>
  );
}

/**
 * Keeps the screen on while the page is visible, asking again each time it is shown, since the
 * browser lets the lock go when it is hidden. Where the API is missing (an insecure origin, an
 * older browser) or refuses, nothing happens and nothing is said. Returns what lets it go.
 */
function keepAwake(): () => void {
  if (!("wakeLock" in navigator)) return () => undefined;
  let lock: WakeLockSentinel | undefined;
  let asking = false;
  let alive = true;
  const ask = async () => {
    if (!alive || asking || document.visibilityState !== "visible") return;
    if (lock !== undefined && !lock.released) return;
    asking = true;
    try {
      const got = await navigator.wakeLock.request("screen");
      if (alive) lock = got;
      else void got.release().catch(() => undefined);
    } catch {
      // Refused (battery saver, a policy, no permission): the screen may sleep, as on any page.
    } finally {
      asking = false;
    }
  };
  const onVisible = () => void ask();
  document.addEventListener("visibilitychange", onVisible);
  void ask();
  return () => {
    alive = false;
    document.removeEventListener("visibilitychange", onVisible);
    void lock?.release().catch(() => undefined);
  };
}

/** The release the server runs now, from `/healthz`; undefined when it cannot be had. */
async function servedRelease(): Promise<Release | undefined> {
  try {
    const res = await fetch(underBase("/healthz"), {
      headers: { accept: "application/json" },
      cache: "no-store",
    });
    return res.ok ? readRelease(await res.json()) : undefined;
  } catch {
    return undefined;
  }
}

/** Reloads for `served` unless this tab already did; without session storage it never does. */
function reloadFor(served: string): boolean {
  try {
    if (!mayReload(sessionStorage.getItem(RELOADED), served)) return false;
    sessionStorage.setItem(RELOADED, served);
  } catch {
    return false;
  }
  window.location.reload();
  return true;
}

/**
 * Asks the server every few minutes which release it runs, and reloads once it runs another than
 * this page, at a moment `busy` says is calm: a busy moment asks again in a few seconds, so the
 * reload always follows straight on an answer and the page is replaced only while the server
 * serves. A failed ask keeps the page and asks again sooner, backing off. Returns what stops it.
 */
function watchRelease(busy: () => boolean): () => void {
  // The page's release: the commit the server wrote into it, and the version the tab first read.
  const revision = document.querySelector('meta[name="revision"]')?.getAttribute("content") ?? "";
  let page: Release | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let alive = true;
  let failures = 0;
  const later = (ms: number) => {
    if (alive) timer = setTimeout(() => void check(), ms);
  };
  const check = async () => {
    page ??= { revision, version: (await loadConfig())?.version ?? "" };
    const served = await servedRelease();
    if (!alive) return;
    if (served === undefined) {
      failures++;
      later(retryDelay(failures));
      return;
    }
    failures = 0;
    if (!changed(page, served)) later(CHECK_MS);
    else if (busy()) later(CALM_RETRY_MS);
    else if (!reloadFor(releaseKey(served))) later(CHECK_MS);
  };
  later(CHECK_MS);
  return () => {
    alive = false;
    clearTimeout(timer);
  };
}
