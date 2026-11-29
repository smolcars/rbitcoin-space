import { expect, test } from "./fixtures";

// A second server on the same node, under BASE_PATH with SITE_NAME set (scripts/e2e.sh,
// docs/CONFIG.md "Site address and name"). Every page, file, API call, live channel and link is
// under the base.
const site = process.env["E2E_BASE_PATH_URL"] ?? "";
const base = new URL(site || "http://x/").pathname;
const NAME = "Example explorer";

test.skip(site === "", "E2E_BASE_PATH_URL is set by scripts/e2e.sh");
test.use({ consoleErrorsAllowed: [/status of (429|503)/] });

test("under a base path the site has its name and every link, file and call stays under it", async ({
  page,
}) => {
  const outside: string[] = [];
  page.on("request", (r) => {
    const url = new URL(r.url());
    const under = url.pathname === base || url.pathname.startsWith(`${base}/`);
    if (url.origin === new URL(site).origin && !under) outside.push(url.pathname);
  });

  // The root of the base is mainnet, which this server does not serve: it moves to regtest.
  await page.goto(site);
  await expect(page).toHaveURL(`${site}/regtest`);
  await expect(page.locator(".brand__word")).toHaveText(NAME);
  await expect(page.locator(".site-footer__name")).toHaveText(NAME);
  await expect(page).toHaveTitle(new RegExp(` \\| ${NAME}$`));
  // The newest blocks arrive over the API and the live channel, both under the base, and link
  // to their pages under it.
  await expect(page.locator(`a[href^="${base}/regtest/block/"]`).first()).toBeVisible();

  // A page loaded cold, deep under the base, loads its files and steps along in the app.
  await page.goto(`${site}/regtest/block/106`);
  const title = page.getByRole("heading", { level: 1 });
  await expect(title).toHaveText("Block 106");
  await page.getByRole("link", { name: /^Next: 107/ }).click();
  await expect(title).toHaveText("Block 107");
  await expect(page).toHaveURL(new RegExp(`^${site}/regtest/block/[0-9a-f]{64}$`));
  await page.getByRole("link", { name: "Decoder" }).click();
  await expect(page).toHaveURL(`${site}/decode`);
  await page.goBack();
  await expect(title).toHaveText("Block 107");

  // The docs are under it too, with their own links and files.
  const docs = page.getByRole("link", { name: "Docs", exact: true });
  await expect(docs).toHaveAttribute("href", `${base}/docs`);
  await page.goto(`${site}/docs`);
  const links = await page
    .locator('a[href^="/"]')
    .evaluateAll((as) => as.map((a) => a.getAttribute("href") ?? ""));
  expect(links.length).toBeGreaterThan(0);
  for (const href of links) expect(href.startsWith(`${base}/`), href).toBe(true);
  await expect(page.locator("link[rel=stylesheet]").first()).toHaveAttribute(
    "href",
    new RegExp(`^${base}/assets/`),
  );

  expect(outside, "requests outside the base path").toEqual([]);
});
