// A mock of the GitHub REST/GraphQL endpoints Mission Control reads and writes, on SYNTHETIC
// DEMO DATA. Writes are recorded so tests can assert what was (and was not) attempted.
import { type Context, Hono } from "hono";

export interface MockGitHub {
  app: Hono;
  writes: Array<{ method: string; path: string; body: unknown; token: string | null }>;
  /** Every request received, reads included. */
  requests: Array<{ method: string; path: string }>;
  pulls: Map<string, SyntheticPull[]>;
  /** Check runs per head SHA, replacing the defaults. */
  checkRuns: Map<string, Array<{ name: string; status: string; conclusion: string | null }>>;
  ci: MockActions;
  /** Answers matching requests with this status instead of the route, until removed. */
  failures: Array<{
    path: RegExp;
    status: number;
    headers?: Record<string, string>;
    body?: unknown;
  }>;
  rateLimit: { limit: number; remaining: number; reset: number };
  /**
   * Replaces the convertPullRequestToDraft answer with `json`, or with `raw` text; the pull
   * request turns Draft only when `converts`. Null: it converts and answers isDraft true.
   */
  draftMutation: { json?: unknown; raw?: string; converts: boolean } | null;
  /** Per repository: branch tips and each commit's parents, for the branch and compare reads. */
  graph: Map<string, MockGraph>;
  reset(): void;
}

export interface MockGraph {
  branches: Record<string, string>;
  parents: Record<string, string[]>;
}

export interface MockJobSpec {
  name: string;
  conclusion: string | null;
  status?: string;
  minutes?: number;
  labels?: string[];
  annotations?: string[];
  /** Defaults to true for a completed job without annotations, as a refused job never starts. */
  started?: boolean;
}

export interface MockRunSpec {
  repo: string;
  sha: string;
  branch: string;
  event?: string;
  path?: string;
  /** Minutes before now the run was created. */
  ago?: number;
  jobs: MockJobSpec[];
}

interface MockJob {
  id: number;
  run_id: number;
  name: string;
  status: string;
  conclusion: string | null;
  started_at: string | null;
  completed_at: string | null;
  labels: string[];
  steps: Array<{ name: string; status: string }>;
  html_url: string;
}

interface MockRun {
  repo: string;
  id: number;
  name: string;
  workflow_id: number;
  path: string;
  head_sha: string;
  head_branch: string;
  event: string;
  status: string;
  conclusion: string | null;
  run_attempt: number;
  created_at: string;
  updated_at: string;
  run_started_at: string;
  html_url: string;
}

export interface MockActions {
  repos: Record<string, { private: boolean; visibility: string; ownerType: string }>;
  /** Workflow file contents by `repo:path`. */
  files: Record<string, string>;
  runs: MockRun[];
  jobs: MockJob[];
  annotations: Map<number, Array<{ message: string; title: string; annotation_level: string }>>;
  /** Billing usage items by owner; an owner without an entry answers 404. */
  usage: Record<string, unknown[]>;
  budgets: Record<string, unknown[]>;
  addRun(spec: MockRunSpec): number;
  /** Re-runs a run in place, as GitHub does: same id, next attempt, new jobs. */
  rerun(runId: number, jobs: MockJobSpec[]): void;
}

/** GitHub's annotation on a job refused for billing reasons. */
export const BILLING_REFUSAL =
  "The job was not started because recent account payments have failed or your spending limit needs to be increased. Please check the 'Billing & plans' section in your settings";

/** The shape of this repository's own CI before it gained job-level docs-only skipping. */
export const SYNTHETIC_WORKFLOW = `name: CI
on:
  push:
  pull_request:
  workflow_dispatch:
    inputs:
      suite:
        description: Test suite
        default: full
concurrency:
  group: ci-\${{ github.ref }}
  cancel-in-progress: true
jobs:
  lint:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: bun install --frozen-lockfile
      - run: bun run lint
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: bun install --frozen-lockfile
      - run: bun run test
  e2e:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: bun install --frozen-lockfile
      - run: bun run test:e2e
`;

