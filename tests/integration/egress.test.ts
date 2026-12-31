// Every network request Mission Control makes goes to the configured Archon or GitHub, and
// nowhere else: no telemetry, no update checks, no third-party assets.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { createMockArchon } from "../../mocks/archon.ts";
import { createMockGitHub } from "../../mocks/github.ts";
import { createApp } from "../../src/app.ts";
import { parseConfig } from "../../src/config/load.ts";
import { setMode } from "../../src/orchestrator/state.ts";
import { openMemoryDatabase } from "../../src/store/db.ts";
import { runValidate } from "../../src/validate/validate.ts";
import { createServer } from "../../src/web/server.ts";
import { SYNTHETIC_PROJECTS } from "../fixtures/harness.ts";

const ARCHON = "http://archon.invalid";
const GITHUB = "http://github.invalid";
const original = globalThis.fetch;
const seen: string[] = [];
const blocked: string[] = [];

beforeAll(() => {
  const now = () => Date.parse("2026-06-01T10:00:00.000Z");
  const archon = createMockArchon({ now });
  const github = createMockGitHub(now);
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    seen.push(url.origin);
    const app = url.origin === ARCHON ? archon.app : url.origin === GITHUB ? github.app : undefined;
    if (!app) {
      blocked.push(request.url);
      throw new Error(`egress blocked: ${request.url}`);
    }
    return app.fetch(new Request(`http://mock${url.pathname}${url.search}`, request));
  }) as typeof fetch;
});

afterAll(() => {
  globalThis.fetch = original;
});

test("ticks, pages and validate reach only the configured Archon and GitHub", async () => {
  const config = parseConfig({
    dataDir: "./data",
    access: { readOnly: false },
    archon: { baseUrl: ARCHON },
    github: { apiUrl: GITHUB },
    actions: { enforceDraft: true },
    projects: SYNTHETIC_PROJECTS,
  });
  const secrets = {
    githubReadToken: "synthetic-egress-read-token",
    githubWriteToken: "synthetic-egress-write-token",
  };
  const app = createApp({ config, secrets, db: openMemoryDatabase(), instanceId: "egress" });
  app.queue.apply(
    { type: "create", projectId: "cb-demo-api", title: "Synthetic egress task" },
    { name: "ops", kind: "operator" },
  );
  setMode(
    app.db,
    { mode: "timeboxed", until: new Date(Date.now() + 3_600_000).toISOString() },
    { name: "ops", kind: "operator" },
    config,
    Date.now(),
  );
  for (let i = 0; i < 3; i++) await app.orchestrator.tick();
  app.sampleHealth();
  const web = createServer(app, { remoteAddress: () => "127.0.0.1" });
  for (const path of [
    "/",
    "/management",
    "/developer",
    "/ci",
    "/operator",
    "/queue",
    "/health",
    "/health/runbook",
    "/decisions",
    "/activity",
    "/runs/run-api-0001",
  ]) {
    expect((await web.request(path)).status, path).toBe(200);
  }
  await runValidate({ config, secrets });

  expect(blocked).toEqual([]);
  expect(new Set(seen)).toEqual(new Set([ARCHON, GITHUB]));
});
