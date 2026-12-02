// The grid's square count and ranks follow its transactions in the same flush: a copy the layout's
// effect wrote showed the new transactions with the old ranks for a frame (EFFECT_RELAY_TEAR).
import { createSignal, flush } from "solid-js";
import { describe, expect, it } from "vitest";
import { mount, shapeChecks } from "../test-utils";
import type { GridTx } from "./layout";
import TxGrid from "./TxGrid";

shapeChecks();

const txs = (n: number): GridTx[] =>
  Array.from({ length: n }, (_, i) => ({ id: i, vsize: 200 + i, fee: 1_000 + i * 50 }));

describe("the grid's squares", () => {
  it("are counted with the transactions they draw, in one flush", () => {
    const [now, setNow] = createSignal(txs(3));
    const el = mount(() => (
      <TxGrid txs={now()} capacity={1_000_000} label="Grid" txid={async () => "a".repeat(64)} />
    ));
    flush();
    const canvas = el.querySelector("canvas");
    expect(canvas?.dataset["squares"]).toBe("3");
    for (const n of [5, 5, 2]) {
      setNow(txs(n));
      flush();
      expect(canvas?.dataset["squares"]).toBe(String(n));
    }
  });
});
