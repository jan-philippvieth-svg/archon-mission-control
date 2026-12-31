// The backlog UI drives the same queue the orchestrator launches from (SYNTHETIC DEMO DATA).
import { expect, test } from "@playwright/test";
import { E2E_PORTS } from "../../playwright.config.ts";

const MOCK_ARCHON = `http://127.0.0.1:${E2E_PORTS.archon}`;
const TITLE = "E2E synthetic request";

interface RecordedAction {
  method: string;
  path: string;
  body: { message?: string } | null;
}

test("an operator reorders the backlog and the orchestrator launches exactly that item", async ({
  page,
  request,
}) => {
  await page.goto("/");
  await expect(page).toHaveURL(/\/login$/);
  await page.getByLabel("Access token").fill("demo-operator-token");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("heading", { name: "Overview" })).toBeVisible();

  await page.goto("/queue");
  const form = page.locator("#create-request");
  await form.locator("select[name=projectId]").selectOption({ label: "demo-docs" });
  await form.locator("input[name=title]").fill(TITLE);
  await form.getByRole("button", { name: "Add to backlog" }).click();
  await expect(page.locator(".flash.ok")).toContainText("created wi-");

  const queue = async () =>
    (
      (await (await page.request.get("/api/queue")).json()) as {
        entries: Array<{ id: string; title: string }>;
      }
    ).entries;
  const itemId = (await queue()).find((e) => e.title === TITLE)?.id as string;
  expect(itemId).toBeTruthy();
  const positionOf = async () => (await queue()).findIndex((e) => e.id === itemId);
  const start = await positionOf();
  expect(start).toBeGreaterThan(1);

  // No-JS path: the ↑ button posts a move command.
  await page.getByRole("button", { name: `Move ${TITLE} up` }).click();
  await expect.poll(positionOf).toBe(start - 1);

  // Keyboard drag-and-drop: Space picks up, arrows move, Space drops.
  const row = page.locator(`#backlog > li[data-item-id="${itemId}"]`);
  await row.focus();
  await page.keyboard.press("Space");
  await expect(page.locator("#live-status")).toContainText("picked up");
  for (let i = 0; i < start; i++) await page.keyboard.press("ArrowUp");
  await page.keyboard.press("Space");
  await expect(page.locator(".flash.ok")).toContainText("moveBefore applied");
  expect(await positionOf()).toBe(0);

  await page.goto("/operator");
  const timebox = page.locator("form", {
    has: page.getByRole("button", { name: "Start time-boxed run" }),
  });
  await timebox.getByRole("spinbutton").fill("1");
  await timebox.getByRole("checkbox").check();
  await timebox.getByRole("button", { name: "Start time-boxed run" }).click();
  await expect(page.locator(".flash.ok")).toContainText("timeboxed");
  await page.getByRole("button", { name: "Refresh and evaluate now" }).click();
  await expect(page.locator(".flash")).toBeVisible();

  const actions = async () =>
    (
      (await (await request.get(`${MOCK_ARCHON}/__mock/actions`)).json()) as RecordedAction[]
    ).filter((a) => a.method === "POST");
  await expect.poll(async () => (await actions()).some((a) => a.path.endsWith("/run"))).toBe(true);
  const posts = await actions();
  const launches = posts.filter((a) => a.path === "/api/workflows/demo-implement/run");
  expect(launches[0]?.body?.message).toContain(`mission-control-item: ${itemId}`);
  expect(launches.filter((a) => a.body?.message?.includes(itemId))).toHaveLength(1);
  expect(posts.some((a) => a.path === "/api/conversations")).toBe(true);
  expect(posts.some((a) => a.path.endsWith("/cancel"))).toBe(false);
});
