import { flush } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mount } from "../../components/test-utils";
import { FakeSocket } from "../../lib/fakes";
import { Cluster } from "./Cluster";
import type { Relatives } from "./state";

const id = (c: string) => c.repeat(64);
const A = id("a");
const B = id("b");
const C = id("c");
const D = id("d");

/**
 * Multi-chunk cluster:
 *   Chunk 0: A (100 sat, 100 vB) -> B (2500 sat, 100 vB) at 13.0 sat/vB (block 0)
 *   Chunk 1: C (100 sat, 100 vB) -> D (200 sat, 100 vB) at 1.5 sat/vB (block 2)
 *   with C spending A.
 */
const CLUSTER: Relatives = {
  chunk: 1,
  parents: [A],
  children: [D],
  chunks: [
    { fee: 2600, vsize: 200, rate: 13, txs: [A, B] },
    { fee: 300, vsize: 200, rate: 1.5, txs: [C, D] },
  ],
  txs: [
    { txid: A, chunk: 0, fee: 100, vsize: 100, block: 0, parents: [] },
    { txid: B, chunk: 0, fee: 2500, vsize: 100, block: 0, parents: [A] },
    { txid: C, chunk: 1, fee: 100, vsize: 100, block: 2, parents: [A] },
    { txid: D, chunk: 1, fee: 200, vsize: 100, block: 2, parents: [C] },
  ],
};

beforeEach(() => {
  FakeSocket.all = [];
  vi.stubGlobal("WebSocket", FakeSocket);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

const text = (el: Element) => (el.textContent ?? "").replaceAll(/\s+/g, " ").trim();

const open = (relatives: Relatives, txid: string, blocks = 8) =>
  mount(() => <Cluster relatives={relatives} txid={txid} blocks={blocks} />, `/tx/${txid}`);

describe("Cluster panel", () => {
  it("renders the DAG layers, links other transactions, and shows the feerate diagram", () => {
    const host = open(CLUSTER, C);
    expect(text(host)).toContain("4 transactions, 2 chunks, 400 vB");
    expect(text(host)).toContain("This transaction sits in chunk 2.");

    // Other transactions are links; this transaction is not.
    const links = [...host.querySelectorAll<HTMLAnchorElement>(".tx-cluster__node--link")].map(
      (a) => a.getAttribute("href"),
    );
    expect(links).toStrictEqual([`/tx/${A}`, `/tx/${B}`, `/tx/${D}`]);
    expect(host.querySelector(".tx-cluster__node--self")?.textContent).toContain("This tx");

    // Feerate diagram renders both chunk segments and the inner CPFP polylines.
    expect(host.querySelectorAll(".tx-cluster__seg")).toHaveLength(2);
    expect(host.querySelectorAll(".tx-cluster__inner")).toHaveLength(2);
    expect(host.querySelectorAll(".tx-cluster__chunk-row")).toHaveLength(2);
  });

  it("pins and unpins a chunk filter, dimming other chunks", () => {
    const host = open(CLUSTER, C);
    const buttons = [...host.querySelectorAll<HTMLButtonElement>(".tx-cluster__chunk-btn")];
    expect(buttons).toHaveLength(2);
    const chunk1 = buttons[0];
    if (!chunk1) throw new Error("missing chunk 1 button");

    chunk1.click();
    flush();
    expect(chunk1.getAttribute("aria-pressed")).toBe("true");
    // C and D (chunk 1) are dimmed while chunk 0 is pinned.
    expect(host.querySelectorAll(".tx-cluster__node.is-dim")).toHaveLength(2);

    chunk1.click();
    flush();
    expect(chunk1.getAttribute("aria-pressed")).toBe("false");
    expect(host.querySelectorAll(".tx-cluster__node.is-dim")).toHaveLength(0);
  });

  it("uses live fee presets for cluster-aware CPFP and switches to RBF with descendant warning", () => {
    const host = open(CLUSTER, C);
    const ws = FakeSocket.last();
    ws.hello({ network: "mainnet" });
    ws.receive({
      topic: "fees",
      type: "fees",
      source: "projected",
      levels: [
        { name: "high", blocks: 1, minutes: 10, rate: 5000 },
        { name: "medium", blocks: 3, minutes: 30, rate: 2500 },
        { name: "low", blocks: 6, minutes: 60, rate: 1000 },
        { name: "no_rush", blocks: 144, minutes: 1440, rate: 150 },
      ],
    });
    flush();

    // Defaults to Next block (5.00 sat/vB) CPFP with 141 vB child:
    // C (100 sat, 100 vB) + 141 vB child at 5 sat/vB => 5 * 241 - 100 = 1105 sats.
    // Parent A is already in chunk 0 (13 sat/vB >= 5), so it is not subsidized twice!
    const result = () => text(host.querySelector(".tx-cluster__result") as Element);
    expect(result()).toContain("Add a 141 vB child paying 1 105 sats");
    expect(result()).toContain("1 ancestor is already in a higher-fee chunk");
    expect(host.querySelector(".tx-cluster__bump-ray")).not.toBeNull();

    // Selecting 1 hour (1.00 sat/vB) reports already met (chunk 1 pays 1.50 sat/vB).
    const lowBtn = [...host.querySelectorAll<HTMLButtonElement>(".tx-cluster__choices .btn")].find(
      (b) => b.textContent?.includes("1 hour"),
    );
    if (!lowBtn) throw new Error("missing 1 hour button");
    lowBtn.click();
    flush();
    expect(result()).toContain("Already at or above 1.00 sat/vB");
    expect(host.querySelector(".tx-cluster__bump-ray")).toBeNull();

    // Switching to RBF at Next block (5.00 sat/vB) warns about dropping descendant D.
    const nextBtn = [...host.querySelectorAll<HTMLButtonElement>(".tx-cluster__choices .btn")].find(
      (b) => b.textContent?.includes("Next block"),
    );
    const rbfBtn = [...host.querySelectorAll<HTMLButtonElement>(".tx-cluster__choices .btn")].find(
      (b) => b.textContent === "RBF",
    );
    if (!nextBtn || !rbfBtn) throw new Error("missing buttons");
    nextBtn.click();
    rbfBtn.click();
    flush();
    expect(result()).toContain("Replace this 100 vB transaction with a fee of 500 sats");
    expect(result()).toContain("Replacing this transaction drops 1 unconfirmed descendant");
  });

  it("validates custom rate and child size inputs cleanly", () => {
    const host = open(CLUSTER, C);
    const rateInput = host.querySelector<HTMLInputElement>("#tx-bump-rate");
    if (!rateInput) throw new Error("missing custom rate input");
    rateInput.value = "-5";
    rateInput.dispatchEvent(new Event("input", { bubbles: true }));
    flush();
    expect(text(host.querySelector(".tx-cluster__result") as Element)).toContain(
      "Enter a target fee rate above 0",
    );
  });
});
