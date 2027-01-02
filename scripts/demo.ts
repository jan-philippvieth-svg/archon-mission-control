// Runs Mission Control against the mock Archon and mock GitHub on SYNTHETIC DEMO DATA, with
// simulated host metrics. Used for local demos, the end-to-end test and the screenshots.
// It never talks to a real Archon or GitHub.
import { rmSync } from "node:fs";
import { join } from "node:path";
import { createMockArchon } from "../mocks/archon.ts";
import { BILLING_REFUSAL, createMockGitHub, pullSha } from "../mocks/github.ts";
import { createConnection, listConnections, revokeConnection } from "../src/ai/connections.ts";
import { ReadService } from "../src/ai/service.ts";
import { createApp } from "../src/app.ts";
import { parseConfig } from "../src/config/load.ts";
import { recordSample } from "../src/health/monitor.ts";
import type { HostSample } from "../src/health/reader.ts";
import { SYSTEM } from "../src/store/audit.ts";
import { DB_FILES } from "../src/store/db.ts";
import { sha256Hex } from "../src/web/auth.ts";
import { createServer } from "../src/web/server.ts";

const env = process.env;
const port = Number(env.AMC_PORT ?? 4310);
const archonPort = Number(env.MOCK_ARCHON_PORT ?? 3090);
const githubPort = Number(env.MOCK_GITHUB_PORT ?? 3091);
const dataDir = env.AMC_DATA_DIR ?? "./data/demo";
const tokenMode = env.AMC_DEMO_AUTH === "token";

/** Synthetic sign-in tokens for the demo only; they are printed at start-up. */
const DEMO_TOKENS = {
  operator: "demo-operator-token",
  developer: "demo-business-developer-token",
  viewer: "demo-viewer-token",
};

const PROJECTS = [
  {
    codebaseId: "cb-demo-api",
    name: "demo-api",
    repo: "demo-org/demo-api",
    realm: "private",
    priority: 60,
  },
  {
    codebaseId: "cb-demo-web",
    name: "demo-web",
    repo: "demo-org/demo-web",
    realm: "business",
    priority: 50,
  },
  {
    codebaseId: "cb-demo-docs",
    name: "demo-docs",
    repo: "demo-org/demo-docs",
    realm: "private",
    priority: 40,
    defaultTaskClass: "light",
  },
].map((p) => ({ ...p, workflow: "demo-implement" }));

function simulatedSample(at: number): HostSample {
  const wave = Math.sin(at / 600_000);
  const zombies = Math.max(0, Math.round(1 + wave));
  return {
    at: new Date(at).toISOString(),
    tasks: {
      current: Math.round(820 + 160 * wave),
      max: 8192,
      source: "simulated (synthetic demo)",
      scope: "archon-cgroup",
      maxScope: "archon-cgroup",
    },
    hostTasks: {
      current: Math.round(1900 + 300 * wave),
      max: 4_194_304,
      source: "simulated (synthetic demo)",
    },
    processes: {
      scope: "host",
      total: Math.round(140 + 20 * wave),
      zombies,
      zombieGroups: zombies
        ? [{ comm: "demo-worker", count: zombies, oldestAgeSeconds: 420, parents: [412] }]
        : [],
      zombieParentIsPid1: 0,
    },
    pid1: { comm: "tini", knownInit: true },
    memory: {
      usedMiB: Math.round(5200 + 900 * wave),
      limitMiB: 16384,
      availableMiB: Math.round(11184 - 900 * wave),
      source: "simulated (synthetic demo)",
      scope: "host",
    },
    cpu: { cores: 8, coresScope: "host", load1: Math.round((2.1 + wave) * 100) / 100 },
    disks: [{ path: "/var/lib/archon-mission-control", freeMiB: 61_440, totalMiB: 102_400 }],
    errors: [],
  };
}

if (env.AMC_DEMO_KEEP_DATA !== "1") {
  for (const file of DB_FILES) rmSync(join(dataDir, file), { force: true });
}

const archon = createMockArchon();
const github = createMockGitHub();
seedCi();

/**
 * Readable Actions usage, a stacked pull request whose head was also refused for billing, and a
 * repository measured on a larger runner.
 */
function seedCi(): void {
  const [base] = github.pulls.get("demo-org/demo-api") ?? [];
  if (!base) return;
  const head = { ref: "archon/task-validate-headers-docs", sha: pullSha(42) };
  github.pulls.get("demo-org/demo-api")?.push({
    ...structuredClone(base),
    number: 42,
    node_id: "PR_synthetic_demo-api_42",
    title: "Document the validated headers",
    html_url: "https://github.com/demo-org/demo-api/pull/42",
    head,
    base: { ref: base.head.ref },
  });
  const graph = github.graph.get("demo-org/demo-api");
  if (graph) {
    graph.branches[base.head.ref] = base.head.sha;
    graph.parents[head.sha] = [base.head.sha];
  }
  github.ci.addRun({
    repo: "demo-org/demo-api",
    sha: head.sha,
    branch: head.ref,
    ago: 45,
    jobs: [
      { name: "lint", conclusion: "failure", annotations: [BILLING_REFUSAL] },
      { name: "test", conclusion: "failure", annotations: [BILLING_REFUSAL] },
      { name: "e2e", conclusion: "failure", annotations: [BILLING_REFUSAL] },
    ],
  });
  github.ci.addRun({
    repo: "demo-org/demo-web",
    sha: "f".repeat(40),
    branch: "main",
    ago: 120,
    jobs: [{ name: "build", conclusion: "success", minutes: 6, labels: ["ubuntu-24.04-16core"] }],
  });
  const day = new Date().toISOString().slice(0, 10);
  github.ci.usage["demo-org"] = [
    { sku: "actions_linux", quantity: 2310, grossAmount: 18.48, discountAmount: 18.48 },
    { sku: "actions_macos", quantity: 40, grossAmount: 3.2, discountAmount: 0 },
  ].map((u) => ({
    ...u,
    date: day,
    product: "actions",
    unitType: "minutes",
    netAmount: Math.round((u.grossAmount - u.discountAmount) * 100) / 100,
  }));
}
Bun.serve({ hostname: "127.0.0.1", port: archonPort, fetch: archon.app.fetch });
Bun.serve({ hostname: "127.0.0.1", port: githubPort, fetch: github.app.fetch });

