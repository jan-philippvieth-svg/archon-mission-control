import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createMockGitHub, fetchInto } from "../../mocks/github.ts";
import { GitHubClient, GitHubError, WRITE_ALLOWLIST } from "../../src/github/client.ts";
import { planDraftActions, rewriteClosingKeywords } from "../../src/github/draft-guard.ts";

const policy = {
  governedBranchPrefix: "archon/",
  enforceDraft: true,
  rewriteClosingKeywords: true,
  canWrite: true,
};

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
    expect(WRITE_ALLOWLIST.map((r) => `${r.method} ${r.path.source}`)).toHaveLength(3);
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
      headSha: "41".padStart(40, "a"),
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
    const actions = planDraftActions(pulls, policy);
    expect(actions.map((a) => a.kind)).toEqual(["restore-draft", "rewrite-keywords"]);
    await client.convertToDraft(pulls[0]?.node_id ?? "");
    expect(mock.pulls.get("demo-org/demo-web")?.[0]?.draft).toBe(true);
  });

  test("without a write token a flipped PR escalates instead of being changed", async () => {
    const { client } = github();
    const pulls = await client.openPulls("demo-org/demo-web");
    const actions = planDraftActions(pulls, { ...policy, canWrite: false });
    expect(actions.every((a) => a.kind === "escalate")).toBe(true);
  });

  test("PRs outside the governed branch prefix are left alone", async () => {
    const { client } = github("synthetic-write");
    const pulls = await client.openPulls("demo-org/demo-web");
    expect(planDraftActions(pulls, { ...policy, governedBranchPrefix: "release/" })).toEqual([]);
  });
});