export interface SyntheticPull {
  number: number;
  node_id: string;
  title: string;
  html_url: string;
  draft: boolean;
  state: string;
  body: string | null;
  updated_at: string;
  head: { ref: string; sha: string; repo?: { full_name: string } | null };
  base: { ref: string };
  user: { login: string };
}

const REPOS = ["demo-org/demo-api", "demo-org/demo-web", "demo-org/demo-docs"];

/** The head SHA of a seeded pull request. */
export const pullSha = (n: number) => `${n}`.padEnd(40, "a");

function seedPulls(now: number): Map<string, SyntheticPull[]> {
  const iso = (m: number) => new Date(now - m * 60_000).toISOString();
  const pull = (
    repo: string,
    n: number,
    ref: string,
    draft: boolean,
    title: string,
    body: string,
    ago: number,
  ): SyntheticPull => ({
    number: n,
    node_id: `PR_synthetic_${repo.split("/")[1]}_${n}`,
    title,
    html_url: `https://github.com/${repo}/pull/${n}`,
    draft,
    state: "open",
    body,
    updated_at: iso(ago),
    head: { ref, sha: pullSha(n), repo: { full_name: repo } },
    base: { ref: "main" },
    user: { login: "demo-bot" },
  });
  return new Map([
    [
      "demo-org/demo-api",
      [
        pull(
          "demo-org/demo-api",
          41,
          "archon/task-validate-headers",
          true,
          "Validate request headers",
          "Refs #12",
          200,
        ),
      ],
    ],
    [
      "demo-org/demo-web",
      [
        pull(
          "demo-org/demo-web",
          17,
          "archon/task-dark-mode",
          false,
          "Dark mode toggle",
          "Fixes #8\n\nSynthetic PR body.",
          100,
        ),
      ],
    ],
    ["demo-org/demo-docs", []],
  ]);
}

/** The tip of a seeded repository's `main`. */
export const mainSha = (repo: string) => `${REPOS.indexOf(repo) + 1}`.padEnd(40, "d");

/** Every repository's `main`, with each seeded pull request's head one commit ahead of it. */
function seedGraph(pulls: Map<string, SyntheticPull[]>): Map<string, MockGraph> {
  return new Map(
    REPOS.map((repo) => [
      repo,
      {
        branches: { main: mainSha(repo) },
        parents: {
          [mainSha(repo)]: [],
          ...Object.fromEntries((pulls.get(repo) ?? []).map((p) => [p.head.sha, [mainSha(repo)]])),
        },
      },
    ]),
  );
}

function ancestorsOf(graph: MockGraph, sha: string): string[] {
  const seen: string[] = [];
  const queue = [sha];
  while (queue.length) {
    const next = queue.shift() as string;
    if (seen.includes(next)) continue;
    seen.push(next);
    queue.push(...(graph.parents[next] ?? []));
  }
  return seen;
}

