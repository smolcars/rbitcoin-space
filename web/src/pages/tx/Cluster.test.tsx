import { createSignal, flush } from "solid-js";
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
  it("renders the DAG layers, links other transactions, and omits aria-live on the estimator result", () => {
    const host = open(CLUSTER, C);
    expect(text(host)).toContain("4 transactions, 2 chunks, 400 vB");
    expect(text(host)).toContain("This transaction sits in chunk 2.");

    // Other transactions are links; this transaction is not.
    const links = [...host.querySelectorAll<HTMLAnchorElement>(".tx-cluster__node--link")].map(
      (a) => a.getAttribute("href"),
    );
    expect(links).toStrictEqual([`/tx/${A}`, `/tx/${B}`, `/tx/${D}`]);
    expect(host.querySelector(".tx-cluster__node--self")?.textContent).toContain("This tx");
    // Direct parent spends and plotted chunk fees / inner steps are exposed in text for screen readers.
    expect(host.querySelector(".tx-cluster__node--self")?.textContent).toContain("spends aaaaaa");
    expect(text(host.querySelector(".tx-cluster__chunk-list") as Element)).toContain(
      "2 600 sats (cumulative 2 600 sats at 200 vB); member steps: 100 sats at 100 vB",
    );

    // Feerate diagram renders both chunk segments and the inner CPFP polylines.
    expect(host.querySelectorAll(".tx-cluster__seg")).toHaveLength(2);
    expect(host.querySelectorAll(".tx-cluster__inner")).toHaveLength(2);
    expect(host.querySelectorAll(".tx-cluster__chunk-row")).toHaveLength(2);

    // Live fee ticks must not interrupt screen readers (docs/DESIGN.md).
    expect(host.querySelector(".tx-cluster__result")?.hasAttribute("aria-live")).toBe(false);
  });

  it("pins and unpins a chunk highlight, and drops a stale pin if the cluster shrinks", () => {
    const [rel, setRel] = createSignal<Relatives>(CLUSTER);
    const host = mount(() => <Cluster relatives={rel()} txid={C} blocks={8} />, `/tx/${C}`);
    const buttons = [...host.querySelectorAll<HTMLButtonElement>(".tx-cluster__chunk-btn")];
    expect(buttons).toHaveLength(2);
    const chunk2 = buttons[1];
    if (!chunk2) throw new Error("missing chunk 2 button");

    chunk2.click();
    flush();
    expect(chunk2.getAttribute("aria-pressed")).toBe("true");
    // A and B (chunk 0) are softened while chunk 1 is pinned.
    expect(host.querySelectorAll(".tx-cluster__node.is-muted")).toHaveLength(2);

    // Chunk 0 confirms and disappears; remaining single chunk is now index 0.
    // The stale pin at index 1 must clear permanently, even if a second chunk arrives later.
    setRel({
      chunk: 0,
      parents: [],
      children: [D],
      chunks: [{ fee: 300, vsize: 200, rate: 1.5, txs: [C, D] }],
      txs: [
        { txid: C, chunk: 0, fee: 100, vsize: 100, block: 1, parents: [] },
        { txid: D, chunk: 0, fee: 200, vsize: 100, block: 1, parents: [C] },
      ],
    });
    flush();
    expect(host.querySelectorAll(".tx-cluster__node.is-muted")).toHaveLength(0);

    // Growing back to 2 chunks must not zombie-activate the cleared pin.
    setRel(structuredClone(CLUSTER));
    flush();
    expect(host.querySelectorAll(".tx-cluster__node.is-muted")).toHaveLength(0);
    expect(
      [...host.querySelectorAll<HTMLButtonElement>(".tx-cluster__chunk-btn")].every(
        (b) => b.getAttribute("aria-pressed") === "false",
      ),
    ).toBe(true);
  });

  it("keeps DOM identity and keyboard focus on chunk buttons and DAG links across refreshes", () => {
    const [rel, setRel] = createSignal<Relatives>(CLUSTER);
    const host = mount(() => <Cluster relatives={rel()} txid={C} blocks={8} />, `/tx/${C}`);

    const chunkBtn = host.querySelector<HTMLButtonElement>(".tx-cluster__chunk-btn");
    if (!chunkBtn) throw new Error("missing chunk button");
    chunkBtn.focus();
    expect(document.activeElement).toBe(chunkBtn);

    setRel(structuredClone(CLUSTER));
    flush();
    expect(document.activeElement).toBe(chunkBtn);

    const cardLink = host.querySelector<HTMLAnchorElement>(".tx-cluster__node--link");
    if (!cardLink) throw new Error("missing DAG link");
    cardLink.focus();
    expect(document.activeElement).toBe(cardLink);

    setRel(structuredClone(CLUSTER));
    flush();
    expect(document.activeElement).toBe(cardLink);
  });

  it("restores focus when a DAG card moves layers and updates its chunk highlight on refresh", async () => {
    // Chain A -> B -> C -> D viewed on C's page, in 3 chunks: [A], [B, C], [D] -> actually
    // put B in chunk 2 (index 2) first so we can also verify chunk highlight reassignment.
    const chain4: Relatives = {
      chunk: 1,
      parents: [B],
      children: [D],
      chunks: [
        { fee: 1000, vsize: 100, rate: 10, txs: [A] },
        { fee: 600, vsize: 200, rate: 3, txs: [C, D] },
        { fee: 100, vsize: 100, rate: 1, txs: [B] },
      ],
      txs: [
        { txid: A, chunk: 0, fee: 1000, vsize: 100, block: 0, parents: [] },
        { txid: C, chunk: 1, fee: 100, vsize: 100, block: 1, parents: [B] },
        { txid: D, chunk: 1, fee: 500, vsize: 100, block: 1, parents: [C] },
        { txid: B, chunk: 2, fee: 100, vsize: 100, block: 2, parents: [A] },
      ],
    };
    const [rel, setRel] = createSignal<Relatives>(chain4);
    const host = mount(() => <Cluster relatives={rel()} txid={C} blocks={8} />, `/tx/${C}`);

    const linkB = host.querySelector<HTMLAnchorElement>(`a[data-cluster-txid="${B}"]`);
    if (!linkB) throw new Error("missing B link");
    linkB.focus();
    flush();
    expect(document.activeElement).toBe(linkB);
    expect(linkB.classList.contains("is-lit")).toBe(true);

    // First: B stays in Layer 2, but moves from Chunk 3 (idx 2) into Chunk 2 (idx 1) with C & D.
    setRel({
      ...chain4,
      chunks: [
        { fee: 1000, vsize: 100, rate: 10, txs: [A] },
        { fee: 700, vsize: 300, rate: 2.33, txs: [B, C, D] },
      ],
      txs: [
        { txid: A, chunk: 0, fee: 1000, vsize: 100, block: 0, parents: [] },
        { txid: B, chunk: 1, fee: 100, vsize: 100, block: 1, parents: [A] },
        { txid: C, chunk: 1, fee: 100, vsize: 100, block: 1, parents: [B] },
        { txid: D, chunk: 1, fee: 500, vsize: 100, block: 1, parents: [C] },
      ],
    });
    flush();
    expect(document.activeElement).toBe(linkB);
    expect(linkB.classList.contains("is-lit")).toBe(true);
    expect(host.querySelector(`[data-cluster-txid="${C}"]`)?.classList.contains("is-lit")).toBe(
      true,
    );

    // Second: A confirms and leaves the cluster, moving B from Layer 2 to Layer 1.
    // Simulate Chromium firing `blur` on the old link while it is still connected during removal:
    // focus must still move onto B's surviving link in Layer 1 after microtasks settle.
    linkB.dispatchEvent(new FocusEvent("blur"));
    setRel({
      chunk: 0,
      parents: [B],
      children: [D],
      chunks: [{ fee: 700, vsize: 300, rate: 2.33, txs: [B, C, D] }],
      txs: [
        { txid: B, chunk: 0, fee: 100, vsize: 100, block: 1, parents: [] },
        { txid: C, chunk: 0, fee: 100, vsize: 100, block: 1, parents: [B] },
        { txid: D, chunk: 0, fee: 500, vsize: 100, block: 1, parents: [C] },
      ],
    });
    flush();
    await Promise.resolve();
    const movedB = host.querySelector<HTMLAnchorElement>(`a[data-cluster-txid="${B}"]`);
    expect(movedB).not.toBeNull();
    expect(document.activeElement).toBe(movedB);
    expect(movedB?.classList.contains("is-lit")).toBe(true);

    // Real user blur on a still-connected link clears focus highlight once microtasks flush.
    movedB?.blur();
    movedB?.dispatchEvent(new FocusEvent("blur"));
    await Promise.resolve();
    flush();
    expect(movedB?.classList.contains("is-lit")).toBe(false);
  });

  it("clears a card hover highlight when that card is recreated in another layer", () => {
    const chain4: Relatives = {
      chunk: 1,
      parents: [B],
      children: [D],
      chunks: [
        { fee: 1000, vsize: 100, rate: 10, txs: [A] },
        { fee: 700, vsize: 300, rate: 2.33, txs: [B, C, D] },
      ],
      txs: [
        { txid: A, chunk: 0, fee: 1000, vsize: 100, block: 0, parents: [] },
        { txid: B, chunk: 1, fee: 100, vsize: 100, block: 1, parents: [A] },
        { txid: C, chunk: 1, fee: 100, vsize: 100, block: 1, parents: [B] },
        { txid: D, chunk: 1, fee: 500, vsize: 100, block: 1, parents: [C] },
      ],
    };
    const [rel, setRel] = createSignal<Relatives>(chain4);
    const host = mount(() => <Cluster relatives={rel()} txid={C} blocks={8} />, `/tx/${C}`);

    const linkD = host.querySelector<HTMLAnchorElement>(`a[data-cluster-txid="${D}"]`);
    if (!linkD) throw new Error("missing D link");
    linkD.dispatchEvent(new MouseEvent("mouseenter"));
    flush();
    expect(linkD.classList.contains("is-lit")).toBe(true);
    expect(host.querySelectorAll(".tx-cluster__node.is-muted")).toHaveLength(1);

    // A confirms, shifting B/C/D up one layer without delivering `mouseleave` to the old D link.
    setRel({
      chunk: 0,
      parents: [B],
      children: [D],
      chunks: [
        { fee: 600, vsize: 200, rate: 3, txs: [B, C] },
        { fee: 100, vsize: 100, rate: 1, txs: [D] },
      ],
      txs: [
        { txid: B, chunk: 0, fee: 100, vsize: 100, block: 1, parents: [] },
        { txid: C, chunk: 0, fee: 500, vsize: 100, block: 1, parents: [B] },
        { txid: D, chunk: 1, fee: 100, vsize: 100, block: 2, parents: [C] },
      ],
    });
    flush();
    expect(host.querySelectorAll(".tx-cluster__node.is-lit")).toHaveLength(0);
    expect(host.querySelectorAll(".tx-cluster__node.is-muted")).toHaveLength(0);
  });

  it("disallows CPFP on a version 3 (TRUC) child and allows RBF instead", () => {
    const trucPair: Relatives = {
      chunk: 0,
      parents: [A],
      children: [],
      chunks: [{ fee: 400, vsize: 200, rate: 2, txs: [A, B] }],
      txs: [
        { txid: A, chunk: 0, fee: 100, vsize: 100, block: 1, parents: [] },
        { txid: B, chunk: 0, fee: 300, vsize: 100, block: 1, parents: [A] },
      ],
    };
    const host = mount(
      () => <Cluster relatives={trucPair} txid={B} blocks={8} version={3} />,
      `/tx/${B}`,
    );
    const result = () => text(host.querySelector(".tx-cluster__result") as Element);
    expect(result()).toContain("cannot have an unconfirmed child");
    expect(result()).toContain("switch to RBF");

    const rbfBtn = [...host.querySelectorAll<HTMLButtonElement>(".tx-cluster__choices .btn")].find(
      (b) => b.textContent === "RBF",
    );
    if (!rbfBtn) throw new Error("missing RBF button");
    rbfBtn.click();
    flush();
    expect(result()).toContain("Replace this 100 vB transaction with a fee of");
  });

  it("uses live fee presets, keeps button focus across fee updates, and handles four-digit rates", () => {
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

    const result = () => text(host.querySelector(".tx-cluster__result") as Element);
    expect(result()).toContain("Add a 141 vB child paying 1 105 sats");
    expect(result()).toContain("1 ancestor is already in a higher-fee chunk");
    expect(host.querySelector(".tx-cluster__bump-ray")).not.toBeNull();

    // Focus Next block button, then push a live four-digit fee spike (1234.5 sat/vB):
    // the button must stay focused (same DOM node) and compute a valid numeric bump (never NaN).
    const nextBtn = [...host.querySelectorAll<HTMLButtonElement>(".tx-cluster__choices .btn")].find(
      (b) => b.textContent?.includes("Next block"),
    );
    if (!nextBtn) throw new Error("missing Next block button");
    nextBtn.focus();
    expect(document.activeElement).toBe(nextBtn);

    ws.receive({
      topic: "fees",
      type: "fees",
      source: "projected",
      levels: [
        { name: "high", blocks: 1, minutes: 10, rate: 1_234_500 },
        { name: "medium", blocks: 3, minutes: 30, rate: 600_000 },
        { name: "low", blocks: 6, minutes: 60, rate: 1000 },
        { name: "no_rush", blocks: 144, minutes: 1440, rate: 150 },
      ],
    });
    flush();
    expect(document.activeElement).toBe(nextBtn);
    expect(nextBtn.textContent).toContain("1\u202F235");
    expect(result()).toContain("Add a 141 vB child paying");
    expect(result()).not.toContain("Enter a target fee rate");

    // Converging rates (Next block and 30 min both 5.00 sat/vB) must keep a focused 30 min button.
    const medBtn = [...host.querySelectorAll<HTMLButtonElement>(".tx-cluster__choices .btn")].find(
      (b) => b.textContent?.includes("30 min"),
    );
    if (!medBtn) throw new Error("missing 30 min button");
    medBtn.focus();
    ws.receive({
      topic: "fees",
      type: "fees",
      source: "projected",
      levels: [
        { name: "high", blocks: 1, minutes: 10, rate: 5000 },
        { name: "medium", blocks: 3, minutes: 30, rate: 5000 },
        { name: "low", blocks: 6, minutes: 60, rate: 1000 },
        { name: "no_rush", blocks: 144, minutes: 1440, rate: 150 },
      ],
    });
    flush();
    expect(document.activeElement).toBe(medBtn);

    // Selecting 1 hour (1.00 sat/vB) reports already met (chunk 1 pays 1.50 sat/vB).
    const lowBtn = [...host.querySelectorAll<HTMLButtonElement>(".tx-cluster__choices .btn")].find(
      (b) => b.textContent?.includes("1 hour"),
    );
    if (!lowBtn) throw new Error("missing 1 hour button");
    lowBtn.click();
    flush();
    expect(result()).toContain("Already at or above 1.00 sat/vB");
    expect(host.querySelector(".tx-cluster__bump-ray")).toBeNull();

    // Switching to RBF at Next block warns about dropping descendant D.
    nextBtn.click();
    const rbfBtn = [...host.querySelectorAll<HTMLButtonElement>(".tx-cluster__choices .btn")].find(
      (b) => b.textContent === "RBF",
    );
    if (!rbfBtn) throw new Error("missing RBF button");
    rbfBtn.click();
    flush();
    expect(result()).toContain("Replace this 100 vB transaction with a fee of");
    expect(result()).toContain("Replacing this transaction drops 1 unconfirmed descendant");
  });

  it("validates custom rate inputs cleanly, accepting comma decimals and rejecting hex", () => {
    const host = open(CLUSTER, C);
    const rateInput = host.querySelector<HTMLInputElement>("#tx-bump-rate");
    if (!rateInput) throw new Error("missing custom rate input");
    rateInput.value = "0x10";
    rateInput.dispatchEvent(new Event("input", { bubbles: true }));
    flush();
    expect(text(host.querySelector(".tx-cluster__result") as Element)).toContain(
      "Enter a target fee rate above 0",
    );

    rateInput.value = "5,5";
    rateInput.dispatchEvent(new Event("input", { bubbles: true }));
    flush();
    expect(text(host.querySelector(".tx-cluster__result") as Element)).toContain(
      "Add a 141 vB child paying",
    );

    // Editing Custom before the first fees message arrives must keep Custom selected when presets arrive.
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
    expect(host.querySelector<HTMLInputElement>("#tx-bump-rate")?.value).toBe("5,5");
  });

  it("states the version 3 (TRUC) child requirement on a v3 parent CPFP quote", () => {
    const trucPair: Relatives = {
      chunk: 0,
      parents: [],
      children: [B],
      chunks: [{ fee: 400, vsize: 200, rate: 2, txs: [A, B] }],
      txs: [
        { txid: A, chunk: 0, fee: 100, vsize: 100, block: 1, parents: [] },
        { txid: B, chunk: 0, fee: 300, vsize: 100, block: 1, parents: [A] },
      ],
    };
    const host = mount(
      () => <Cluster relatives={trucPair} txid={A} blocks={8} version={3} />,
      `/tx/${A}`,
    );
    expect(text(host.querySelector(".tx-cluster__result") as Element)).toContain(
      "Add a 141 vB version 3 (TRUC) child paying",
    );
  });
});
