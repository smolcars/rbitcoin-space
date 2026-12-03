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

describe("createPoll", () => {
  it("asks at once when switched on again after an ask it dropped unanswered", () => {
    let setOn: Setter<boolean> = () => true;
    function Probe() {
      const [on, set] = createSignal(true);
      setOn = set;
      createPoll("regtest", "/mempool", 10_000, (v): v is unknown => v !== undefined, on);
      return null;
    }
    mount(() => <Probe />, "/regtest/");
    expect(asks).toBe(1);
    setOn(false);
    flush();
    setOn(true);
    flush();
    expect(asks).toBe(2);
  });
});
