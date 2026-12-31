import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createMockGitHub, fetchInto } from "../../mocks/github.ts";
import { GitHubClient, WRITE_ALLOWLIST } from "../../src/github/client.ts";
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

  test("the client contains no merge, ready, release, deployment or dispatch call", () => {
    const source = readFileSync(join(import.meta.dir, "../../src/github/client.ts"), "utf8");
    for (const forbidden of [
      /\/merge\b/,
      /markPullRequestReadyForReview/,
      /\/releases\b/,
      /\/deployments\b/,
      /\/dispatches\b/,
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
