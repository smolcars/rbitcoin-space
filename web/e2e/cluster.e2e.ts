import { chain, expect, PROJECTION_LAG_MS, test } from "./fixtures";
import { smallTargets } from "./targets";

test("an unconfirmed CPFP pair shows the Cluster DAG, feerate diagram, and bump estimator", async ({
  page,
}) => {
  await page.goto(`/regtest/tx/${chain.txs.cpfp_parent}`);
  const cluster = page.getByRole("region", { name: "Cluster" });
  await expect(cluster).toBeVisible({ timeout: PROJECTION_LAG_MS });
  await expect(cluster).toContainText("2 transactions, 1 chunk");

  // Parent is marked as "This tx"; child is linked and sits strictly below the parent in the DAG.
  const selfCard = cluster.locator(".tx-cluster__node--self");
  const childLink = cluster.locator(".tx-cluster__node--link");
  await expect(selfCard).toContainText("This tx");
  await expect(childLink).toHaveAttribute("href", `/regtest/tx/${chain.txs.cpfp_child}`);
  const parentBox = await selfCard.boundingBox();
  const childBox = await childLink.boundingBox();
  if (!parentBox || !childBox) throw new Error("missing DAG cards");
  expect(parentBox.y + parentBox.height).toBeLessThan(childBox.y);

  // The SVG edge layer drew the parent -> child arrow and the feerate diagram drew the chunk & inner step.
  await expect(cluster.locator(".tx-cluster__edge")).toHaveCount(1);
  await expect(cluster.locator(".tx-cluster__seg")).toHaveCount(1);
  await expect(cluster.locator(".tx-cluster__inner")).toHaveCount(1);

  // Entering a higher custom target rate computes a CPFP child fee and draws the bump ray.
  await cluster.getByRole("button", { name: "Custom" }).first().click();
  const rateInput = cluster.getByLabel("Target fee rate in sat per vB");
  await rateInput.fill("50");
  await expect(cluster.locator(".tx-cluster__result")).toContainText("Add a 141 vB child paying");
  await expect(cluster.locator(".tx-cluster__bump-ray")).toHaveCount(1);

  // Switching to RBF warns about dropping the unconfirmed child.
  await cluster.getByRole("button", { name: "RBF", exact: true }).click();
  await expect(cluster.locator(".tx-cluster__result")).toContainText(
    "Replacing this transaction drops 1 unconfirmed descendant",
  );
});

test("a standalone unconfirmed transaction does not render the Cluster panel", async ({ page }) => {
  await page.goto(`/regtest/tx/${chain.txs.payment}`);
  await expect(page.getByRole("link", { name: "Next block", exact: true })).toBeVisible({
    timeout: PROJECTION_LAG_MS,
  });
  await expect(page.getByRole("region", { name: "Cluster" })).toHaveCount(0);
});

