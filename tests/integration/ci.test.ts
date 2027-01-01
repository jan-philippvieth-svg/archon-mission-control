import { describe, expect, test } from "bun:test";
import { BILLING_REFUSAL, pullSha } from "../../mocks/github.ts";
import {
  IMPORTED_WORKFLOW_PATH,
  type LedgerEntry,
  listLedger,
  recordConfirmation,
  recordImportedPending,
} from "../../src/ci/ledger.ts";
import { ciKeys } from "../../src/ci/monitor.ts";
import type { Probe } from "../../src/ci/replay.ts";
import type { RateLimit } from "../../src/github/client.ts";
import { listDecisions } from "../../src/orchestrator/decisions.ts";
import { recentAudit } from "../../src/store/audit.ts";
import { getSnapshot } from "../../src/store/snapshots.ts";
import { harness } from "../fixtures/harness.ts";

const API = "demo-org/demo-api";
const REFRESH_MS = 16 * 60_000;

function onlyEntry(h: ReturnType<typeof harness>): LedgerEntry {
  const entries = listLedger(h.app.db);
  expect(entries).toHaveLength(1);
  return entries[0] as LedgerEntry;
}

const openCi = (h: ReturnType<typeof harness>, category: "ci-blocked" | "ci-budget") =>
  listDecisions(h.app.db, { status: "open" }).filter((d) => d.category === category);

const green = [
  { name: "lint", conclusion: "success", minutes: 1 },
  { name: "test", conclusion: "success", minutes: 4 },
  { name: "e2e", conclusion: "success", minutes: 6 },
];

