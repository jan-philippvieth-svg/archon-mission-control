// The operator controls in a real browser against the demo (SYNTHETIC DEMO DATA). The spec never
// lets autonomy run unstopped, so it launches nothing and leaves the demo's queue to other specs.
import { expect, type Page, test } from "@playwright/test";
import { E2E_PORTS } from "../../playwright.config.ts";

const MOCK_ARCHON = `http://127.0.0.1:${E2E_PORTS.archon}`;
const TITLE = "E2E synthetic operator controls";

async function signIn(page: Page) {
  await page.goto("/login");
  await page.getByLabel("Access token").fill("demo-operator-token");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("heading", { name: "Overview" })).toBeVisible();
}

const formWith = (page: Page, button: string) =>
  page.locator("form", { has: page.getByRole("button", { name: button, exact: true }) });

test("emergency stop, continuous mode, a time box and pausing an item send nothing to Archon", async ({
  page,
  request,
}) => {
  const archonPosts = async () =>
    (
      (await (await request.get(`${MOCK_ARCHON}/__mock/actions`)).json()) as Array<{
        method: string;
        path: string;
      }>
    ).filter((a) => a.method === "POST").length;
  await signIn(page);
  await page.goto("/operator");
  const stop = formWith(page, "Emergency stop");
  await stop.getByLabel("Reason").fill("e2e drill");
  await stop.getByRole("button", { name: "Emergency stop" }).click();
  await expect(page.locator(".flash.ok")).toContainText("emergency stop engaged");
  await expect(page.getByText("EMERGENCY STOP — e2e drill")).toBeVisible();
  const before = await archonPosts();

  const continuous = formWith(page, "Continuous mode");
  await continuous.getByRole("checkbox").check();
  await continuous.getByRole("button", { name: "Continuous mode" }).click();
  await expect(page.locator(".flash.ok")).toContainText("mode set to continuous");
  await expect(page.getByText("Mode once the stop is cleared: Continuous")).toBeVisible();
  await page.getByRole("button", { name: "Refresh and evaluate now" }).click();
  await expect(page.locator(".flash.ok")).toContainText("emergency stop: e2e drill");
  expect(await archonPosts()).toBe(before);

  const timebox = formWith(page, "Start time-boxed run");
  await timebox.getByRole("spinbutton").fill("1");
  await timebox.getByRole("checkbox").check();
  await timebox.getByRole("button", { name: "Start time-boxed run" }).click();
  await expect(page.locator(".flash.ok")).toContainText("mode set to timeboxed");
  await expect(page.getByText("Mode once the stop is cleared: Time-boxed until")).toBeVisible();
  await page.getByRole("button", { name: "Disable autonomy" }).click();
  await expect(page.locator(".flash.ok")).toContainText("mode set to disabled");
  await expect(page.getByText("Mode once the stop is cleared")).toHaveCount(0);

  await page.getByRole("button", { name: "Clear emergency stop" }).click();
  await expect(page.locator(".flash.ok")).toContainText("emergency stop cleared");
  await expect(page.locator(".pill", { hasText: "Autonomy disabled" }).first()).toBeVisible();

  await page.goto("/queue");
  const form = page.locator("#create-request");
  await form.locator("select[name=projectId]").selectOption({ label: "demo-docs" });
  await form.locator("input[name=title]").fill(TITLE);
  await form.locator("select[name=taskClass]").selectOption("light");
  await form.getByRole("button", { name: "Add to backlog" }).click();
  const itemId = (await page.locator(".flash.ok").textContent())?.match(/wi-[\w-]+/)?.[0];
  expect(itemId).toBeTruthy();
  const row = () => page.locator(`#backlog > li[data-item-id="${itemId}"]`);
  await row().getByRole("button", { name: "Pause", exact: true }).click();
  await expect(row().locator("p.muted").first()).toContainText("paused");
  await expect(row().locator(".waiting")).toContainText("paused by operator");
  await row().getByRole("button", { name: "Resume", exact: true }).click();
  await expect(row().locator("p.muted").first()).not.toContainText("paused");

  await row()
    .getByRole("link", { name: itemId as string })
    .click();
  await expect(page.getByRole("heading", { name: `Work item: ${TITLE}` })).toBeVisible();
  await expect(page.locator("li[data-kind=queue]")).toHaveCount(3);
  expect(await archonPosts()).toBe(before);

  // An item tied on priority would change how other specs' items move in the shared demo queue.
  await page.goto("/queue");
  const drop = row().locator("form", { has: page.getByRole("button", { name: "Drop" }) });
  await drop.getByRole("checkbox").check();
  await drop.getByRole("button", { name: "Drop" }).click();
  await expect(page.locator(".flash.ok")).toContainText("drop applied");
  await expect(row()).toHaveCount(0);
});

for (const width of [1280, 700, 390])
  test(`the Strategy mode choices sit beside their labels at ${width} px`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width, height: 900 });
    await signIn(page);
    await page.goto("/capacity");
    const fieldset = page.locator("fieldset", {
      has: page.locator("legend", { hasText: "Strategy mode" }),
    });
    await testInfo.attach(`strategy-mode-${width}`, {
      body: await fieldset.screenshot(),
      contentType: "image/png",
    });
    const boxes = await fieldset.locator("label").evaluateAll((labels) =>
      labels.map((label) => {
        const radio = label.querySelector("input[type=radio]") as HTMLInputElement;
        const range = document.createRange();
        range.setStartAfter(radio);
        range.setEndAfter(label.lastChild as Node);
        const text = range.getBoundingClientRect();
        const r = radio.getBoundingClientRect();
        const l = label.getBoundingClientRect();
        return {
          radio: { left: r.left, right: r.right, middle: (r.top + r.bottom) / 2 },
          text: { left: text.left, top: text.top, bottom: text.bottom },
          label: { left: l.left, right: l.right, top: l.top, bottom: l.bottom },
        };
      }),
    );
    expect(boxes).toHaveLength(3);
    for (const b of boxes) {
      expect(b.radio.right).toBeLessThanOrEqual(b.text.left);
      expect(b.text.left - b.radio.right).toBeLessThan(16);
      expect(b.radio.middle).toBeGreaterThan(b.text.top);
      expect(b.radio.middle).toBeLessThan(b.text.bottom);
    }
    for (const [i, a] of boxes.entries())
      for (const b of boxes.slice(i + 1)) {
        const apart =
          a.label.right + 8 <= b.label.left ||
          b.label.right + 8 <= a.label.left ||
          a.label.bottom <= b.label.top ||
          b.label.bottom <= a.label.top;
        expect(apart, "labels overlap or run together").toBe(true);
      }
  });

test("the Manual quota entry fields sit apart, one label per line", async ({ page }, testInfo) => {
  await signIn(page);
  await page.goto("/capacity");
  const fieldset = page.locator("fieldset", {
    has: page.locator("legend", { hasText: "Manual quota entry" }),
  });
  await testInfo.attach("manual-quota-entry", {
    body: await fieldset.screenshot(),
    contentType: "image/png",
  });
  const boxes = await fieldset.locator("label").evaluateAll((labels) =>
    labels.map((label) => {
      const { top, bottom } = label.getBoundingClientRect();
      return { top, bottom };
    }),
  );
  expect(boxes).toHaveLength(5);
  for (const [i, b] of boxes.slice(1).entries())
    expect(b.top, "labels run together on one line").toBeGreaterThan(boxes[i]?.bottom ?? 0);
});