const config = parseConfig({
  server: { host: "127.0.0.1", port, demoBanner: true },
  access: { readOnly: false },
  dataDir,
  archon: { baseUrl: `http://127.0.0.1:${archonPort}` },
  github: { apiUrl: `http://127.0.0.1:${githubPort}`, webUrl: "https://github.example.com" },
  projects: PROJECTS,
  // The synthetic runs were started outside Mission Control in every project.
  orchestrator: { tickSeconds: 10, holdForeignLaunches: false },
  billing: { monthlyUsd: 100, label: "synthetic subscription" },
  // Fully configured included usage: no reading yet, so only light items start; demo-web runs
  // on a larger runner, so its items wait rather than use paid minutes.
  quota: {
    windows: [{ id: "five-hour", label: "5-hour window", provider: "synthetic", durationHours: 5 }],
    githubActions: { enforce: true },
  },
  ci: { accounts: { "demo-org": { includedMinutes: 3000, resetDay: 1 } } },
  ai: { http: { publicUrl: `http://127.0.0.1:${port}` } },
  auth: tokenMode
    ? {
        mode: "token",
        users: [
          {
            name: "demo-operator",
            role: "operator",
            tokenSha256: sha256Hex(DEMO_TOKENS.operator),
            realms: ["private", "business"],
          },
          {
            name: "demo-business-dev",
            role: "developer",
            tokenSha256: sha256Hex(DEMO_TOKENS.developer),
            realms: ["business"],
          },
          {
            name: "demo-viewer",
            role: "viewer",
            tokenSha256: sha256Hex(DEMO_TOKENS.viewer),
            realms: ["private", "business"],
          },
        ],
      }
    : { mode: "local" },
});

const app = createApp({
  config,
  secrets: { githubReadToken: "synthetic-demo-read-token" },
  sampleHost: () => simulatedSample(Date.now()),
  instanceId: "demo",
});

const now = Date.now();
for (let m = 120; m > 0; m -= 2)
  recordSample(app.db, simulatedSample(now - m * 60_000), config.health);

if (app.queue.items().length === 0) {
  const create = (projectId: string, title: string, extra: Record<string, unknown> = {}) =>
    app.queue.apply(
      { type: "create", projectId, title, body: "Synthetic demo request.", ...extra },
      SYSTEM,
    );
  const schema = create("cb-demo-api", "Add request rate limiting (synthetic)", {
    taskClass: "medium",
  });
  create("cb-demo-api", "Document the rate limits (synthetic)", {
    taskClass: "light",
    ...(schema ? { dependsOn: [schema] } : {}),
  });
  create("cb-demo-web", "Dark mode toggle (synthetic)", { taskClass: "medium" });
  create("cb-demo-docs", "Refresh the quick-start guide (synthetic)", { taskClass: "light" });
}

if (listConnections(app.db).length === 0) await seedAiConnections();

/** Synthetic AI connections and a few audited reads, so the AI integrations view has content. */
async function seedAiConnections(): Promise<void> {
  const allProjects = PROJECTS.map((p) => p.codebaseId);
  const create = (input: Record<string, unknown>) =>
    createConnection(
      app.db,
      config,
      { expiresInDays: 30, ...input },
      { actor: { name: "demo-operator", kind: "operator" }, visibleProjects: allProjects },
      Date.now(),
    ).connection;
  const desktop = create({
    name: "demo-claude-desktop",
    clientType: "claude-desktop",
    transport: "stdio",
    auth: "token",
    scopes: ["cb-demo-api"],
  });
  const code = create({
    name: "demo-claude-code",
    clientType: "claude-code",
    transport: "http",
    auth: "token",
    scopes: allProjects,
    expiresInDays: 7,
  });
  const chatgpt = create({
    name: "demo-chatgpt",
    clientType: "chatgpt",
    transport: "http",
    auth: "oauth",
    scopes: allProjects,
    redirectUris: ["https://chatgpt.example.com/connector/oauth/callback"],
  });
  revokeConnection(app.db, chatgpt.id, { name: "demo-operator", kind: "operator" }, Date.now());
  const service = new ReadService(app);
  await service.call(desktop.id, "list_projects", {}, "mcp-stdio");
  await service.call(desktop.id, "get_backlog", { project: "cb-demo-api" }, "mcp-stdio");
  await service.call(desktop.id, "get_project_status", { project: "cb-demo-web" }, "mcp-stdio");
  await service.call(code.id, "get_host_health", {}, "mcp-http");
  await service.call(code.id, "get_autonomy_status", {}, "read-api");
  await service.call(chatgpt.id, "list_projects", {}, "mcp-http");
}

const web = createServer(app);
Bun.serve({ hostname: config.server.host, port, fetch: web.fetch, idleTimeout: 0 });
app.start();

console.log(`Archon Mission Control demo (SYNTHETIC DATA) on http://127.0.0.1:${port}`);
console.log(
  `mock Archon on http://127.0.0.1:${archonPort}, mock GitHub on http://127.0.0.1:${githubPort}`,
);
if (tokenMode) console.log(`sign-in tokens: ${JSON.stringify(DEMO_TOKENS)}`);