describe("blocked verification ledger", () => {
  test("a job refused for billing opens an UNVERIFIED entry, a ci-blocked decision and an audit entry", async () => {
    const h = harness();
    await h.app.orchestrator.tick();
    const blockedRun = h.github.ci.runs.find((r) => r.head_sha === pullSha(41));
    expect(onlyEntry(h)).toMatchObject({
      repo: API,
      prNumber: 41,
      branch: "archon/task-validate-headers",
      headSha: pullSha(41),
      workflowPath: ".github/workflows/ci.yml",
      reason: "billing",
      pendingJobs: ["e2e"],
      status: "unverified",
      firstBlockedAt: blockedRun?.created_at,
      dispatchInputs: { suite: { description: "Test suite", default: "full" } },
      localEvidence: { none: "no local evidence recorded by Mission Control for this branch" },
    });
    const [decision] = openCi(h, "ci-blocked");
    expect(decision?.title).toBe(`GitHub Actions did not run CI on ${API}: billing`);
    expect(decision?.evidence[0]?.url).toBe(blockedRun?.html_url);
    const blocked = recentAudit(h.app.db).find((a) => a.action === "ci.ledger.blocked");
    expect(blocked?.target).toBe(`${API}#41`);

    await h.app.orchestrator.tick();
    expect(openCi(h, "ci-blocked")).toHaveLength(1);
    expect(recentAudit(h.app.db).filter((a) => a.action === "ci.ledger.blocked")).toHaveLength(1);
  });

  test("a passing re-run on the exact SHA verifies the entry and closes the decision; a pass on another SHA does not", async () => {
    const h = harness();
    await h.app.orchestrator.tick();
    h.advance(60_000);
    h.github.ci.addRun({
      repo: API,
      sha: pullSha(99),
      branch: "archon/other",
      ago: 0,
      jobs: green,
    });
    await h.app.orchestrator.tick();
    expect(onlyEntry(h).status).toBe("unverified");

    const entry = onlyEntry(h);
    h.advance(60_000);
    h.github.ci.rerun(entry.blockedRunId as number, green);
    await h.app.orchestrator.tick();
    expect(onlyEntry(h)).toMatchObject({
      status: "verified",
      verifiedRunId: entry.blockedRunId,
    });
    expect(openCi(h, "ci-blocked")).toEqual([]);
    expect(recentAudit(h.app.db).some((a) => a.action === "ci.ledger.verified")).toBe(true);
  });

  test("a passing run on an imported entry's head verifies the workflow's entry, never the imported one", async () => {
    const h = harness();
    recordImportedPending(
      h.app.db,
      {
        projectId: "cb-demo-api",
        repo: API,
        prNumber: 41,
        branch: "archon/task-validate-headers",
        headSha: pullSha(41),
        pendingJobs: ["test matrix"],
        reasonDetail: "imported from a synthetic pending-ci file",
        firstBlockedAt: "2026-06-01T00:00:00.000Z",
      },
      { name: "test", kind: "operator" },
      h.now(),
    );
    await h.app.orchestrator.tick();
    const entry = (path: string) => listLedger(h.app.db).find((e) => e.workflowPath === path);
    h.advance(60_000);
    h.github.ci.rerun(entry(".github/workflows/ci.yml")?.blockedRunId as number, green);
    await h.app.orchestrator.tick();
    expect(entry(".github/workflows/ci.yml")?.status).toBe("verified");
    expect(entry(IMPORTED_WORKFLOW_PATH)).toMatchObject({
      status: "unverified",
      verifiedRunId: null,
    });
    expect(openCi(h, "ci-blocked").map((d) => d.title)).toEqual([
      `GitHub Actions did not run CI on ${API}: unrecognised`,
    ]);
  });

  test("a re-run whose job ran and failed marks the entry failed, whatever its output says", async () => {
    const h = harness();
    await h.app.orchestrator.tick();
    h.advance(60_000);
    h.github.ci.rerun(onlyEntry(h).blockedRunId as number, [
      { name: "lint", conclusion: "success" },
      {
        name: "e2e",
        conclusion: "failure",
        started: true,
        annotations: [
          "API rate limit exceeded for user ID 1.",
          "Process completed with exit code 1.",
        ],
      },
    ]);
    await h.app.orchestrator.tick();
    expect(onlyEntry(h).status).toBe("failed");
  });

  test("a re-run refused again keeps the entry unverified with its first-blocked time", async () => {
    const h = harness();
    await h.app.orchestrator.tick();
    const before = onlyEntry(h);
    h.advance(60_000);
    h.github.ci.rerun(before.blockedRunId as number, [
      { name: "e2e", conclusion: "failure", annotations: ["usage limit has been reached"] },
    ]);
    await h.app.orchestrator.tick();
    expect(onlyEntry(h)).toMatchObject({
      status: "unverified",
      reason: "quota",
      firstBlockedAt: before.firstBlockedAt,
    });
  });

  test("a new head SHA supersedes the old entry, which never counts as passed", async () => {
    const h = harness();
    await h.app.orchestrator.tick();
    const pull = h.github.pulls.get(API)?.[0];
    if (!pull) throw new Error("fixture missing");
    pull.head.sha = pullSha(4141);
    await h.app.orchestrator.tick();
    expect(onlyEntry(h)).toMatchObject({ status: "superseded", verifiedRunId: null });
    expect(openCi(h, "ci-blocked")).toEqual([]);
  });

  test("a job that never started under an unrecognised annotation stays blocked, not failed", async () => {
    const h = harness();
    await h.app.orchestrator.tick();
    h.advance(60_000);
    h.github.ci.rerun(onlyEntry(h).blockedRunId as number, [
      { name: "lint", conclusion: "success" },
      { name: "e2e", conclusion: "failure", annotations: ["A notice GitHub reworded."] },
    ]);
    await h.app.orchestrator.tick();
    expect(onlyEntry(h)).toMatchObject({
      status: "unverified",
      reason: "unrecognised",
      reasonDetail: "job e2e never started: A notice GitHub reworded.",
    });
  });

  test("a re-run cancelled before any job ran keeps the entry unverified and its decision open", async () => {
    const h = harness();
    await h.app.orchestrator.tick();
    h.advance(60_000);
    h.github.ci.rerun(onlyEntry(h).blockedRunId as number, [
      { name: "lint", conclusion: "cancelled", started: false },
      { name: "e2e", conclusion: "cancelled", started: false },
    ]);
    await h.app.orchestrator.tick();
    expect(onlyEntry(h)).toMatchObject({ status: "unverified", reason: "billing" });
    expect(openCi(h, "ci-blocked")).toHaveLength(1);
  });

  test("a --failed re-run whose refused job is cancelled before starting stays unverified", async () => {
    const h = harness();
    await h.app.orchestrator.tick();
    h.advance(60_000);
    h.github.ci.rerun(onlyEntry(h).blockedRunId as number, [
      { name: "lint", conclusion: "success" },
      { name: "test", conclusion: "success" },
      { name: "e2e", conclusion: "cancelled", started: false },
    ]);
    await h.app.orchestrator.tick();
    expect(onlyEntry(h)).toMatchObject({ status: "unverified", reason: "billing" });
    expect(openCi(h, "ci-blocked")).toHaveLength(1);
  });

  test("a confirmation covers one blocked run: an entry that failed and is refused again needs a new one", async () => {
    const h = harness();
    await h.app.orchestrator.tick();
    const alice = { name: "alice", kind: "operator" as const };
    const { id, blockedRunId } = recordConfirmation(h.app.db, onlyEntry(h).id, alice, h.now());
    h.advance(60_000);
    h.github.ci.rerun(blockedRunId as number, [
      { name: "e2e", conclusion: "failure", started: true, annotations: ["exit code 1"] },
    ]);
    await h.app.orchestrator.tick();
    expect(onlyEntry(h)).toMatchObject({ status: "failed", confirmedBy: "alice" });
    h.advance(60_000);
    h.github.ci.rerun(blockedRunId as number, [
      { name: "e2e", conclusion: "failure", annotations: [BILLING_REFUSAL] },
    ]);
    await h.app.orchestrator.tick();
    expect(onlyEntry(h)).toMatchObject({
      status: "unverified",
      confirmedBy: null,
      confirmedAt: null,
      verifiedRunId: null,
    });
    expect(recordConfirmation(h.app.db, id, alice, h.now()).confirmedBy).toBe("alice");
  });

  test("an open pull request beyond the first page of the pull list stays unverified; a closed one is superseded", async () => {
    const h = harness();
    await h.app.orchestrator.tick();
    const pulls = h.github.pulls.get(API) ?? [];
    const first = pulls[0];
    if (!first) throw new Error("fixture missing");
    for (let n = 100; n < 150; n++)
      pulls.unshift({
        ...first,
        number: n,
        node_id: `PR_synthetic_newer_${n}`,
        head: { ref: `feature/newer-${n}`, sha: pullSha(n) },
        base: { ref: "main" },
      });
    await h.app.orchestrator.tick();
    expect(onlyEntry(h).status).toBe("unverified");
    first.state = "closed";
    await h.app.orchestrator.tick();
    expect(onlyEntry(h)).toMatchObject({
      status: "superseded",
      reasonDetail: expect.stringContaining("pull request #41 is no longer open"),
    });
  });

  test("an unreadable run of one SHA does not stop verifying the others", async () => {
    const h = harness();
    const pulls = h.github.pulls.get(API) ?? [];
    const first = pulls[0];
    if (!first) throw new Error("fixture missing");
    pulls.push({
      ...first,
      number: 43,
      node_id: "PR_synthetic_demo-api_43",
      head: { ref: "archon/task-43", sha: pullSha(43) },
      base: { ref: "main" },
    });
    const refused = [{ name: "e2e", conclusion: "failure", annotations: [BILLING_REFUSAL] }];
    h.github.ci.addRun({ repo: API, sha: pullSha(43), branch: "archon/task-43", jobs: refused });
    await h.app.orchestrator.tick();
    const entry = (pr: number) => listLedger(h.app.db).find((e) => e.prNumber === pr);
    const run41 = entry(41)?.blockedRunId as number;
    h.advance(60_000);
    h.github.ci.rerun(run41, [
      { name: "e2e", conclusion: "failure", started: true, annotations: ["exit code 1"] },
    ]);
    h.github.ci.rerun(entry(43)?.blockedRunId as number, green);
    h.github.failures.push({ path: new RegExp(`/actions/runs/${run41}/jobs$`), status: 500 });
    const report = await h.app.orchestrator.tick();
    expect(entry(41)?.status).toBe("unverified");
    expect(entry(43)?.status).toBe("verified");
    expect(report.notes.join()).toContain(
      `CI verification of ${API} at ${pullSha(41).slice(0, 7)}, run ${run41} failed`,
    );
    const probe = getSnapshot<Record<string, Probe>>(h.app.db, ciKeys.probe)?.data?.[API];
    expect(probe?.state).toBe("unknown");
  });

  test("an unreadable run does not hide another workflow's refusal on the same SHA", async () => {
    const h = harness();
    const run41 = h.github.ci.runs.find((r) => r.head_sha === pullSha(41))?.id as number;
    h.github.ci.addRun({
      repo: API,
      sha: pullSha(41),
      branch: "archon/task-validate-headers",
      path: ".github/workflows/e2e.yml",
      ago: 120,
      jobs: [{ name: "e2e", conclusion: "failure", annotations: [BILLING_REFUSAL] }],
    });
    h.github.failures.push({ path: new RegExp(`/actions/runs/${run41}/jobs$`), status: 500 });
    await h.app.orchestrator.tick();
    expect(listLedger(h.app.db).map((e) => [e.workflowPath, e.status])).toEqual([
      [".github/workflows/e2e.yml", "unverified"],
    ]);
  });

  test("an unreadable pull list supersedes nothing", async () => {
    const h = harness();
    await h.app.orchestrator.tick();
    h.github.failures.push({ path: /\/pulls$/, status: 502 });
    await h.app.orchestrator.tick();
    expect(onlyEntry(h).status).toBe("unverified");
  });
});

