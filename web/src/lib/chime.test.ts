import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** What the page asked of the browser's audio. */
let made: FakeContext[] = [];

const nothing = () => undefined;
const param = () => ({
  value: 0,
  setValueAtTime: nothing,
  linearRampToValueAtTime: nothing,
  exponentialRampToValueAtTime: nothing,
});
/** An audio node: connecting it hands on the next, as the browser's does. */
const node = <T extends object>(rest: T) => ({ connect: <N>(next: N): N => next, ...rest });

const buffer = () => ({});
const gain = () => node({ gain: param() });

/** The browser's audio, recording what was played on it. */
class FakeContext {
  state: "suspended" | "running" = "suspended";
  currentTime = 0;
  sampleRate = 48_000;
  destination = node({});
  tones: number[] = [];
  silent = 0;
  createBuffer = buffer;
  createGain = gain;
  constructor() {
    made.push(this);
  }
  // As in a browser, a change of state takes effect later, in the order it was asked for.
  resume() {
    return Promise.resolve().then(() => {
      this.state = "running";
    });
  }
  suspend() {
    return Promise.resolve().then(() => {
      this.state = "suspended";
    });
  }
  createBufferSource() {
    return node({
      buffer: null,
      start: () => {
        this.silent++;
      },
    });
  }
  createOscillator() {
    const frequency = param();
    return node({
      type: "",
      frequency,
      start: () => {
        this.tones.push(frequency.value);
      },
      stop: nothing,
    });
  }
}

/** The module afresh: it reads the stored choice and holds its context once per page. */
const load = async () => {
  vi.resetModules();
  return import("./chime");
};
const activated = (yes: boolean) =>
  Object.defineProperty(navigator, "userActivation", {
    value: { hasBeenActive: yes, isActive: false },
    configurable: true,
  });
const flush = () =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });

beforeEach(() => {
  made = [];
  vi.stubGlobal("AudioContext", FakeContext);
  localStorage.clear();
  activated(false);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("the confirmation chime", () => {
  it("is on unless the reader turned it off, and remembers that", async () => {
    const first = await load();
    expect(first.chimeOn()).toBe(true);
    first.setChime(false);
    // The module's own Solid, loaded afresh with it.
    const { flush: flushSignals } = await import("solid-js");
    flushSignals();
    expect(first.chimeOn()).toBe(false);
    expect(localStorage.getItem("chime")).toBe("off");
    expect((await load()).chimeOn()).toBe(false);
    (await load()).setChime(true);
    expect(localStorage.getItem("chime")).toBeNull();
  });

  it("makes no sound, and no audio, before the reader has pressed anything", async () => {
    const { chime } = await load();
    chime();
    await flush();
    expect(made).toHaveLength(0);
  });

  it("starts the audio on the first press while armed, then plays two rising notes", async () => {
    const { arm, chime } = await load();
    const disarm = arm();
    document.body.click();
    await flush();
    expect(made).toHaveLength(1);
    expect(made[0]?.silent).toBe(1);
    expect(made[0]?.state).toBe("running");
    // Only the first press: the audio is started once.
    document.body.click();
    expect(made[0]?.silent).toBe(1);
    chime();
    disarm();
    await flush();
    const tones = made[0]?.tones ?? [];
    // Each note and its octave, the second note higher.
    expect(tones).toHaveLength(4);
    expect(tones[2]).toBeGreaterThan(tones[0] ?? Infinity);
    // Leaving the page as it confirms does not cut the chime off.
    expect(made[0]?.state).toBe("running");
  });

  it("plays after a press made before the page was open, as when a link was followed", async () => {
    activated(true);
    const { chime } = await load();
    chime();
    await flush();
    expect(made[0]?.tones).toHaveLength(4);
  });

  it("plays nothing when turned off", async () => {
    activated(true);
    const { chime, setChime } = await load();
    setChime(false);
    chime();
    await flush();
    expect(made.flatMap((c) => c.tones)).toHaveLength(0);
  });

  it("follows the chime turned off or on in another tab", async () => {
    activated(true);
    const { chime } = await load();
    localStorage.setItem("chime", "off");
    window.dispatchEvent(new StorageEvent("storage", { key: "chime" }));
    chime();
    await flush();
    expect(made.flatMap((c) => c.tones)).toHaveLength(0);
    localStorage.removeItem("chime");
    window.dispatchEvent(new StorageEvent("storage", { key: "chime" }));
    chime();
    await flush();
    expect(made.flatMap((c) => c.tones)).toHaveLength(4);
  });

  it("drops a chime the browser lets start only much later, as after the next press", async () => {
    activated(true);
    const { chime } = await load();
    // Asked at 0; the audio starts at 5 s, when the reader may be on another page.
    const now = vi.spyOn(Date, "now").mockReturnValueOnce(0).mockReturnValue(5000);
    chime();
    await flush();
    now.mockRestore();
    expect(made.flatMap((c) => c.tones)).toHaveLength(0);
  });

  it("lets the audio rest when the page stops waiting without a chime", async () => {
    const { arm } = await load();
    const disarm = arm();
    document.body.click();
    await flush();
    disarm();
    await flush();
    expect(made[0]?.state).toBe("suspended");
  });

  it("lets the audio rest when the press that started it also ends the wait", async () => {
    const { arm } = await load();
    const disarm = arm();
    // Turning the chime off, or following a link away, in the very press that starts the audio.
    document.body.click();
    disarm();
    await flush();
    expect(made[0]?.state).toBe("suspended");
  });

  it("does nothing in a browser without Web Audio", async () => {
    vi.stubGlobal("AudioContext", undefined);
    activated(true);
    const { arm, chime } = await load();
    const disarm = arm();
    document.body.click();
    expect(() => chime()).not.toThrow();
    disarm();
  });
});
