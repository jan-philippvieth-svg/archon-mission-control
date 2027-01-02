import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createMockGitHub, fetchInto, pullSha } from "../../mocks/github.ts";
import { GitHubClient, GitHubError, WRITE_ALLOWLIST } from "../../src/github/client.ts";
import {
  classifyProvenance,
  planDraftActions,
  type Provenance,
  type ProvenanceRecords,
  rewriteClosingKeywords,
} from "../../src/github/draft-guard.ts";

const policy = { enforceDraft: true, rewriteClosingKeywords: true, canWrite: true };
const governed = (): Provenance => ({ verdict: "governed", evidence: ["synthetic"] });

function github(writeToken?: string) {
  const mock = createMockGitHub();
  const client = new GitHubClient({
    apiUrl: "https://api.github.com",
    readToken: "synthetic-read",
    writeToken,
    fetch: fetchInto(mock.app),
  });
  return { mock, client };
}

describe("GitHub client", () => {
  test("reads pulls with draft flag, issues without PRs, and check runs", async () => {
    const { client } = github();
    const pulls = await client.openPulls("demo-org/demo-web");
    expect(pulls[0]?.draft).toBe(false);
    const issues = await client.openIssues("demo-org/demo-api");
    expect(issues.map((i) => i.number)).toEqual([12, 8, 15]);
    const checks = await client.checkRuns("demo-org/demo-web", "x");
    expect(checks.map((c) => c.conclusion)).toEqual(["success", "failure"]);
  });

  test("the client contains no merge, ready, release, deployment, dispatch, re-run or cancel call", () => {
    const source = readFileSync(join(import.meta.dir, "../../src/github/client.ts"), "utf8");
    for (const forbidden of [
      /\/merge\b/,
      /markPullRequestReadyForReview/,
      /\/releases\b/,
      /\/deployments\b/,
      /\/dispatches\b/,
      /\/rerun/,
      /\/cancel\b/,
    ]) {
      expect(source).not.toMatch(forbidden);
    }
    expect(WRITE_ALLOWLIST.map((r) => `${r.method} ${r.path.source}`)).toHaveLength(4);
    const comment = WRITE_ALLOWLIST.find((r) => r.path.test("/repos/o/r/issues/7/comments"));
    expect(comment?.bodyKeys).toEqual(["body"]);
  });

  test("writes are refused without a write token and never use the read token", async () => {
    const { client, mock } = github();
    await expect(client.updatePullBody("demo-org/demo-web", 17, "x")).rejects.toThrow(
      /no GitHub write token/,
    );
    expect(mock.writes).toEqual([]);
    const writer = github("synthetic-write");
    await writer.client.updatePullBody("demo-org/demo-web", 17, "Refs #8");
    expect(writer.mock.writes[0]?.token).toBe("synthetic-write");
  });
});

