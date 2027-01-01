import { describe, expect, test } from "bun:test";
import type { Ancestry, CheckRun } from "../../src/github/client.ts";
import {
  type AncestrySnapshot,
  type CompareOutcome,
  classifyPulls,
  type HygieneEntry,
} from "../../src/github/hygiene.ts";
import type { PullWithChecks } from "../../src/orchestrator/poller.ts";

const REPO = "demo-org/demo-api";
const NOW = Date.parse("2026-06-30T12:00:00Z");
const sha = (c: string) => c.repeat(40);
const MAIN = sha("0");

function pull(
  number: number,
  head: string,
  o: {
    ref?: string;
    base?: string;
    checks?: Array<Pick<CheckRun, "name" | "status" | "conclusion">> | null;
    daysIdle?: number;
    fork?: boolean;
    title?: string;
  } = {},
): PullWithChecks {
  return {
    number,
    node_id: `PR_${number}`,
    title: o.title ?? `Synthetic change ${number}`,
    html_url: `https://github.com/${REPO}/pull/${number}`,
    draft: true,
    state: "open",
    body: null,
    updated_at: new Date(NOW - (o.daysIdle ?? 1) * 86_400_000).toISOString(),
    head: {
      ref: o.ref ?? `archon/task-${number}`,
      sha: head,
      repo: { full_name: o.fork ? "someone/fork" : REPO },
    },
    base: { ref: o.base ?? "main" },
    user: { login: "demo-bot" },
    checks: o.checks === undefined ? [] : o.checks,
    checksError: o.checks === null ? "synthetic 502" : null,
  };
}

const ahead = (...commits: string[]): Ancestry => ({
  status: "ahead",
  aheadBy: commits.length,
  behindBy: 0,
  mergeBase: MAIN,
  totalCommits: commits.length,
  commits,
});
const behind: Ancestry = {
  status: "behind",
  aheadBy: 0,
  behindBy: 2,
  mergeBase: sha("1"),
  totalCommits: 0,
  commits: [],
};

function ancestry(
  compares: Record<string, CompareOutcome>,
  tips: Record<string, string> = {},
): AncestrySnapshot {
  return {
    defaultBranch: "main",
    tips: { main: MAIN, ...tips },
    compares: Object.fromEntries(
      Object.entries(compares).map(([k, v]) => [k.includes("...") ? k : `${MAIN}...${k}`, v]),
    ),
    heads: "",
  };
}

function classify(
  pulls: PullWithChecks[],
  a: AncestrySnapshot | null,
  blocked: string[] = [],
  ancestryError: string | null = null,
) {
  const out = classifyPulls({
    repo: REPO,
    pulls,
    ancestry: a,
    ancestryError,
    blockedChecks: () => blocked,
    now: NOW,
  });
  const by = new Map(out.pulls.map((e) => [e.number, e]));
  return (n: number) => by.get(n) as HygieneEntry;
}