test.describe("multi-chunk cluster on a phone", () => {
  test.use({
    hasTouch: true,
    ...(process.env["E2E_ENGINE"] === "firefox" ? {} : { isMobile: true }),
  });

  test("filters chunks, skips already-lifted ancestors, and holds touch targets", async ({
    page,
  }) => {
    const self = chain.txs.cpfp_child;
    const parent = chain.txs.cpfp_parent;
    const sibling = "b".repeat(64);
    const child = "d".repeat(64);
    await page.route(`**/app/tx/${self}/relatives`, (route) =>
      route.fulfill({
        json: {
          txid: self,
          stale: false,
          chunk: 1,
          parents: [parent],
          children: [child],
          chunks: [
            { fee: 2600, vsize: 200, rate: 13_000, txs: [parent, sibling] },
            { fee: 300, vsize: 200, rate: 1500, txs: [self, child] },
          ],
          txs: [
            { txid: parent, chunk: 0, time: 1, fee: 100, vsize: 100, block: 0, parents: [] },
            {
              txid: sibling,
              chunk: 0,
              time: 1,
              fee: 2500,
              vsize: 100,
              block: 0,
              parents: [parent],
            },
            { txid: self, chunk: 1, time: 1, fee: 100, vsize: 100, block: 2, parents: [parent] },
            { txid: child, chunk: 1, time: 1, fee: 200, vsize: 100, block: 2, parents: [self] },
          ],
        },
      }),
    );

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`/regtest/tx/${self}`);
    const cluster = page.getByRole("region", { name: "Cluster" });
    await expect(cluster).toBeVisible({ timeout: PROJECTION_LAG_MS });
    await expect(cluster).toContainText("4 transactions, 2 chunks, 400 vB");

    // Pinning Chunk 1 softens the two transactions in Chunk 2 while keeping text legible.
    const chunk1 = cluster.getByRole("button", { name: "Chunk 1" });
    await chunk1.click();
    await expect(chunk1).toHaveAttribute("aria-pressed", "true");
    await expect(cluster.locator(".tx-cluster__node.is-muted")).toHaveCount(2);
    await chunk1.click();

    // At 5 sat/vB, parent is already lifted by chunk 0 (13 sat/vB) so only self (100 vB) is lifted.
    await cluster.getByRole("button", { name: "Custom" }).first().click();
    await cluster.getByLabel("Target fee rate in sat per vB").fill("5");
    await expect(cluster.locator(".tx-cluster__result")).toContainText(
      "1 ancestor is already in a higher-fee chunk",
    );
    await expect(cluster.locator(".tx-cluster__result")).toContainText("1\u202F105 sats");

    // Every control in the Cluster panel meets the 44 px touch-target rule on a phone.
    expect(await smallTargets(page, ".tx-cluster")).toStrictEqual([]);
  });
});

test("keeps keyboard focus on a DAG card across a layer move in real Chromium", async ({
  page,
}) => {
  const self = chain.txs.cpfp_child;
  const a = "a".repeat(64);
  const b = chain.txs.cpfp_parent;
  const d = "d".repeat(64);
  let phase = 0;

  await page.route(`**/app/tx/${self}/relatives`, (route) => {
    if (phase === 0) {
      return route.fulfill({
        json: {
          txid: self,
          stale: false,
          chunk: 1,
          parents: [b],
          children: [d],
          chunks: [
            { fee: 1000, vsize: 100, rate: 10_000, txs: [a] },
            { fee: 700, vsize: 300, rate: 2333, txs: [b, self, d] },
          ],
          txs: [
            { txid: a, chunk: 0, time: 1, fee: 1000, vsize: 100, block: 0, parents: [] },
            { txid: b, chunk: 1, time: 1, fee: 100, vsize: 100, block: 1, parents: [a] },
            { txid: self, chunk: 1, time: 1, fee: 100, vsize: 100, block: 1, parents: [b] },
            { txid: d, chunk: 1, time: 1, fee: 500, vsize: 100, block: 1, parents: [self] },
          ],
        },
      });
    }
    return route.fulfill({
      json: {
        txid: self,
        stale: false,
        chunk: 0,
        parents: [b],
        children: [d],
        chunks: [{ fee: 700, vsize: 300, rate: 2333, txs: [b, self, d] }],
        txs: [
          { txid: b, chunk: 0, time: 1, fee: 100, vsize: 100, block: 1, parents: [] },
          { txid: self, chunk: 0, time: 1, fee: 100, vsize: 100, block: 1, parents: [b] },
          { txid: d, chunk: 0, time: 1, fee: 500, vsize: 100, block: 1, parents: [self] },
        ],
      },
    });
  });

  await page.goto(`/regtest/tx/${self}`);
  const cluster = page.getByRole("region", { name: "Cluster" });
  await expect(cluster).toBeVisible({ timeout: PROJECTION_LAG_MS });
  await expect(cluster).toContainText("4 transactions, 2 chunks");

  const linkB = cluster.locator(`a[data-cluster-txid="${b}"]`);
  await linkB.focus();
  await expect(linkB).toBeFocused();
  await expect(linkB).toHaveClass(/is-lit/);

  // A confirms and leaves the cluster, shifting B from layer 2 up to layer 1.
  phase = 1;
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await expect(cluster).toContainText("3 transactions, 1 chunk");

  // Focus and chunk highlight must survive the layer move in Chromium (never drop to BODY).
  const movedB = cluster.locator(`a[data-cluster-txid="${b}"]`);
  await expect(movedB).toBeFocused();
  await expect(movedB).toHaveClass(/is-lit/);
});
