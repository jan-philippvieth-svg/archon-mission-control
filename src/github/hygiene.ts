// Read-only PR hygiene: which open pull requests are already integrated, superseded, duplicated,
// carry a stack, wait on checks or went stale, with the evidence and copyable commands for a
// human. The poller stores branch tips and compare results; classification is pure and runs at
// read time on the latest open-PR snapshot. Mission Control never runs the commands it suggests.
import type { PullWithChecks } from "../orchestrator/poller.ts";
import type { Db } from "../store/db.ts";
import { getSnapshot, putSnapshot } from "../store/snapshots.ts";
import { type Ancestry, type GitHubClient, OPEN_PULLS_PAGE } from "./client.ts";

/** Branch tips and compare results are re-read at most this often while PR heads stay unchanged. */
export const HYGIENE_REFRESH_MS = 10 * 60_000;
export const STALE_AFTER_DAYS = 30;

export const hygieneKey = (repo: string) => `github:${repo}:pr-ancestry`;

/** In precedence order: a PR gets the first class whose finding holds. */
export const HYGIENE_CLASSES = [
  "stacked-base",
  "duplicate",
  "integrated",
  "superseded",
  "unverified",
  "checks-failing",
  "checks-blocked",
  "checks-pending",
  "stale",
  "active",
] as const;
export type HygieneClass = (typeof HYGIENE_CLASSES)[number];
export const HYGIENE_ACTIONS = ["keep", "close", "review"] as const;
export type HygieneAction = (typeof HYGIENE_ACTIONS)[number];

export type CompareOutcome = Ancestry | { error: string };

export interface AncestrySnapshot {
  defaultBranch: string;
  /** Branch → tip SHA, for every open PR's base and the default branch. */
  tips: Record<string, string>;
  /** `<tip>...<head>` → GitHub's compare of the PR head against that tip. */
  compares: Record<string, CompareOutcome>;
  /** `number:headSha` of every open PR when this was evaluated. */
  heads: string;
}

export interface Evidence {
  check: string;
  result: string;
}

export interface HygieneEntry {
  number: number;
  title: string;
  url: string;
  headRef: string;
  headSha: string;
  baseRef: string;
  updatedAt: string;
  classification: HygieneClass;
  action: HygieneAction;
  recommendation: string;
  evidence: Evidence[];
  commands: string[];
}

export interface PrHygiene {
  repo: string;
  defaultBranch: string;
  staleAfterDays: number;
  /** GitHub returned a full page of open pull requests, so older ones were not evaluated. */
  listTruncated: boolean;
  pulls: HygieneEntry[];
}

const FAILED = new Set(["failure", "timed_out", "cancelled", "action_required", "startup_failure"]);

const pairKey = (tip: string, head: string) => `${tip}...${head}`;
const short = (sha: string) => sha.slice(0, 7);
/** Only hex SHAs, PR numbers and the configured `owner/name` ever enter a command. */
const isSha = (sha: string) => /^[0-9a-f]{40}$/.test(sha);
const contained = (a: Ancestry) => a.status === "behind" || a.status === "identical";

function headsSignature(pulls: readonly PullWithChecks[]): string {
  return pulls
    .map((p) => `${p.number}:${p.head.sha}`)
    .sort()
    .join(",");
}

/**
 * Re-reads branch tips and compares new tip/head pairs when the open PR heads changed or the last
 * attempt is older than HYGIENE_REFRESH_MS; after a failed attempt it waits HYGIENE_REFRESH_MS
 * even if the heads changed, so a failing read is not retried every tick. A failed compare is
 * kept per pair; a failed branch read fails the refresh and leaves the last good snapshot marked
 * with the error.
 */
export async function refreshHygiene(
  db: Db,
  github: GitHubClient,
  repo: string,
  defaultBranch: string,
  pulls: readonly PullWithChecks[],
  now: number,
): Promise<void> {
  const key = hygieneKey(repo);
  const prev = getSnapshot<AncestrySnapshot>(db, key);
  const heads = headsSignature(pulls);
  const last = prev?.data;
  const recent = prev && now - Date.parse(prev.attemptedAt) < HYGIENE_REFRESH_MS;
  if (recent && (prev.error || (last?.heads === heads && last.defaultBranch === defaultBranch)))
    return;
  const source = `GitHub branches and compare ${repo}`;
  try {
    const tips: Record<string, string> = {};
    for (const branch of new Set([defaultBranch, ...pulls.map((p) => p.base.ref)]))
      tips[branch] = await github.branchHead(repo, branch);
    const compares: Record<string, CompareOutcome> = {};
    for (const p of pulls) {
      for (const branch of new Set([p.base.ref, defaultBranch])) {
        const tip = tips[branch];
        if (!tip) continue;
        const k = pairKey(tip, p.head.sha);
        if (compares[k]) continue;
        const known = last?.compares[k];
        if (known && !("error" in known)) {
          compares[k] = known;
          continue;
        }
        try {
          compares[k] = await github.compare(repo, tip, p.head.sha);
        } catch (err) {
          compares[k] = { error: (err as Error).message };
        }
      }
    }
    const data: AncestrySnapshot = {
      defaultBranch,
      tips,
      compares,
      heads,
    };
    putSnapshot(db, key, source, { data }, now);
  } catch (err) {
    putSnapshot(db, key, source, { error: (err as Error).message }, now);
  }
}

