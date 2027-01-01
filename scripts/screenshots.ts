// Captures every view of the running demo (scripts/demo.ts, SYNTHETIC DATA) at desktop and
// mobile size. Usage: start the demo, then `bun run screenshots [baseUrl] [outDir]`.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "@playwright/test";

const base = process.argv[2] ?? "http://127.0.0.1:4310";
const out = process.argv[3] ?? "screenshots-out";

const queued = (await (await fetch(`${base}/api/queue`)).json()) as {
  entries: Array<{ id: string }>;
};
const item = queued.entries[0]?.id;
if (!item) throw new Error("the demo queue is empty; no item trace to capture");

const VIEWS = [
  ["overview", "/"],
  ["management", "/management"],
  ["developer", "/developer"],
  ["ci", "/ci"],
  ["capacity", "/capacity"],
  ["operator", "/operator"],
  ["backlog", "/queue"],
  ["health", "/health"],
  ["runbook", "/health/runbook"],
  ["decisions", "/decisions"],
  ["activity", "/activity"],
  ["run", "/runs/run-api-0001"],
  ["item", `/items/${item}`],
  ["ai", "/ai"],
] as const;

const VIEWPORTS = [
  { name: "desktop", width: 1920, height: 1080 },
  { name: "mobile", width: 390, height: 844 },
] as const;

mkdirSync(out, { recursive: true });
const browser = await chromium.launch();
try {
  for (const vp of VIEWPORTS) {
    const page = await browser.newPage({
      viewport: { width: vp.width, height: vp.height },
      deviceScaleFactor: 1,
    });
    for (const [name, path] of VIEWS) {
      const res = await page.goto(`${base}${path}`, { waitUntil: "load" });
      if (!res?.ok()) throw new Error(`${path} answered ${res?.status()}`);
      const file = join(out, `${name}-${vp.name}-${vp.width}x${vp.height}.png`);
      await page.screenshot({ path: file, fullPage: true });
      console.log(file);
    }
    await page.close();
  }
} finally {
  await browser.close();
}
