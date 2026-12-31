import { describe, expect, test } from "bun:test";
import { SYNTHETIC_WORKFLOW } from "../../mocks/github.ts";
import { adviseWorkflow } from "../../src/ci/advisor.ts";
import type { WorkflowRun } from "../../src/github/client.ts";

const run = (id: number, sha: string, event: string): WorkflowRun => ({
  id,
  name: "CI",
  workflow_id: 1,
  path: ".github/workflows/ci.yml",
  head_sha: sha,
  head_branch: "feature",
  event,
  status: "completed",
  conclusion: "success",
  run_attempt: 1,
  created_at: "2026-06-01T10:00:00Z",
  updated_at: "2026-06-01T10:05:00Z",
  html_url: `https://github.com/demo-org/demo-api/actions/runs/${id}`,
});

const advise = (yamlText: string, extra: Partial<Parameters<typeof adviseWorkflow>[0]> = {}) =>
  adviseWorkflow({
    repo: "demo-org/demo-api",
    path: ".github/workflows/ci.yml",
    yamlText,
    runs: [],
    jobMinutes: {},
    ...extra,
  });

describe("CI efficiency advisor", () => {
  test("push on every branch plus pull_request is a duplicate trigger; a ref group is concurrency", () => {
    const advice = advise(SYNTHETIC_WORKFLOW, {
      runs: [run(1, "a1", "push"), run(2, "a1", "pull_request"), run(3, "b2", "push")],
      jobMinutes: { e2e: [12, 14, 9], lint: [1] },
    });
    const kinds = advice.recommendations.map((r) => r.kind);
    expect(kinds).toEqual([
      "duplicate-trigger",
      "docs-only-trigger",
      "uncached-install",
      "heavy-job-every-commit",
      "redundant-sha-runs",
    ]);
    expect(advice.recommendations[0]).toMatchObject({
      title: "Runs twice per pull-request commit (push on every branch plus pull_request)",
      evidence: expect.stringContaining("1 commit(s) in the history ran from both events"),
    });
    expect(advise(SYNTHETIC_WORKFLOW).recommendations[0]?.title).toBe(
      "Can run twice per pull-request commit (no duplicate in the history yet)",
    );
    expect(advice.recommendations[3]?.evidence).toContain("e2e (median 12.0 min)");
  });

  test("a workflow gating jobs on a changes output gets no docs-only advice", () => {
    const yaml = `on:
  pull_request:
concurrency:
  group: ci-\${{ github.ref }}
jobs:
  changes:
    runs-on: ubuntu-latest
    steps:
      - run: echo
  test:
    needs: changes
    if: needs.changes.outputs.code == 'true'
    runs-on: ubuntu-latest
    steps:
      - run: echo
`;
    expect(advise(yaml).recommendations).toEqual([]);
  });

  test("a workflow without concurrency is told so", () => {
    const kinds = advise("on: [pull_request]\njobs: {}\n").recommendations.map((r) => r.kind);
    expect(kinds).toContain("missing-concurrency");
  });

  test("every recommendation states its risk and how checks keep reporting", () => {
    const advice = advise(
      "on: [push, pull_request]\njobs:\n  a:\n    steps:\n      - run: npm ci\n",
      {
        runs: [run(1, "a1", "push"), run(2, "a1", "pull_request")],
        jobMinutes: { a: [30] },
      },
    );
    expect(advice.recommendations.length).toBe(6);
    for (const r of advice.recommendations) {
      expect(r.risk.length).toBeGreaterThan(20);
      expect(r.keepsChecks.length).toBeGreaterThan(20);
      expect(`${r.title} ${r.saving} ${r.keepsChecks}`).not.toMatch(
        /\b(remove|drop|delete)\b.*check/i,
      );
    }
  });

  test("invalid YAML gives a note and no recommendations", () => {
    const advice = advise("on: [push\njobs: {");
    expect(advice.note).toStartWith("could not parse");
    expect(advice.recommendations).toEqual([]);
  });
});