describe("PR hygiene classification", () => {
  test("each class, with its recommendation and evidence", () => {
    const [h1, h2, h3, h4, h5] = [sha("1"), sha("2"), sha("3"), sha("4"), sha("5")];
    const of = classify(
      [
        pull(1, h1, { ref: "archon/base" }),
        pull(2, h2, { base: "archon/base" }),
        pull(3, h3),
        pull(4, h4),
        pull(5, h5),
        pull(6, h5),
        pull(7, sha("7"), { checks: [{ name: "test", status: "in_progress", conclusion: null }] }),
        pull(8, sha("8"), { daysIdle: 40 }),
        pull(9, sha("9"), {
          checks: [{ name: "lint", status: "completed", conclusion: "failure" }],
        }),
        pull(10, sha("a")),
        pull(11, sha("b")),
      ],
      ancestry(
        {
          [h1]: ahead(h1),
          [`${h1}...${h2}`]: ahead(h2),
          [h2]: ahead(h1, h2),
          [h3]: ahead(h3),
          [h4]: behind,
          [h5]: ahead(h3, h5),
          [sha("7")]: ahead(sha("7")),
          [sha("8")]: ahead(sha("8")),
          [sha("9")]: ahead(sha("9")),
          [sha("a")]: ahead(sha("a")),
          [sha("b")]: ahead(sha("b")),
        },
        { "archon/base": h1 },
      ),
      [],
    );
    expect(of(1)).toMatchObject({
      classification: "stacked-base",
      recommendation: "keep: base of #2",
    });
    expect(of(2).classification).toBe("active");
    expect(of(3)).toMatchObject({
      classification: "superseded",
      action: "close",
      recommendation: "close with reference to #5",
    });
    expect(of(3).commands).toContain(`git merge-base --is-ancestor ${h3} ${h5} && echo contained`);
    expect(of(4)).toMatchObject({ classification: "integrated", action: "close" });
    expect(of(4).evidence).toContainEqual({
      check: `compare main@${MAIN.slice(0, 7)}...${h4.slice(0, 7)}`,
      result: "behind, ahead by 0, behind by 2 (head is an ancestor of the branch tip)",
    });
    expect(of(4).commands[0]).toBe(`git merge-base --is-ancestor ${h4} ${MAIN} && echo contained`);
    expect(of(5).classification).toBe("active");
    expect(of(6)).toMatchObject({
      classification: "duplicate",
      recommendation: "close as duplicate of #5",
    });
    expect(of(7)).toMatchObject({
      classification: "checks-pending",
      recommendation: "keep: pending checks",
      commands: [`gh pr checks 7 --repo ${REPO}`],
    });
    expect(of(8)).toMatchObject({ classification: "stale", action: "review" });
    expect(of(9).classification).toBe("checks-failing");
    expect(of(10).classification).toBe("active");
  });

  test("checks GitHub never ran mark a PR blocked", () => {
    const of = classify([pull(1, sha("1"))], ancestry({ [sha("1")]: ahead(sha("1")) }), ["e2e"]);
    expect(of(1)).toMatchObject({
      classification: "checks-blocked",
      recommendation: "keep: blocked checks",
    });
    expect(of(1).evidence).toContainEqual({ check: "checks GitHub never ran", result: "e2e" });
  });

  test("a check GitHub never ran is blocked, not failing", () => {
    const checks = [
      { name: "e2e", status: "completed", conclusion: "failure" },
      { name: "unit", status: "completed", conclusion: "success" },
    ] as const;
    const of = classify(
      [pull(1, sha("1"), { checks: [...checks] })],
      ancestry({ [sha("1")]: ahead(sha("1")) }),
      ["e2e"],
    );
    expect(of(1).classification).toBe("checks-blocked");
    expect(of(1).evidence.map((e) => e.check)).not.toContain("checks failing");
  });

  test("precedence: stack base over containment, integration over superseded, closing over checks", () => {
    const [h1, h2, h3] = [sha("1"), sha("2"), sha("3")];
    const stack = classify(
      [pull(1, h1, { ref: "archon/base" }), pull(2, h2, { base: "archon/base" }), pull(3, h3)],
      ancestry(
        { [h1]: ahead(h1), [h2]: ahead(h1, h2), [`${h1}...${h2}`]: ahead(h2), [h3]: ahead(h1, h3) },
        { "archon/base": h1 },
      ),
    );
    expect(stack(1).classification).toBe("stacked-base");
    expect(stack(1).evidence.map((e) => e.check)).toContain("contained in #3");

    const landed = classify(
      [pull(1, h1), pull(2, h2)],
      ancestry({ [h1]: behind, [h2]: ahead(h1, h2) }),
    );
    expect(landed(1).recommendation).toBe("close: already integrated into main");

    const pending = [{ name: "test", status: "queued", conclusion: null }];
    const sup = classify(
      [pull(1, h1, { checks: pending }), pull(2, h2)],
      ancestry({ [h1]: ahead(h1), [h2]: ahead(h1, h2) }),
    );
    expect(sup(1)).toMatchObject({ classification: "superseded", action: "close" });
    expect(sup(1).evidence.map((e) => e.check)).toContain("checks pending");
  });

  test("a fork's head branch is never a stack base", () => {
    const [h1, h2] = [sha("1"), sha("2")];
    const of = classify(
      [pull(1, h1, { ref: "archon/base", fork: true }), pull(2, h2, { base: "archon/base" })],
      ancestry({ [h1]: ahead(h1) }),
    );
    expect(of(1).classification).toBe("active");
  });

  test("missing, failed or truncated ancestry is evidence, never a close or keep recommendation, even over checks", () => {
    const [h1, h2] = [sha("1"), sha("2")];
    const unverified = {
      classification: "unverified",
      action: "review",
      recommendation: "review: ancestry unavailable",
    };
    const none = classify([pull(1, h1)], null);
    expect(none(1)).toMatchObject(unverified);
    expect(none(1).evidence).toContainEqual({ check: "ancestry", result: "not evaluated yet" });

    const broken = classify([pull(1, h1)], null, [], "GET branches/main → 502");
    expect(broken(1)).toMatchObject(unverified);
    expect(broken(1).evidence).toContainEqual({
      check: "ancestry",
      result: "ancestry unavailable: GET branches/main → 502",
    });

    const failed = classify([pull(1, h1)], ancestry({ [h1]: { error: "GET compare → 404" } }));
    expect(failed(1)).toMatchObject(unverified);
    expect(failed(1).evidence[0]?.result).toBe("ancestry unavailable: GET compare → 404");

    const pending = [{ name: "test", status: "queued", conclusion: null }];
    const checked = classify([pull(1, h1, { checks: pending })], null);
    expect(checked(1)).toMatchObject(unverified);
    expect(checked(1).evidence).toContainEqual({ check: "checks pending", result: "test: queued" });

    const truncated = classify(
      [pull(1, h1), pull(2, h2)],
      ancestry({ [h1]: ahead(h1), [h2]: { ...ahead(h2), totalCommits: 300 } }),
    );
    expect(truncated(1).classification).toBe("active");
    expect(truncated(1).evidence).toContainEqual({
      check: "contained in #2",
      result: "inconclusive: GitHub listed 1 of #2's 300 commits",
    });
  });

  test("the stale boundary is 30 days", () => {
    const of = classify(
      [pull(1, sha("1"), { daysIdle: 29 }), pull(2, sha("2"), { daysIdle: 30 })],
      ancestry({ [sha("1")]: ahead(sha("1")), [sha("2")]: ahead(sha("2")) }),
    );
    expect(of(1).classification).toBe("active");
    expect(of(2).classification).toBe("stale");
  });

  test("commands carry only numbers, hex SHAs and the configured repository", () => {
    const [h1, h2] = [sha("1"), sha("2")];
    const title = 'Fix"; rm -rf / #';
    const of = classify(
      [
        pull(1, h1, { title, ref: "x;$(id)" }),
        pull(2, h2, { title }),
        pull(3, "not-a-sha"),
        pull(4, "not-a-sha"),
      ],
      ancestry({ [h1]: ahead(h1), [h2]: ahead(h1, h2) }),
    );
    const all = [1, 2, 3, 4].flatMap((n) => of(n).commands).join("\n");
    expect(of(1).commands.length).toBeGreaterThan(0);
    expect(all).not.toContain("rm -rf");
    expect(all).not.toContain("$(id)");
    expect(of(4)).toMatchObject({ classification: "duplicate", commands: [] });
  });
});
