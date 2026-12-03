import { createSignal, flush, type Setter } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mount } from "../components/test-utils";
import { clearApiCache } from "./api";
import { createPoll } from "./feeds";

let asks = 0;
let start = Date.now();

beforeEach(() => {
  start += 3_600_000;
  vi.useFakeTimers({ now: start, toFake: ["setTimeout", "clearTimeout", "setInterval", "Date"] });
  clearApiCache();
  asks = 0;
  vi.stubGlobal("fetch", () => {
    asks++;
    // Never answers: the poll is switched off while it is out.
    return new Promise<Response>(() => {});
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

let setOn: Setter<boolean> = () => true;
function Probe() {
  const [on, set] = createSignal(true);
  setOn = set;
  createPoll("regtest", "/mempool", 10_000, (v): v is unknown => v !== undefined, on);
  return null;
}

function hide(hidden: boolean) {
  Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
  document.dispatchEvent(new Event("visibilitychange"));
}

describe("createPoll", () => {
  afterEach(() => {
    hide(false);
  });

  it("asks at once when switched on again after an ask it dropped unanswered", () => {
    mount(() => <Probe />, "/regtest/");
    expect(asks).toBe(1);
    setOn(false);
    flush();
    setOn(true);
    flush();
    expect(asks).toBe(2);
  });

  it("waits for the tab to be shown before asking again after a dropped ask", () => {
    mount(() => <Probe />, "/regtest/");
    expect(asks).toBe(1);
    setOn(false);
    flush();
    hide(true);
    setOn(true);
    flush();
    expect(asks).toBe(1);
    hide(false);
    expect(asks).toBe(2);
  });
});
