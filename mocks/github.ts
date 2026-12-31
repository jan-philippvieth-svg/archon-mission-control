// A mock of the GitHub REST/GraphQL endpoints Mission Control reads and writes, on SYNTHETIC
// DEMO DATA. Writes are recorded so tests can assert what was (and was not) attempted.
import { Hono } from "hono";

export interface MockGitHub {
  app: Hono;
  writes: Array<{ method: string; path: string; body: unknown; token: string | null }>;
  pulls: Map<string, SyntheticPull[]>;
  reset(): void;
}

interface SyntheticPull {
  number: number;
  node_id: string;
  title: string;
  html_url: string;
  draft: boolean;
  state: string;
  body: string | null;
  updated_at: string;
  head: { ref: string; sha: string };
  base: { ref: string };
  user: { login: string };
}

const REPOS = ["demo-org/demo-api", "demo-org/demo-web", "demo-org/demo-docs"];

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
    head: { ref, sha: `${n}`.padStart(40, "a") },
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

export function createMockGitHub(now: () => number = Date.now): MockGitHub {
  const state: MockGitHub = {
    app: new Hono(),
    writes: [],
    pulls: seedPulls(now()),
    reset() {
      state.writes.length = 0;
      state.pulls = seedPulls(now());
      issueSeq = 100;
    },
  };
  let issueSeq = 100;
  const app = state.app;
  const repoOf = (c: { req: { param: (k: string) => string } }) =>
    `${c.req.param("owner")}/${c.req.param("repo")}`;
  const iso = (m: number) => new Date(now() - m * 60_000).toISOString();
  const token = (h: string | undefined) => (h ? h.replace(/^Bearer\s+/i, "") : null);

  app.get("/repos/:owner/:repo/pulls", (c) => c.json(state.pulls.get(repoOf(c)) ?? []));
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
    const failing = repo.endsWith("demo-web");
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
      ],
    });
  });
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
  app.post("/graphql", async (c) => {
    const body = (await c.req.json()) as { query: string; variables: { id: string } };
    state.writes.push({
      method: "POST",
      path: "/graphql",
      body,
      token: token(c.req.header("authorization")),
    });
    for (const pulls of state.pulls.values()) {
      const pull = pulls.find((p) => p.node_id === body.variables.id);
      if (pull) pull.draft = true;
    }
    return c.json({ data: { convertPullRequestToDraft: { pullRequest: { isDraft: true } } } });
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