describe("usage and limits", () => {
  test("usage endpoints that answer 404, 403 or 410 show as unavailable with the reason", async () => {
    for (const status of [404, 403, 410]) {
      const h = harness();
      if (status !== 404)
        h.github.failures.push({ path: /\/settings\/billing\//, status, body: { message: "no" } });
      await h.app.orchestrator.tick();
      const usage = getSnapshot(h.app.db, ciKeys.usage("demo-org"));
      expect(usage?.data).toBeNull();
      expect(usage?.error).toContain(`→ ${status}`);
      expect(getSnapshot(h.app.db, ciKeys.budgets("demo-org"))?.error).toContain(`→ ${status}`);
    }
  });

  test("readable usage over 90% of operator-entered included minutes raises one ci-budget decision per period", async () => {
    const h = harness({
      config: { ci: { accounts: { "demo-org": { includedMinutes: 1000 } } } },
    });
    h.github.ci.usage["demo-org"] = [
      {
        date: "2026-06-01",
        product: "actions",
        sku: "actions_linux",
        quantity: 920,
        unitType: "minutes",
        grossAmount: 7.36,
        discountAmount: 7.36,
        netAmount: 0,
      },
    ];
    await h.app.orchestrator.tick();
    h.advance(REFRESH_MS);
    await h.app.orchestrator.tick();
    const alerts = openCi(h, "ci-budget");
    expect(alerts.map((d) => d.title)).toEqual([
      "demo-org: 90% of the Actions included minutes reached",
    ]);
    expect(alerts[0]?.why).toContain("resets 2026-07-01");
  });

  test("a rate-limited GitHub response defers CI reads, keeps entries UNVERIFIED and records the reset", async () => {
    const h = harness();
    await h.app.orchestrator.tick();
    h.advance(REFRESH_MS);
    h.github.rateLimit.remaining = 0;
    h.github.failures.push({ path: /\/actions\/runs$/, status: 403 });
    const metaReads = () => h.github.requests.filter((r) => r.path === `/repos/${API}`).length;
    const before = metaReads();
    const report = await h.app.orchestrator.tick();
    expect(report.notes.join()).toContain("CI reads deferred: GitHub rate limit reached");
    expect(metaReads()).toBe(before);
    expect(onlyEntry(h).status).toBe("unverified");
    const limit = getSnapshot<RateLimit>(h.app.db, ciKeys.rateLimit)?.data;
    expect(limit).toMatchObject({
      remaining: 0,
      resetAt: new Date(h.github.rateLimit.reset * 1000).toISOString(),
    });
  });

  test("completed runs without jobs do not stop the newer runs from being timed", async () => {
    const h = harness();
    for (let i = 0; i < 25; i++) {
      const id = h.github.ci.addRun({
        repo: API,
        sha: `${i}`.padEnd(40, "c"),
        branch: "main",
        event: "push",
        ago: 9 * 60 - i,
        jobs: [],
      });
      const run = h.github.ci.runs.find((r) => r.id === id);
      if (run) run.conclusion = "startup_failure";
    }
    const newest = h.github.ci.addRun({
      repo: API,
      sha: "d".repeat(40),
      branch: "main",
      jobs: green,
    });
    for (let tick = 0; tick < 3; tick++) {
      await h.app.orchestrator.tick();
      h.advance(REFRESH_MS);
    }
    const timed = h.app.db
      .query<{ n: number }, [number]>("SELECT COUNT(*) AS n FROM ci_job_timings WHERE run_id = ?")
      .get(newest);
    expect(timed?.n).toBe(green.length);
  });

  test("a low remaining rate limit defers the periodic reads but keeps verifying", async () => {
    const h = harness();
    h.github.rateLimit.remaining = 10;
    const report = await h.app.orchestrator.tick();
    expect(report.notes.join()).toContain("CI reads deferred: GitHub rate limit low (10/5000)");
    expect(getSnapshot(h.app.db, ciKeys.meta(API))).toBeNull();
    expect(onlyEntry(h).status).toBe("unverified");
  });
});

describe("availability probe", () => {
  test("the probe turns available when a later run's jobs start", async () => {
    const h = harness();
    await h.app.orchestrator.tick();
    const probes = () => getSnapshot<Record<string, Probe>>(h.app.db, ciKeys.probe)?.data ?? {};
    expect(probes()[API]?.state).toBe("blocked");
    h.advance(REFRESH_MS);
    h.github.ci.addRun({ repo: API, sha: "f".repeat(40), branch: "main", ago: 1, jobs: green });
    await h.app.orchestrator.tick();
    expect(probes()[API]?.state).toBe("available");
    expect(
      recentAudit(h.app.db)
        .filter((a) => a.action === "ci.probe")
        .map((a) => JSON.parse(a.detail).state),
    ).toEqual(["available", "blocked"]);
  });
});

test("Mission Control sends no write to GitHub Actions in any of these scenarios", async () => {
  const h = harness({ writeToken: true });
  await h.app.orchestrator.tick();
  h.advance(REFRESH_MS);
  h.github.ci.rerun(onlyEntry(h).blockedRunId as number, green);
  await h.app.orchestrator.tick();
  h.github.rateLimit.remaining = 0;
  h.github.failures.push({ path: /\/actions\//, status: 429, headers: { "retry-after": "60" } });
  await h.app.orchestrator.tick();
  expect(h.github.writes.filter((w) => w.path.includes("/actions"))).toEqual([]);
  expect(
    h.github.requests.filter(
      (r) => r.method !== "GET" || /\/dispatches|\/rerun|\/cancel/.test(r.path),
    ),
  ).toEqual(h.github.writes.map((w) => ({ method: w.method, path: w.path })));
});