export interface ClassifyInput {
  repo: string;
  pulls: readonly PullWithChecks[];
  ancestry: AncestrySnapshot | null;
  /** Why the last ancestry refresh failed, if it did. */
  ancestryError: string | null;
  /** Check names GitHub never ran for a head SHA (the CI ledger's unverified entries). */
  blockedChecks: (sha: string) => string[];
  now: number;
}

interface Finding {
  cls: HygieneClass;
  action: HygieneAction;
  recommendation: string;
  commands: string[];
}

export function classifyPulls(input: ClassifyInput): PrHygiene {
  const { repo, pulls, ancestry, now } = input;
  const unread = input.ancestryError
    ? `ancestry unavailable: ${input.ancestryError}`
    : "not evaluated yet";
  const defaultBranch = ancestry?.defaultBranch ?? "";
  const gh = (verb: string, n: number, extra = "") => `gh pr ${verb} ${n} --repo ${repo}${extra}`;
  const close = (n: number, comment: string) => gh("close", n, ` --comment "${comment}"`);
  const compareOf = (branch: string, head: string): CompareOutcome | null => {
    const tip = ancestry?.tips[branch];
    return tip ? (ancestry?.compares[pairKey(tip, head)] ?? null) : null;
  };

  const entry = (p: PullWithChecks): HygieneEntry => {
    const evidence: Evidence[] = [];
    const findings: Finding[] = [];
    const sha = p.head.sha;
    const add = (f: Finding) => findings.push(f);

    const children = pulls.filter(
      (q) => q.number !== p.number && q.base.ref === p.head.ref && p.head.repo?.full_name === repo,
    );
    for (const q of children)
      evidence.push({ check: "stack", result: `#${q.number} targets this branch` });
    if (children.length)
      add({
        cls: "stacked-base",
        action: "keep",
        recommendation: `keep: base of ${children.map((q) => `#${q.number}`).join(", ")}`,
        commands: [gh("view", p.number)],
      });

    const twin = pulls.find((q) => q.number < p.number && q.head.sha === sha);
    if (twin) {
      evidence.push({
        check: "same head",
        result: `#${twin.number} has the same head ${short(sha)}`,
      });
      add({
        cls: "duplicate",
        action: "close",
        recommendation: `close as duplicate of #${twin.number}`,
        commands: isSha(sha)
          ? [close(p.number, `Duplicate of #${twin.number} (same head ${short(sha)}).`)]
          : [],
      });
    }

    let ancestryRead = ancestry !== null;
    if (!ancestry) evidence.push({ check: "ancestry", result: unread });
    const branches = ancestry ? new Set([p.base.ref, ancestry.defaultBranch]) : [];
    for (const branch of branches) {
      const tip = ancestry?.tips[branch];
      const cmp = compareOf(branch, sha);
      if (!tip || !cmp || "error" in cmp) ancestryRead = false;
      if (!tip || !cmp) {
        evidence.push({ check: `compare ${branch}...${short(sha)}`, result: unread });
        continue;
      }
      const label = `compare ${branch}@${short(tip)}...${short(sha)}`;
      if ("error" in cmp) {
        evidence.push({ check: label, result: `ancestry unavailable: ${cmp.error}` });
        continue;
      }
      evidence.push({
        check: label,
        result: `${cmp.status}, ahead by ${cmp.aheadBy}, behind by ${cmp.behindBy}${contained(cmp) ? " (head is an ancestor of the branch tip)" : ""}`,
      });
      if (contained(cmp))
        add({
          cls: "integrated",
          action: "close",
          recommendation: `close: already integrated into ${branch}`,
          commands:
            isSha(sha) && isSha(tip)
              ? [
                  `git merge-base --is-ancestor ${sha} ${tip} && echo contained`,
                  close(
                    p.number,
                    `Already integrated (head ${short(sha)} is an ancestor of ${short(tip)}).`,
                  ),
                ]
              : [],
        });
    }

    for (const q of pulls) {
      if (q.number === p.number || q.head.sha === sha) continue;
      const cmp = compareOf(q.base.ref, q.head.sha);
      if (!cmp || "error" in cmp) continue;
      const truncated = cmp.totalCommits > cmp.commits.length;
      if (!cmp.commits.includes(sha)) {
        if (truncated)
          evidence.push({
            check: `contained in #${q.number}`,
            result: `inconclusive: GitHub listed ${cmp.commits.length} of #${q.number}'s ${cmp.totalCommits} commits`,
          });
        continue;
      }
      evidence.push({
        check: `contained in #${q.number}`,
        result: `head ${short(sha)} is one of #${q.number}'s ${cmp.totalCommits} commits ahead of its base`,
      });
      const verify =
        isSha(sha) && isSha(q.head.sha)
          ? [`git merge-base --is-ancestor ${sha} ${q.head.sha} && echo contained`]
          : [];
      if (q.number > p.number && q.base.ref === p.base.ref)
        add({
          cls: "superseded",
          action: "close",
          recommendation: `close with reference to #${q.number}`,
          commands: [
            ...verify,
            close(
              p.number,
              `Superseded by #${q.number} (head ${short(sha)} is contained in #${q.number}).`,
            ),
          ],
        });
      else
        add({
          cls: "integrated",
          action: "close",
          recommendation: `close with reference to #${q.number}`,
          commands: [
            ...verify,
            close(
              p.number,
              `Contained in #${q.number} (head ${short(sha)} is one of its commits).`,
            ),
          ],
        });
    }

    const checks = p.checks ?? [];
    if (p.checks === null)
      evidence.push({ check: "checks", result: `unavailable: ${p.checksError ?? "not read"}` });
    const blocked = input.blockedChecks(sha);
    const failing = checks.filter(
      (c) =>
        c.status === "completed" && FAILED.has(c.conclusion ?? "") && !blocked.includes(c.name),
    );
    const pending = checks.filter((c) => c.status !== "completed");
    const checkCommands = [gh("checks", p.number)];
    if (failing.length) {
      evidence.push({
        check: "checks failing",
        result: failing.map((c) => `${c.name}: ${c.conclusion}`).join(", "),
      });
      add({
        cls: "checks-failing",
        action: "keep",
        recommendation: "keep: failing checks",
        commands: checkCommands,
      });
    }
    if (blocked.length) {
      evidence.push({ check: "checks GitHub never ran", result: blocked.join(", ") });
      add({
        cls: "checks-blocked",
        action: "keep",
        recommendation: "keep: blocked checks",
        commands: checkCommands,
      });
    }
    if (pending.length) {
      evidence.push({
        check: "checks pending",
        result: pending.map((c) => `${c.name}: ${c.status}`).join(", "),
      });
      add({
        cls: "checks-pending",
        action: "keep",
        recommendation: "keep: pending checks",
        commands: checkCommands,
      });
    }

    const idleDays = Math.floor((now - Date.parse(p.updated_at)) / 86_400_000);
    if (idleDays >= STALE_AFTER_DAYS) {
      evidence.push({ check: "last update", result: `${idleDays} days ago` });
      add({
        cls: "stale",
        action: "review",
        recommendation: `review: no update for ${idleDays} days`,
        commands: [gh("view", p.number, " --comments")],
      });
    }

    if (!ancestryRead)
      add({
        cls: "unverified",
        action: "review",
        recommendation: "review: ancestry unavailable",
        commands: [gh("view", p.number)],
      });

    const rank = (f: Finding) => HYGIENE_CLASSES.indexOf(f.cls);
    const chosen = findings.sort((a, b) => rank(a) - rank(b))[0] ?? {
      cls: "active" as const,
      action: "keep" as const,
      recommendation: "keep",
      commands: [],
    };
    return {
      number: p.number,
      title: p.title,
      url: p.html_url,
      headRef: p.head.ref,
      headSha: sha,
      baseRef: p.base.ref,
      updatedAt: p.updated_at,
      classification: chosen.cls,
      action: chosen.action,
      recommendation: chosen.recommendation,
      evidence,
      commands: chosen.commands,
    };
  };

  return {
    repo,
    defaultBranch,
    staleAfterDays: STALE_AFTER_DAYS,
    listTruncated: pulls.length >= OPEN_PULLS_PAGE,
    pulls: [...pulls].sort((a, b) => a.number - b.number).map(entry),
  };
}
