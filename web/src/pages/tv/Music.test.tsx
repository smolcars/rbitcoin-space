import { createSignal, flush, type Setter, Show } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mount, waitFor } from "../../components/test-utils";
import { CHECK_MS, MusicToggle } from "./Music";
import type { Music } from "./music/music";

/** The fake engine: each call recorded, and whether the browser lets it sound. */
const fake = vi.hoisted(() => {
  const calls: string[] = [];
  const state = { allowed: true, ctx: "none" as AudioContextState | "none" };
  return { calls, state, made: 0 };
});

vi.mock(import("./music/music"), () => ({
  createMusic: (): Music => {
    fake.made++;
    let playing = false;
    return {
      start: () => {
        fake.calls.push("start");
        playing = true;
        fake.state.ctx = fake.state.allowed ? "running" : "suspended";
      },
      stop: () => {
        fake.calls.push("stop");
        playing = false;
        fake.state.ctx = "none";
      },
      setVolume: () => undefined,
      setFees: (r) => fake.calls.push(`fees ${String(r)}`),
      setArrivals: (v) => fake.calls.push(`arrivals ${String(v)}`),
      block: () => fake.calls.push("block"),
      playing: () => playing,
      stats: () => ({ voices: 0, late: 0, state: fake.state.ctx }),
    };
  },
}));

let setTip: Setter<string | undefined>;
let setFees: Setter<number | undefined>;
let setArrivals: Setter<number | undefined>;
let setShown: Setter<boolean>;
let setOpen: Setter<boolean>;

function Probe() {
  const [tip, a] = createSignal<string | undefined>("t0");
  const [fees, b] = createSignal<number | undefined>(3);
  const [arrivals, c] = createSignal<number | undefined>(900);
  const [shown, d] = createSignal(false);
  const [open, e] = createSignal(true);
  setTip = a;
  setFees = b;
  setArrivals = c;
  setShown = d;
  setOpen = e;
  return (
    <Show when={open()}>
      <MusicToggle controls={shown} tip={tip} fees={fees} arrivals={arrivals} />
    </Show>
  );
}

const button = () => {
  const b = document.querySelector<HTMLButtonElement>("button");
  if (!b) throw new Error("no button");
  return b;
};
const press = async () => {
  button().click();
  await vi.advanceTimersByTimeAsync(0);
  flush();
};
const settle = async (ms = CHECK_MS) => {
  await vi.advanceTimersByTimeAsync(ms);
  flush();
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  fake.calls.length = 0;
  fake.state.allowed = true;
  fake.state.ctx = "none";
  fake.made = 0;
  localStorage.clear();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("the TV view's music toggle", () => {
  it("loads nothing until the controls show or it is pressed", async () => {
    mount(() => <Probe />, "/regtest/tv");
    await settle();
    expect(fake.made).toBe(0);
    expect(button().getAttribute("aria-pressed")).toBe("false");
    expect(button().dataset["music"]).toBe("off");
  });

  it("starts on a press with the current figures, and stops on the next", async () => {
    mount(() => <Probe />, "/regtest/tv");
    await press();
    await waitFor(() => expect(fake.calls).toContain("start"));
    expect(fake.calls).toStrictEqual(["fees 3", "arrivals 900", "start"]);
    expect(button().getAttribute("aria-pressed")).toBe("true");
    await settle();
    expect(button().dataset["music"]).toBe("playing");

    await press();
    expect(fake.calls.at(-1)).toBe("stop");
    expect(button().getAttribute("aria-pressed")).toBe("false");
    expect(button().dataset["music"]).toBe("off");
  });

  it("feeds changes and new tips only while on, never the tip it opened on", async () => {
    mount(() => <Probe />, "/regtest/tv");
    setFees(5);
    setTip("t1");
    flush();
    await press();
    await waitFor(() => expect(fake.calls).toContain("start"));
    fake.calls.length = 0;
    setFees(8);
    setArrivals(1200);
    setTip("t2");
    flush();
    // A value gone (the projection off) is not fed as a number.
    setFees(undefined);
    flush();
    expect(fake.calls).toStrictEqual(["fees 8", "arrivals 1200", "block"]);

    await press();
    fake.calls.length = 0;
    setFees(9);
    setTip("t3");
    flush();
    expect(fake.calls).toStrictEqual([]);
  });

  it("does not ring for the first tip that arrives after it opened", async () => {
    const [tip, set] = createSignal<string | undefined>(undefined);
    mount(
      () => <MusicToggle controls={() => false} tip={tip} fees={() => 1} arrivals={() => 1} />,
      "/regtest/tv",
    );
    await press();
    await waitFor(() => expect(fake.calls).toContain("start"));
    set("first");
    flush();
    expect(fake.calls).not.toContain("block");
    set("second");
    flush();
    expect(fake.calls).toContain("block");
  });

  it("fetches the engine when the controls show, ahead of a press", async () => {
    mount(() => <Probe />, "/regtest/tv");
    setShown(true);
    flush();
    await settle(0);
    // The module is fetched, but no music is made until it is wanted.
    expect(fake.made).toBe(0);
    await press();
    expect(fake.calls).toContain("start");
  });

  it("remembers the choice, and after a reload waits for a press to sound", async () => {
    mount(() => <Probe />, "/regtest/tv");
    await press();
    await waitFor(() => expect(fake.calls).toContain("start"));
    expect(localStorage.getItem("tv-music")).toBe("on");
    setOpen(false);
    flush();
    document.body.replaceChildren();

    // The reload: the browser holds the sound until a press.
    fake.calls.length = 0;
    fake.state.allowed = false;
    mount(() => <Probe />, "/regtest/tv");
    await waitFor(() => expect(fake.calls).toContain("start"));
    expect(button().getAttribute("aria-pressed")).toBe("true");
    await settle();
    expect(button().dataset["music"]).toBe("waiting");

    // Any key on the view is the press.
    fake.state.allowed = true;
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "a" }));
    await settle();
    expect(button().dataset["music"]).toBe("playing");
    expect(fake.calls.filter((c) => c === "start")).toHaveLength(2);

    // Pressing it off forgets the choice.
    await press();
    expect(localStorage.getItem("tv-music")).toBeNull();
  });

  it("starts at once after a reload where the browser lets it sound", async () => {
    localStorage.setItem("tv-music", "on");
    mount(() => <Probe />, "/regtest/tv");
    await waitFor(() => expect(fake.calls).toContain("start"));
    await settle();
    expect(button().dataset["music"]).toBe("playing");
  });

  it("works without storage", async () => {
    vi.stubGlobal("localStorage", {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("blocked");
      },
      removeItem: () => {
        throw new Error("blocked");
      },
    });
    mount(() => <Probe />, "/regtest/tv");
    await press();
    await waitFor(() => expect(fake.calls).toContain("start"));
    await press();
    expect(fake.calls.at(-1)).toBe("stop");
  });

  it("stops when the view is left", async () => {
    mount(() => <Probe />, "/regtest/tv");
    await press();
    await waitFor(() => expect(fake.calls).toContain("start"));
    setOpen(false);
    flush();
    expect(fake.calls.at(-1)).toBe("stop");
    // A key after leaving wakes nothing.
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "a" }));
    expect(fake.calls.at(-1)).toBe("stop");
  });

  it("starts nothing when the view is left while the engine is still loading", async () => {
    localStorage.setItem("tv-music", "on");
    mount(() => <Probe />, "/regtest/tv");
    setOpen(false);
    flush();
    await settle();
    expect(fake.calls).not.toContain("start");
  });
});
