// Enforces each project's mandate boundaries before a launch. The matcher is deliberately plain:
// configured keywords found in the work order's title and body, nothing inferred. A restricted
// keyword refuses the item; a confirm keyword, or rules stored by `amc import-legacy` that no
// restricted keyword makes checkable, hold it until an operator resolves its decision.
import type { Config } from "../config/schema.ts";
import { MANDATE_RULE_LABEL } from "../queue/import-legacy.ts";
import type { WorkItem } from "../queue/queue.ts";
import { ORCHESTRATOR } from "../store/audit.ts";
import type { Db } from "../store/db.ts";
import { json } from "../store/db.ts";
import { type Evidence, latestByKeyPrefix } from "./decisions.ts";

/** Prefix of every reason this check adds; it holds operator starts as well as autonomous ones. */
const MANDATE_PREFIX = "mandate (";

export type MandateVerdict =
  | { status: "clear" }
  | {
      status: "refused" | "unconfirmed";
      /** Decision key prefix of this item's verdict. */
      keyPrefix: string;
      reason: string;
      evidence: Evidence[];
    };

/** Lower case, with runs of spaces, hyphens and underscores read as one space. */
function normalise(text: string): string {
  return ` ${text
    .toLowerCase()
    .replace(/[\s_-]+/g, " ")
    .trim()} `;
}

/** Keywords found as whole words or phrases, in configured order. */
export function matchKeywords(text: string, keywords: string[]): string[] {
  const haystack = normalise(text);
  return keywords.filter((k) => {
    const needle = normalise(k).trim();
    return needle !== "" && wholeWordAt(haystack, needle);
  });
}

function wholeWordAt(haystack: string, needle: string): boolean {
  const boundary = /[^\p{L}\p{N}]/u;
  for (let at = haystack.indexOf(needle); at !== -1; at = haystack.indexOf(needle, at + 1)) {
    const before = haystack[at - 1] ?? " ";
    const after = haystack[at + needle.length] ?? " ";
    if (boundary.test(before) && boundary.test(after)) return true;
  }
  return false;
}

/** The mandate rules `amc import-legacy` recorded for a project, verbatim and once each. */
export function storedMandateRules(db: Db, projectId: string): string[] {
  const rows = db
    .query<{ evidence: string }, [string, string]>(
      "SELECT evidence FROM decisions WHERE category = 'import' AND project_id = ? AND evidence LIKE ?",
    )
    .all(projectId, `%${MANDATE_RULE_LABEL}%`);
  const rules = new Set<string>();
  for (const r of rows)
    for (const e of json<Evidence[]>(r.evidence, []))
      if (e.label === MANDATE_RULE_LABEL && e.detail) rules.add(e.detail);
  return [...rules];
}

export function mandateVerdict(db: Db, config: Config, item: WorkItem): MandateVerdict {
  const project = config.projects.find((p) => p.codebaseId === item.projectId);
  const restricted = project?.mandate?.restrictedKeywords ?? [];
  const confirm = project?.mandate?.confirmKeywords ?? [];
  const rules = storedMandateRules(db, item.projectId);
  if (restricted.length === 0 && confirm.length === 0 && rules.length === 0)
    return { status: "clear" };
  const text = `${item.title}\n${item.body}`;
  const name = project?.name ?? item.projectId;
  const ruleEvidence: Evidence[] = rules.map((rule) => ({
    label: MANDATE_RULE_LABEL,
    detail: rule,
  }));
  const refusedBy = matchKeywords(text, restricted);
  if (refusedBy.length > 0)
    return {
      status: "refused",
      keyPrefix: `mandate-refused:${item.id}:`,
      reason: `${MANDATE_PREFIX}refused): the work order names ${quote(refusedBy)}, restricted in ${name}'s mandate (projects[].mandate.restrictedKeywords); Mission Control never launches it`,
      evidence: [{ label: "Restricted keywords found", detail: quote(refusedBy) }, ...ruleEvidence],
    };
  const keyPrefix = `mandate-confirm:${item.id}:`;
  const answered = latestByKeyPrefix(db, keyPrefix);
  if (answered?.status === "resolved" && answered.resolvedBy !== ORCHESTRATOR.name)
    return { status: "clear" };
  const ambiguousBy = matchKeywords(text, confirm);
  if (ambiguousBy.length > 0)
    return {
      status: "unconfirmed",
      keyPrefix,
      reason: `${MANDATE_PREFIX}needs confirmation): the work order names ${quote(ambiguousBy)}, which ${name}'s mandate asks an operator to confirm (projects[].mandate.confirmKeywords); resolve its mandate decision to confirm`,
      evidence: [{ label: "Keywords to confirm", detail: quote(ambiguousBy) }, ...ruleEvidence],
    };
  if (restricted.length === 0)
    return {
      status: "unconfirmed",
      keyPrefix,
      reason: `${MANDATE_PREFIX}needs confirmation): ${name} has imported mandate rules but no projects[].mandate.restrictedKeywords to check them by; resolve its mandate decision to confirm this work order is inside the mandate`,
      evidence: ruleEvidence,
    };
  return { status: "clear" };
}

function quote(words: string[]): string {
  return words.map((w) => `"${w}"`).join(", ");
}
