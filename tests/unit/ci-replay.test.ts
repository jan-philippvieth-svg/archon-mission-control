import { describe, expect, test } from "bun:test";
import { IMPORTED_WORKFLOW_PATH, type LedgerEntry } from "../../src/ci/ledger.ts";
import { type Probe, planReplay, probe } from "../../src/ci/replay.ts";

const REPO = "demo-org/demo-api";
const sha = (n: number) => `${n}`.padStart(40, "a");

function entry(n: number, extra: Partial<LedgerEntry> = {}): LedgerEntry {
  return {
    id: `ci-${n}`,
    projectId: "cb-demo-api",
    repo: REPO,
    prNumber: n,
    branch: `archon/task-${n}`,
    baseBranch: "main",
    headSha: sha(n),
    workflowId: 100,
    workflowName: "CI",
    workflowPath: ".github/workflows/ci.yml",
    event: "pull_request",
    blockedRunId: 9000 + n,
    blockedRunUrl: `https://github.com/${REPO}/actions/runs/${9000 + n}`,
    pendingJobs: ["e2e"],
    dispatchInputs: null,
    reason: "billing",
    reasonDetail: "refused",
    firstBlockedAt: `2026-06-01T0${n % 10}:00:00.000Z`,
    lastCheckedAt: "2026-06-01T10:00:00.000Z",
    lastRunUpdatedAt: null,
    localEvidence: { none: "none" },
    status: "unverified",
    verifiedRunId: null,
    verifiedRunUrl: null,
    resolvedAt: null,
    confirmedBy: null,
    confirmedAt: null,
    ...extra,
  };
}

const pull = (n: number, base: string) => ({
  number: n,
  head: { ref: `archon/task-${n}`, sha: sha(n) },
  base: { ref: base },
});

const available: Probe = { repo: REPO, state: "available", evidence: [] };

function plan(entries: LedgerEntry[], extra: Partial<Parameters<typeof planReplay>[0]> = {}) {
  return planReplay({
    repo: REPO,
    probe: available,
    entries,
    pulls: [pull(1, "main"), pull(2, "archon/task-1"), pull(3, "archon/task-2"), pull(7, "main")],
    isPublic: true,
    runners: { ".github/workflows/ci.yml": ["standard"] },
    githubWebUrl: "https://github.com",
    ...extra,
  });
}

describe("replay plan", () => {
  test("the top of a stack comes first, then the stack from the bottom up", () => {
    const steps = plan([entry(1), entry(7), entry(2), entry(3)]).steps;
    expect(steps.map((s) => s.prNumber)).toEqual([3, 1, 2, 7]);
    expect(steps[0]?.why).toContain("top of its stack");
    expect(steps[3]?.why).not.toContain("top of its stack");
  });

  test("an identical SHA and workflow gives one step; a verified SHA is skipped", () => {
    const result = plan([
      entry(1),
      entry(1, { id: "ci-1-copy" }),
      entry(2),
      entry(2, { id: "ci-2-verified", status: "verified" }),
    ]);
    expect(result.steps.map((s) => s.entryId)).toEqual(["ci-1"]);
    expect(result.skipped.map((s) => [s.entryId, s.why])).toEqual([
      ["ci-1-copy", "identical SHA and workflow as an earlier step"],
      ["ci-2", "already verified on this SHA"],
    ]);
  });

  test("superseded and failed entries are skipped with their reason", () => {
    const result = plan([entry(1, { status: "superseded" }), entry(2, { status: "failed" })]);
    expect(result.steps).toEqual([]);
    expect(result.skipped.map((s) => s.why)).toEqual([
      "not the head of an open pull request any more",
      "a run on this SHA ran and failed; fix the code first",
    ]);
  });

  test("a private-repository step is costly and shows its command only once confirmed", () => {
    const [unconfirmed] = plan([entry(1)], { isPublic: false }).steps;
    expect(unconfirmed).toMatchObject({ costly: true, command: null });
    const [confirmed] = plan(
      [entry(1, { confirmedBy: "ops", confirmedAt: "2026-06-01T11:00:00.000Z" })],
      { isPublic: false },
    ).steps;
    expect(confirmed?.command).toBe(`gh run rerun 9001 --failed --repo ${REPO}`);
  });

  test("a public standard-runner step shows its command directly; larger runners cost", () => {
    expect(plan([entry(1)]).steps[0]).toMatchObject({
      costly: false,
      command: `gh run rerun 9001 --failed --repo ${REPO}`,
      link: `https://github.com/${REPO}/actions/runs/9001`,
    });
    expect(
      plan([entry(1)], { runners: { ".github/workflows/ci.yml": ["larger"] } }).steps[0]?.command,
    ).toBeNull();
  });

  test("an imported entry links its pull request and has no command to run", () => {
    const imported = entry(7, {
      workflowId: null,
      workflowName: "pending CI (imported)",
      workflowPath: IMPORTED_WORKFLOW_PATH,
      blockedRunId: null,
      blockedRunUrl: null,
      reason: "unrecognised",
    });
    const [step] = plan([imported]).steps;
    expect(step).toMatchObject({
      command: null,
      costly: false,
      link: `https://github.com/${REPO}/pull/7`,
    });
    expect(step?.why).toContain("no run to re-run; check the pull request");
  });

  test("a manually dispatched workflow needs confirmation even when free", () => {
    expect(plan([entry(1, { event: "workflow_dispatch" })]).steps[0]).toMatchObject({
      manual: true,
      command: null,
    });
  });

  test("a plan without an available probe says to start with step 1 alone", () => {
    const blocked: Probe = { repo: REPO, state: "blocked", evidence: [] };
    expect(plan([entry(1)], { probe: blocked }).advice).toContain("step 1 alone first");
  });
});

describe("availability probe", () => {
  const blockedAt = [{ reason: "billing" as const, firstBlockedAt: "2026-06-01T08:00:00.000Z" }];
  const run = (createdAt: string, started: boolean, blocked: "billing" | null = null) => ({
    runId: 1,
    createdAt,
    url: "https://github.com/x",
    started,
    blocked,
  });

  test("a later run whose jobs started makes CI available", () => {
    expect(
      probe({
        repo: REPO,
        unverified: blockedAt,
        observed: [run("2026-06-01T07:00:00.000Z", true), run("2026-06-01T09:00:00.000Z", true)],
        githubError: null,
        periodStart: null,
      }).state,
    ).toBe("available");
  });

  test("a later refused run keeps it blocked; a reset alone is unknown", () => {
    const base = { repo: REPO, unverified: blockedAt, githubError: null };
    expect(
      probe({
        ...base,
        observed: [run("2026-06-01T09:00:00.000Z", false, "billing")],
        periodStart: null,
      }),
    ).toMatchObject({
      state: "blocked",
      evidence: [
        "run 1 (created 2026-06-01 09:00:00 UTC) was refused for billing after the first block",
      ],
    });
    expect(probe({ ...base, observed: [], periodStart: "2026-06-02T00:00:00.000Z" }).state).toBe(
      "unknown",
    );
    expect(probe({ ...base, observed: [], periodStart: null }).state).toBe("blocked");
    expect(probe({ ...base, observed: [], periodStart: null, githubError: "503" }).state).toBe(
      "unknown",
    );
  });
});