describe("GitHub limits", () => {
  async function failure(client: GitHubClient): Promise<GitHubError> {
    try {
      await client.workflowRuns("demo-org/demo-api", {});
    } catch (err) {
      if (err instanceof GitHubError) return err;
    }
    throw new Error("expected a GitHubError");
  }

  test("every response's rate-limit headers are kept", async () => {
    const { client, mock } = github();
    await client.openPulls("demo-org/demo-api");
    expect(client.lastRateLimit).toMatchObject({
      limit: 5000,
      remaining: 4900,
      resetAt: new Date(mock.rateLimit.reset * 1000).toISOString(),
    });
  });

  test("a 403 with no requests remaining is rate-limited and carries the reset", async () => {
    const { client, mock } = github();
    mock.rateLimit.remaining = 0;
    mock.failures.push({ path: /\/actions\/runs$/, status: 403 });
    const err = await failure(client);
    expect(err.rateLimited).toBe(true);
    expect(err.rateLimit?.resetAt).toBe(new Date(mock.rateLimit.reset * 1000).toISOString());
  });

  test("a 429 with retry-after is rate-limited; a plain 403 is not", async () => {
    const limited = github();
    limited.mock.failures.push({
      path: /\/actions\/runs$/,
      status: 429,
      headers: { "retry-after": "60" },
    });
    const err = await failure(limited.client);
    expect(err.rateLimited).toBe(true);
    expect(err.rateLimit?.retryAfterSeconds).toBe(60);

    const forbidden = github();
    forbidden.mock.failures.push({ path: /\/actions\/runs$/, status: 403 });
    expect((await failure(forbidden.client)).rateLimited).toBe(false);
  });

  test("usage endpoints that answer 404, 403 or 410 throw with that status", async () => {
    for (const status of [404, 403, 410]) {
      const { client, mock } = github();
      if (status !== 404) mock.failures.push({ path: /\/settings\/billing\/usage$/, status });
      const err = await client.billingUsage("demo-org", "Organization", 2026, 6).catch((e) => e);
      expect(err).toBeInstanceOf(GitHubError);
      expect((err as GitHubError).status).toBe(status);
    }
  });

  test("Actions reads parse runs, jobs, annotations and workflow files", async () => {
    const { client, mock } = github();
    const { workflow_runs } = await client.workflowRuns("demo-org/demo-api", {
      headSha: pullSha(41),
    });
    expect(workflow_runs).toHaveLength(1);
    const jobs = await client.runJobs("demo-org/demo-api", workflow_runs[0]?.id ?? 0);
    const e2e = jobs.find((j) => j.name === "e2e");
    expect(e2e?.started_at).toBeNull();
    const annotations = await client.checkRunAnnotations("demo-org/demo-api", e2e?.id ?? 0);
    expect(annotations[0]?.message).toContain("spending limit");
    expect(
      await client.workflowFile("demo-org/demo-api", ".github/workflows/ci.yml", "main"),
    ).toContain("pull_request:");
    expect(mock.writes).toEqual([]);
  });
});

describe("Draft rules", () => {
  test("closing keywords become Refs", () => {
    expect(rewriteClosingKeywords("Fixes #8, closes demo-org/demo-api#3 and resolved: #4")).toBe(
      "Refs #8, Refs demo-org/demo-api#3 and Refs #4",
    );
    expect(rewriteClosingKeywords("Refs #8; prefix #9")).toBe("Refs #8; prefix #9");
  });

  test("a governed PR flipped to ready is restored to Draft and its body rewritten", async () => {
    const { client, mock } = github("synthetic-write");
    const pulls = await client.openPulls("demo-org/demo-web");
    const actions = planDraftActions(pulls, policy, governed);
    expect(actions.map((a) => a.kind)).toEqual(["restore-draft", "rewrite-keywords"]);
    expect(await client.convertToDraft(pulls[0]?.node_id ?? "")).toEqual({ isDraft: true });
    expect(mock.pulls.get("demo-org/demo-web")?.[0]?.draft).toBe(true);
  });

  test("convertToDraft throws a GitHubError unless GitHub's answer confirms isDraft true", async () => {
    const { client, mock } = github("synthetic-write");
    const refusals: Array<[NonNullable<typeof mock.draftMutation>, RegExp]> = [
      [
        {
          json: {
            errors: [
              { type: "FORBIDDEN", message: "Resource not accessible" },
              { type: "NOT_FOUND", message: "y".repeat(500) },
            ],
            data: { convertPullRequestToDraft: null },
          },
          converts: false,
        },
        /^convertPullRequestToDraft refused: FORBIDDEN: Resource not accessible; NOT_FOUND: y+$/,
      ],
      [{ json: { data: null }, converts: false }, /without the pull request/],
      [{ json: {}, converts: false }, /without the pull request/],
      [
        { json: { data: { convertPullRequestToDraft: {} } }, converts: false },
        /without the pull request/,
      ],
      [
        { json: { data: { convertPullRequestToDraft: { pullRequest: {} } } }, converts: false },
        /without the pull request/,
      ],
      [
        {
          json: { data: { convertPullRequestToDraft: { pullRequest: { isDraft: false } } } },
          converts: false,
        },
        /answered isDraft false/,
      ],
      [{ json: { errors: "denied" }, converts: false }, /unexpected answer shape/],
      [{ raw: "not json", converts: false }, /answer is not JSON/],
    ];
    for (const [answer, expected] of refusals) {
      mock.draftMutation = answer;
      const err = await client.convertToDraft("PR_synthetic").catch((e: unknown) => e);
      expect(err).toBeInstanceOf(GitHubError);
      const message = (err as GitHubError).message;
      expect(message).toMatch(expected);
      expect(message.length).toBeLessThan(500);
      for (const secret of ["synthetic-write", "synthetic-read", "authorization", "Bearer"])
        expect(message, secret).not.toContain(secret);
    }
  });

  test("without a write token a flipped PR escalates instead of being changed", async () => {
    const { client } = github();
    const pulls = await client.openPulls("demo-org/demo-web");
    const actions = planDraftActions(pulls, { ...policy, canWrite: false }, governed);
    expect(actions.every((a) => a.kind === "escalate")).toBe(true);
  });

  test("manual PRs are left alone and ambiguous ones only escalate", async () => {
    const { client } = github("synthetic-write");
    const pulls = await client.openPulls("demo-org/demo-web");
    expect(planDraftActions(pulls, policy, () => ({ verdict: "manual", evidence: [] }))).toEqual(
      [],
    );
    const ambiguous = planDraftActions(pulls, policy, () => ({
      verdict: "ambiguous",
      evidence: ["synthetic hint"],
    }));
    expect(ambiguous.map((a) => a.kind)).toEqual(["escalate", "escalate"]);
  });
});

