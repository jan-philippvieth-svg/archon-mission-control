import { describe, expect, test } from "bun:test";
import {
  type ClassifiedRun,
  classifyRun,
  isContinuationInFlight,
  resumeCheck,
} from "../../src/orchestrator/recovery.ts";

const NOW = Date.parse("2026-12-31T23:25:00Z");
const run = (over: Partial<ClassifiedRun> = {}): ClassifiedRun => ({
  id: "run-1",
  status: "running",
  owner_observation: "reachable",
  last_activity_at: "2026-12-31T23:20:00Z",
  ...over,
});
const classOf = (r: ClassifiedRun, attention: Parameters<typeof classifyRun>[1] = []) =>
  classifyRun(r, attention, NOW, 60).class;

describe("run classification", () => {
  test("an owner Archon reports unreachable makes a running run orphaned, with the facts as evidence", () => {
    expect(
      classifyRun(
        run({ owner_observation: "unreachable", last_activity_at: "2026-12-31T18:59:00Z" }),
        [],
        NOW,
        60,
      ),
    ).toEqual({
      class: "orphaned",
      idleMinutes: 266,
      evidence: [
        "status running",
        "owner unreachable",
        "last activity 2026-12-31T18:59:00Z (266 min ago; staleRunAfterMinutes 60)",
      ],
    });
  });

  test("a paused run or one with an attention item waits, whatever Archon says of its owner", () => {
    expect(classOf(run({ status: "paused", owner_observation: "unreachable" }))).toBe("waiting");
    expect(
      classOf(run({ owner_observation: "unreachable" }), [{ runId: "run-1", kind: "usage_limit" }]),
    ).toBe("waiting");
    expect(classOf(run(), [{ runId: "other", kind: "attention" }])).toBe("active");
  });

  test("a live owner with activity older than staleRunAfterMinutes is silent-but-alive, not orphaned", () => {
    expect(classOf(run({ last_activity_at: "2026-12-31T20:00:00Z" }))).toBe("silent-but-alive");
    expect(classOf(run({ last_activity_at: "2026-12-31T22:30:00Z" }))).toBe("active");
  });

  test("an owner Archon did not observe, or an unread attention list, is unknown", () => {
    expect(classOf(run({ owner_observation: "unknown" }))).toBe("unknown");
    expect(classOf(run({ owner_observation: null }))).toBe("unknown");
    expect(classOf(run({ owner_observation: "unreachable" }), null)).toBe("unknown");
  });

  test("finished runs are ended", () => {
    for (const status of ["completed", "failed", "cancelled"] as const)
      expect(classOf(run({ status }))).toBe("ended");
  });
});

describe("resume check", () => {
  const nodes = [
    { node_id: "plan", state: "completed" },
    { node_id: "implement", state: "failed" },
  ];
  const branch = { name: "feat/quota-strategy", present: true };

  test("a failed run with its worktree and branch is resumable and names the nodes resume skips", () => {
    expect(resumeCheck({ status: "failed", worktree: "present", branch, nodes })).toEqual({
      verdict: "resumable",
      reasons: [
        "status failed",
        "worktree present",
        "branch feat/quota-strategy present",
        "resume skips the completed nodes plan",
      ],
    });
  });

  test("a failed run without node states from Archon is left to the operator", () => {
    expect(
      resumeCheck({ status: "failed", worktree: "present", branch, nodes: null }).verdict,
    ).toBe("manual");
  });

  test("a run whose worktree is gone but whose branch is kept is adopted; an orphaned running run is adopted after its abandon", () => {
    expect(resumeCheck({ status: "cancelled", worktree: "absent", branch, nodes }).verdict).toBe(
      "adopt",
    );
    expect(resumeCheck({ status: "failed", worktree: "absent", branch, nodes }).verdict).toBe(
      "adopt",
    );
    expect(
      resumeCheck({ status: "running", worktree: "present", branch, nodes }).reasons.at(-1),
    ).toContain("Archon resumes only failed runs");
  });

  test("without a known branch there is neither a resume nor an adopt", () => {
    expect(resumeCheck({ status: "failed", worktree: "absent", branch: null, nodes }).verdict).toBe(
      "manual",
    );
    expect(
      resumeCheck({
        status: "failed",
        worktree: "absent",
        branch: { ...branch, present: false },
        nodes,
      }).verdict,
    ).toBe("manual");
  });
});

test("Archon's answer for a run already continuing elsewhere is recognised", () => {
  expect(isContinuationInFlight("409: Workflow run is already continuing in another process")).toBe(
    true,
  );
  expect(isContinuationInFlight("Cannot resume workflow in 'running' status")).toBe(false);
});
