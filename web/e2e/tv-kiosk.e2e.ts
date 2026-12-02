// The TV view left running on a wall screen: controls on input, the cursor, Escape, the palette's
// shortcut and the reload after a deploy (docs/DESIGN.md "TV view").
import type { Page } from "@playwright/test";
import { CHECK_MS, IDLE_MS } from "../src/pages/tv/kiosk";
import { expect, test } from "./fixtures";

/** The view has its data: the rail names the newest block. */
const ready = (page: Page) =>
  expect(
    page.getByRole("region", { name: "Since the last block" }).getByText(/^Block /),
  ).toBeVisible();
const controls = (page: Page) => page.getByRole("group", { name: "TV view controls" });

test.use({ viewport: { width: 1920, height: 1080 } });

test("shows its controls on a key, and hides them 3 s after the last input", async ({ page }) => {
  await page.clock.install();
  await page.goto("/regtest/tv");
  await ready(page);
  await expect(controls(page)).toBeHidden();
  await page.keyboard.press("Shift");
  await expect(controls(page)).toBeVisible();
  await expect(controls(page).getByRole("button", { name: "Leave TV view" })).toBeVisible();
  await expect(
    controls(page).getByRole("button", { name: /Switch to (dark|light) theme/ }),
  ).toBeVisible();
  await page.clock.runFor(IDLE_MS - 200);
  await expect(controls(page)).toBeVisible();
  await page.clock.runFor(400);
  await expect(controls(page)).toBeHidden();

  // Keyboard focus in the bar keeps it for as long as it stays there.
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  await expect(controls(page).getByRole("button").first()).toBeFocused();
  await page.clock.runFor(IDLE_MS * 3);
  await expect(controls(page)).toBeVisible();
});

test("hides the cursor after 3 s without movement, and brings it back on movement", async ({
  page,
}) => {
  await page.clock.install();
  await page.goto("/regtest/tv");
  await ready(page);
  const cursor = () => page.locator(".tv-rail").evaluate((e) => getComputedStyle(e).cursor);
  await page.mouse.move(400, 400);
  await page.mouse.move(420, 410);
  expect(await cursor()).not.toBe("none");
  await page.clock.runFor(IDLE_MS + 100);
  expect(await cursor()).toBe("none");
  await page.mouse.move(500, 420);
  expect(await cursor()).not.toBe("none");
});

test("Escape leaves for the network's home page", async ({ page }) => {
  await page.goto("/regtest/tv");
  await ready(page);
  await page.keyboard.press("Escape");
  await expect(page).toHaveURL(/\/regtest\/?$/);
  await expect(page.getByRole("banner")).toBeVisible();
  // Nothing of the view is left behind on the page it went to.
  await expect(page.locator("html.tv-cursorless, html.tv-root")).toHaveCount(0);
});

test("Ctrl K opens the command palette, and its Escape closes it without leaving", async ({
  page,
}) => {
  await page.goto("/regtest/tv");
  await ready(page);
  const apple = await page.evaluate(() => /Mac|iPhone|iPad|iPod/.test(navigator.userAgent));
  await page.keyboard.press(apple ? "Meta+k" : "Control+k");
  const palette = page.getByRole("dialog", { name: "Go to" });
  await expect(palette).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(palette).toBeHidden();
  await expect(page).toHaveURL(/\/regtest\/tv$/);
});

test.describe("after a deploy", () => {
  // Five minutes on the page's clock look like five silent minutes on the live socket, so the fee
  // answers fall back to polling, and regtest's server has none yet: its 503 is expected here.
  test.use({ consoleErrorsAllowed: [/status of 503 .*\/api\/v1\/fees\/precise$/] });

  test("reloads once when the server runs another release, and never loops", async ({ page }) => {
    // Another release on the server: another commit and another version than the page was served.
    let asks = 0;
    await page.route("**/healthz", async (route) => {
      asks++;
      await route.fulfill({ json: { status: "ok", version: "99.0.0", revision: "f".repeat(40) } });
    });
    let loads = 0;
    page.on("load", () => loads++);
    await page.clock.install();
    await page.goto("/regtest/tv");
    await ready(page);
    expect(asks).toBe(0);
    await page.clock.fastForward(CHECK_MS);
    await expect.poll(() => loads).toBe(2);
    expect(asks).toBe(1);
    await ready(page);

    // The reloaded page is still told of the same release: it has reloaded for it once already.
    await page.clock.fastForward(CHECK_MS);
    await expect.poll(() => asks).toBe(2);
    await page.clock.fastForward(CHECK_MS);
    await expect.poll(() => asks).toBe(3);
    expect(loads).toBe(2);
    await expect(page.getByRole("heading", { level: 1, name: "TV view" })).toBeAttached();
  });
});