describe("Draft guard provenance", () => {
  const repo = "demo-org/demo-api";
  const pull = (ref: string, headRepo: string | null = repo) => ({
    number: 1,
    node_id: "PR_1",
    title: "t",
    html_url: "https://github.com/demo-org/demo-api/pull/1",
    draft: false,
    state: "open",
    body: null,
    updated_at: "2026-06-01T00:00:00Z",
    head: { ref, sha: "a".repeat(40), repo: headRepo ? { full_name: headRepo } : null },
    base: { ref: "main" },
    user: { login: "demo-bot" },
  });
  const records: ProvenanceRecords = {
    items: [
      { id: "wi-fix", branch: "fix/header-parsing", launched: true },
      { id: "wi-idle", branch: "feat/never-started", launched: false },
    ],
    runs: [
      {
        id: "run-mc",
        workflow: "demo-implement",
        itemId: "wi-products",
        launchedByMissionControl: true,
        workingPath: "/srv/archon/worktrees/products/catalog",
      },
      {
        id: "run-ext",
        workflow: "archon-build-queue",
        itemId: null,
        launchedByMissionControl: false,
        workingPath: "/srv/archon/worktrees/build/12-retry",
      },
    ],
  };
  const verdict = (ref: string, headRepo?: string | null) =>
    classifyProvenance(pull(ref, headRepo), repo, records, ["archon/"]).verdict;

  test("a launched item's branch or a Mission Control run's worktree makes a PR governed", () => {
    expect(verdict("fix/header-parsing")).toBe("governed");
    expect(verdict("products/catalog")).toBe("governed");
    expect(
      classifyProvenance(pull("fix/header-parsing"), repo, records, []).evidence.join(),
    ).toContain("work item wi-fix, launched by Mission Control");
  });

  test("no evidence is manual, whatever the branch name", () => {
    expect(verdict("feat/owner-change")).toBe("manual");
    expect(verdict("fix/by-hand")).toBe("manual");
  });

  test("a branch that only ends a run's worktree path is not that run's branch", () => {
    expect(verdict("catalog")).toBe("manual");
    expect(verdict("12-retry")).toBe("manual");
  });

  test("hints without Mission Control provenance are ambiguous", () => {
    expect(verdict("archon/task-unknown")).toBe("ambiguous");
    expect(verdict("build/12-retry")).toBe("ambiguous");
    expect(verdict("feat/never-started")).toBe("ambiguous");
    expect(verdict("fix/header-parsing", "someone/fork")).toBe("ambiguous");
    expect(verdict("fix/header-parsing", null)).toBe("ambiguous");
  });
});