function createActions(now: () => number): MockActions {
  let seq = 9000;
  const iso = (m: number) => new Date(now() - m * 60_000).toISOString();
  const jobsFor = (run: MockRun, specs: MockJobSpec[], ago: number) =>
    specs.map((j): MockJob => {
      const id = ++seq;
      if (j.annotations)
        actions.annotations.set(
          id,
          j.annotations.map((message) => ({ message, title: "", annotation_level: "failure" })),
        );
      const ran = j.started ?? (j.conclusion !== null && !j.annotations);
      const started = ran ? iso(ago) : null;
      return {
        id,
        run_id: run.id,
        name: j.name,
        status: j.status ?? (j.conclusion === null ? "queued" : "completed"),
        conclusion: j.conclusion,
        started_at: started,
        completed_at:
          j.conclusion === null ? null : started ? iso(ago - (j.minutes ?? 1)) : iso(ago),
        labels: j.labels ?? ["ubuntu-latest"],
        steps: ran ? [{ name: "Run", status: j.status ?? "completed" }] : [],
        html_url: `https://github.com/${run.repo}/actions/runs/${run.id}/job/${id}`,
      };
    });
  const conclusionOf = (jobs: MockJob[]) =>
    jobs.some((j) => j.conclusion === null)
      ? null
      : jobs.every((j) => ["success", "skipped"].includes(j.conclusion ?? ""))
        ? "success"
        : "failure";
  const actions: MockActions = {
    repos: {
      "demo-org/demo-api": { private: true, visibility: "private", ownerType: "Organization" },
      "demo-org/demo-web": { private: false, visibility: "public", ownerType: "Organization" },
      "demo-org/demo-docs": { private: true, visibility: "private", ownerType: "Organization" },
    },
    files: Object.fromEntries(
      REPOS.map((r) => [`${r}:.github/workflows/ci.yml`, SYNTHETIC_WORKFLOW]),
    ),
    runs: [],
    jobs: [],
    annotations: new Map(),
    usage: {},
    budgets: {},
    addRun(spec) {
      const ago = spec.ago ?? 30;
      const id = ++seq;
      const path = spec.path ?? ".github/workflows/ci.yml";
      const run: MockRun = {
        repo: spec.repo,
        id,
        name: "CI",
        workflow_id: 100 + REPOS.indexOf(spec.repo),
        path,
        head_sha: spec.sha,
        head_branch: spec.branch,
        event: spec.event ?? "pull_request",
        status: "completed",
        conclusion: null,
        run_attempt: 1,
        created_at: iso(ago),
        updated_at: iso(ago - 1),
        run_started_at: iso(ago),
        html_url: `https://github.com/${spec.repo}/actions/runs/${id}`,
      };
      const jobs = jobsFor(run, spec.jobs, ago);
      run.conclusion = conclusionOf(jobs);
      run.status = run.conclusion === null ? "in_progress" : "completed";
      actions.runs.push(run);
      actions.jobs.push(...jobs);
      return id;
    },
    rerun(runId, specs) {
      const run = actions.runs.find((r) => r.id === runId);
      if (!run) throw new Error(`no run ${runId}`);
      actions.jobs = actions.jobs.filter((j) => j.run_id !== runId);
      const jobs = jobsFor(run, specs, 5);
      actions.jobs.push(...jobs);
      run.run_attempt++;
      run.conclusion = conclusionOf(jobs);
      run.status = run.conclusion === null ? "in_progress" : "completed";
      run.updated_at = iso(0);
    },
  };
  return actions;
}

/** Earlier passing runs for the forecasts, and a run on demo-api#41 refused for billing. */
function seedActions(actions: MockActions): void {
  const green = (minutes: number): MockJobSpec[] => [
    { name: "lint", conclusion: "success", minutes: 1 },
    { name: "test", conclusion: "success", minutes },
    { name: "e2e", conclusion: "success", minutes: minutes + 2 },
  ];
  for (const [i, repo] of REPOS.entries()) {
    for (const ago of [60 * 30, 60 * 20, 60 * 8, 60 * 3]) {
      actions.addRun({
        repo,
        sha: `${i}${ago}`.padEnd(40, "e"),
        branch: "main",
        event: "push",
        ago,
        jobs: green(4 + i),
      });
    }
  }
  actions.addRun({
    repo: "demo-org/demo-api",
    sha: pullSha(41),
    branch: "archon/task-validate-headers",
    ago: 90,
    jobs: [
      { name: "lint", conclusion: "success", minutes: 1 },
      { name: "test", conclusion: "success", minutes: 4 },
      { name: "e2e", conclusion: "failure", annotations: [BILLING_REFUSAL] },
    ],
  });
}

function freshActions(now: () => number): MockActions {
  const actions = createActions(now);
  seedActions(actions);
  return actions;
}

const freshRateLimit = (now: number) => ({
  limit: 5000,
  remaining: 4900,
  reset: Math.floor(now / 1000) + 3600,
});

export function createMockGitHub(now: () => number = Date.now): MockGitHub {
  const pulls = seedPulls(now());
  const state: MockGitHub = {
    app: new Hono(),
    writes: [],
    requests: [],
    pulls,
    graph: seedGraph(pulls),
    checkRuns: new Map(),
    ci: freshActions(now),
    failures: [],
    rateLimit: freshRateLimit(now()),
    draftMutation: null,
    reset() {
      state.writes.length = 0;
      state.requests.length = 0;
      state.failures.length = 0;
      state.pulls = seedPulls(now());
      state.graph = seedGraph(state.pulls);
      state.checkRuns.clear();
      state.ci = freshActions(now);
      state.rateLimit = freshRateLimit(now());
      state.draftMutation = null;
      issueSeq = 100;
    },
  };
  let issueSeq = 100;
  const app = state.app;

  app.use("*", async (c, next) => {
    if (!c.req.path.startsWith("/__mock"))
      state.requests.push({ method: c.req.method, path: c.req.path });
    const failure = state.failures.find((f) => f.path.test(c.req.path));
    const rate = {
      "x-ratelimit-limit": String(state.rateLimit.limit),
      "x-ratelimit-remaining": String(state.rateLimit.remaining),
      "x-ratelimit-reset": String(state.rateLimit.reset),
      "x-ratelimit-resource": "core",
    };
    if (failure)
      return c.json(
        failure.body ?? { message: `synthetic ${failure.status}` },
        failure.status as 403,
        {
          ...rate,
          ...failure.headers,
        },
      );
    await next();
    for (const [k, v] of Object.entries(rate)) c.res.headers.set(k, v);
  });
  const repoOf = (c: { req: { param: (k: string) => string } }) =>
    `${c.req.param("owner")}/${c.req.param("repo")}`;
  const iso = (m: number) => new Date(now() - m * 60_000).toISOString();
  const token = (h: string | undefined) => (h ? h.replace(/^Bearer\s+/i, "") : null);

  app.get("/repos/:owner/:repo/pulls", (c) => {
    const perPage = Number(c.req.query("per_page") ?? 30);
    const from = (Number(c.req.query("page") ?? 1) - 1) * perPage;
    return c.json(
      (state.pulls.get(repoOf(c)) ?? [])
        .filter((p) => p.state === "open")
        .slice(from, from + perPage),
    );
  });
  app.get("/repos/:owner/:repo/pulls/:number", (c) => {
    const pull = state.pulls
      .get(repoOf(c))
      ?.find((p) => p.number === Number(c.req.param("number")));
    return pull ? c.json(pull) : c.json({ message: "Not Found" }, 404);
  });
  app.get("/repos/:owner/:repo/commits", (c) => {
    const repo = repoOf(c);
    if (!REPOS.includes(repo)) return c.json({ message: "Not Found" }, 404);
    return c.json(
      [0, 1, 2].map((i) => ({
        sha: `${repo.length}${i}`.padEnd(40, "c"),
        html_url: `https://github.com/${repo}/commit/${i}`,
        commit: {
          message: `Synthetic commit ${i + 1} in ${repo}`,
          author: { name: "Demo Bot", date: iso(60 * (i + 1)) },
        },
      })),
    );
  });
  app.get("/repos/:owner/:repo/issues", (c) => {
    const repo = repoOf(c);
    const issues = [
      {
        number: 12,
        title: "Validate request headers",
        labels: [{ name: "priority:high" }],
        milestone: { title: "v1.0" },
      },
      { number: 8, title: "Dark mode toggle", labels: [], milestone: { title: "v1.0" } },
      {
        number: 15,
        title: "Rate limit the public API",
        labels: [{ name: "priority:critical" }],
        milestone: null,
      },
    ];
    return c.json(
      issues.map((i, idx) => ({
        ...i,
        html_url: `https://github.com/${repo}/issues/${i.number}`,
        state: "open",
        body: "Synthetic issue.",
        created_at: iso(60 * 24 * (idx + 1)),
      })),
    );
  });
  app.get("/repos/:owner/:repo/commits/:sha/check-runs", (c) => {
    const repo = repoOf(c);
    const custom = state.checkRuns.get(c.req.param("sha"));
    if (custom) return c.json({ check_runs: custom });
    const failing = repo.endsWith("demo-web");
    const refused = repo.endsWith("demo-api")
      ? [
          {
            name: "e2e",
            status: "completed",
            conclusion: "failure",
            html_url: `https://github.com/${repo}/actions/runs/3`,
          },
        ]
      : [];
    return c.json({
      check_runs: [
        {
          name: "lint",
          status: "completed",
          conclusion: "success",
          html_url: `https://github.com/${repo}/actions/runs/1`,
        },
        {
          name: "test",
          status: failing ? "completed" : "in_progress",
          conclusion: failing ? "failure" : null,
          html_url: `https://github.com/${repo}/actions/runs/2`,
        },
        ...refused,
      ],
    });
  });
  app.get("/repos/:owner/:repo", (c) => {
    const repo = repoOf(c);
    const meta = state.ci.repos[repo];
    if (!meta) return c.json({ message: "Not Found" }, 404);
    return c.json({
      private: meta.private,
      visibility: meta.visibility,
      default_branch: "main",
      html_url: `https://github.com/${repo}`,
      owner: { login: c.req.param("owner"), type: meta.ownerType },
    });
  });
  app.get("/repos/:owner/:repo/branches/*", (c) => {
    const prefix = `/repos/${repoOf(c)}/branches/`;
    const branch = decodeURIComponent(c.req.path.slice(prefix.length));
    const sha = state.graph.get(repoOf(c))?.branches[branch];
    return sha
      ? c.json({ name: branch, commit: { sha } })
      : c.json({ message: "Branch not found" }, 404);
  });
  app.get("/repos/:owner/:repo/compare/:spec", (c) => {
    const graph = state.graph.get(repoOf(c));
    const [base = "", head = ""] = decodeURIComponent(c.req.param("spec")).split("...");
    if (!graph || !(base in graph.parents) || !(head in graph.parents))
      return c.json({ message: "Not Found" }, 404);
    const inBase = ancestorsOf(graph, base);
    const inHead = ancestorsOf(graph, head);
    const ahead = inHead.filter((sha) => !inBase.includes(sha));
    const behind = inBase.filter((sha) => !inHead.includes(sha));
    return c.json({
      status: ahead.length
        ? behind.length
          ? "diverged"
          : "ahead"
        : behind.length
          ? "behind"
          : "identical",
      ahead_by: ahead.length,
      behind_by: behind.length,
      total_commits: ahead.length,
      merge_base_commit: { sha: inHead.find((sha) => inBase.includes(sha)) ?? base },
      commits: ahead.reverse().map((sha) => ({ sha })),
    });
  });
  app.get("/repos/:owner/:repo/actions/workflows", (c) => {
    const repo = repoOf(c);
    return c.json({
      total_count: 1,
      workflows: [
        {
          id: 100 + REPOS.indexOf(repo),
          name: "CI",
          path: ".github/workflows/ci.yml",
          state: "active",
        },
      ],
    });
  });
  app.get("/repos/:owner/:repo/actions/runs", (c) => {
    const repo = repoOf(c);
    const q = c.req.query();
    const since = q.created?.startsWith(">=") ? q.created.slice(2) : null;
    const runs = state.ci.runs
      .filter(
        (r) =>
          r.repo === repo &&
          (!q.head_sha || r.head_sha === q.head_sha) &&
          (!since || r.created_at >= since),
      )
      .sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id - a.id);
    return c.json({
      total_count: runs.length,
      workflow_runs: runs.slice(0, Number(q.per_page ?? 30)).map(({ repo: _r, ...r }) => r),
    });
  });
  app.get("/repos/:owner/:repo/actions/runs/:id/jobs", (c) => {
    const jobs = state.ci.jobs.filter((j) => j.run_id === Number(c.req.param("id")));
    return c.json({ total_count: jobs.length, jobs });
  });
  app.get("/repos/:owner/:repo/check-runs/:id/annotations", (c) =>
    c.json(state.ci.annotations.get(Number(c.req.param("id"))) ?? []),
  );
  app.get("/repos/:owner/:repo/contents/*", (c) => {
    const prefix = `/repos/${repoOf(c)}/contents/`;
    const path = decodeURIComponent(c.req.path.slice(prefix.length));
    const text = state.ci.files[`${repoOf(c)}:${path}`];
    if (text === undefined) return c.json({ message: "Not Found" }, 404);
    return c.json({ content: Buffer.from(text).toString("base64"), encoding: "base64" });
  });
  const usage = (c: Context) => {
    const items = state.ci.usage[c.req.param("owner") ?? ""];
    return items ? c.json({ usageItems: items }) : c.json({ message: "Not Found" }, 404);
  };
  app.get("/organizations/:owner/settings/billing/usage", usage);
  app.get("/users/:owner/settings/billing/usage", usage);
  app.get("/organizations/:owner/settings/billing/budgets", (c) => {
    const budgets = state.ci.budgets[c.req.param("owner")];
    return budgets ? c.json({ budgets }) : c.json({ message: "Not Found" }, 404);
  });
  app.get("/rate_limit", (c) =>
    c.json({ resources: { core: state.rateLimit }, rate: state.rateLimit }),
  );
  app.get("/repos/:owner/:repo/milestones", (c) =>
    c.json([
      {
        title: "v1.0",
        html_url: `https://github.com/${repoOf(c)}/milestone/1`,
        open_issues: 2,
        closed_issues: 3,
        due_on: null,
      },
    ]),
  );

  app.patch("/repos/:owner/:repo/pulls/:number", async (c) => {
    const body = (await c.req.json()) as { body?: string };
    state.writes.push({
      method: "PATCH",
      path: c.req.path,
      body,
      token: token(c.req.header("authorization")),
    });
    const pull = state.pulls
      .get(repoOf(c))
      ?.find((p) => p.number === Number(c.req.param("number")));
    if (!pull) return c.json({ message: "Not Found" }, 404);
    if (typeof body.body === "string") pull.body = body.body;
    return c.json(pull);
  });
  app.post("/repos/:owner/:repo/issues", async (c) => {
    const body = (await c.req.json()) as { title: string };
    state.writes.push({
      method: "POST",
      path: c.req.path,
      body,
      token: token(c.req.header("authorization")),
    });
    issueSeq++;
    return c.json(
      {
        number: issueSeq,
        html_url: `https://github.com/${repoOf(c)}/issues/${issueSeq}`,
        title: body.title,
      },
      201,
    );
  });
  app.post("/repos/:owner/:repo/issues/:number/comments", async (c) => {
    const body = (await c.req.json()) as { body: string };
    state.writes.push({
      method: "POST",
      path: c.req.path,
      body,
      token: token(c.req.header("authorization")),
    });
    return c.json({ id: state.writes.length, body: body.body }, 201);
  });
  app.post("/graphql", async (c) => {
    const body = (await c.req.json()) as { query: string; variables: { id: string } };
    state.writes.push({
      method: "POST",
      path: "/graphql",
      body,
      token: token(c.req.header("authorization")),
    });
    const answer = state.draftMutation;
    if (answer?.converts ?? true)
      for (const pulls of state.pulls.values()) {
        const pull = pulls.find((p) => p.node_id === body.variables.id);
        if (pull) pull.draft = true;
      }
    if (answer?.raw !== undefined) return c.text(answer.raw);
    return c.json(
      answer && "json" in answer
        ? answer.json
        : { data: { convertPullRequestToDraft: { pullRequest: { isDraft: true } } } },
    );
  });

  app.get("/__mock/writes", (c) => c.json(state.writes));
  app.post("/__mock/reset", (c) => {
    state.reset();
    return c.json({ ok: true });
  });
  app.post("/__mock/pulls/:owner/:repo/:number/ready", (c) => {
    const pull = state.pulls
      .get(repoOf(c))
      ?.find((p) => p.number === Number(c.req.param("number")));
    if (pull) pull.draft = false;
    return c.json({ ok: Boolean(pull) });
  });
  return state;
}

/** A fetch implementation that routes requests into a mock app without opening a port. */
export function fetchInto(app: Hono): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    return app.fetch(new Request(`http://mock${url.pathname}${url.search}`, init));
  }) as typeof fetch;
}
