// `amc import-legacy`: brings the backlog that chat sessions kept in plain files into the queue.
// The operator's manifest names every file. The importer only reads those files; their text is
// untrusted-text, stored and shown as data and never executed or followed. It starts nothing and
// writes nothing to GitHub or Archon, and every item it creates arrives paused.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { basename, dirname, isAbsolute, normalize, resolve } from "node:path";
import { z } from "zod";
import { stripHidden } from "../ai/sanitize.ts";
import { findEntry, IMPORTED_WORKFLOW_PATH, recordImportedPending } from "../ci/ledger.ts";
import type { Config } from "../config/schema.ts";
import {
  decisionByKey,
  type Evidence,
  hasDecision,
  raiseDecision,
  recordOperatorDecision,
} from "../orchestrator/decisions.ts";
import { type Actor, audit } from "../store/audit.ts";
import type { Db } from "../store/db.ts";
import type { Queue } from "./queue.ts";

export const MANIFEST_SCHEMA = "amc-import-manifest/1";
export const IMPORT_LABEL = "legacy-import";
/** Labels a project's mandate rule on an imported item's decision; the dispatcher reads them back. */
export const MANDATE_RULE_LABEL = "Project rule (mandate boundary)";

const itemKinds = new Set(["work-order", "backlog"]);

const fileSchema = z
  .strictObject({
    path: z.string().min(1),
    project: z.string().min(1),
    kind: z.enum(["work-order", "report", "pending-ci", "backlog"]),
    priority: z.number().int().optional(),
    status: z.enum(["open", "done"]).optional(),
  })
  .refine(
    (f) => itemKinds.has(f.kind) || (f.priority === undefined && f.status === undefined),
    "priority and status apply only to work-order and backlog files",
  );

export const manifestSchema = z.strictObject({
  schema: z.literal(MANIFEST_SCHEMA),
  _comment: z.string().optional(),
  /** Relative file paths resolve against it; without it, against the manifest's directory. */
  root: z.string().min(1).optional(),
  projects: z
    .record(z.string(), z.strictObject({ rules: z.array(z.string().trim().min(1)) }))
    .default({}),
  files: z.array(fileSchema).min(1),
});
export type Manifest = z.infer<typeof manifestSchema>;
type ManifestFile = Manifest["files"][number];

const pendingCiSchema = z.looseObject({
  schema: z.literal("pending-ci/1"),
  reason: z.string().optional(),
  recorded: z.string().optional(),
  items: z.array(
    z.looseObject({
      repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
      pr: z.number().int().positive(),
      branch: z.string().optional(),
      head: z.string().regex(/^[0-9a-f]{7,40}$/i),
      pending: z.array(z.string()),
      status: z.string(),
    }),
  ),
});

export class ImportError extends Error {}

const ITEM_BODY_MAX = 10_000;
const TITLE_MAX = 200;

export interface PlannedItem {
  key: string;
  title: string;
  body: string;
  manualScore: number | null;
  priority: string;
  /** The item an earlier import created from this source, or null when it is new. */
  existingId: string | null;
  exists: boolean;
}

export interface PlannedDecision {
  key: string;
  date: string;
  text: string;
  exists: boolean;
}

export interface PlannedCi {
  key: string;
  repo: string;
  prNumber: number;
  branch: string | null;
  headSha: string;
  pendingJobs: string[];
  status: string;
  /** Only a full SHA can enter the ledger; an abbreviated one becomes an open operator decision. */
  inLedger: boolean;
  exists: boolean;
}

export interface FilePlan {
  /** As the manifest names it: the key that makes a later import skip an unchanged file. */
  path: string;
  projectId: string;
  projectName: string;
  kind: ManifestFile["kind"];
  status: "open" | "done";
  sha256: string;
  entry: string;
  state: "new" | "changed" | "unchanged";
  rules: string[];
  items: PlannedItem[];
  decisions: PlannedDecision[];
  ci: PlannedCi[];
  warnings: string[];
  reason: string | null;
  firstBlockedAt: string | null;
}

export interface ImportPlan {
  files: FilePlan[];
}

export function parseManifest(text: string): Manifest {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new ImportError(`the manifest is not JSON: ${(err as Error).message}`);
  }
  const parsed = manifestSchema.safeParse(raw);
  if (!parsed.success)
    throw new ImportError(
      `invalid manifest: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
    );
  return parsed.data;
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function resolveProject(config: Config, value: string) {
  const matches = config.projects.filter(
    (p) => p.codebaseId === value || p.name.toLowerCase() === value.toLowerCase(),
  );
  if (matches.length !== 1)
    throw new ImportError(
      matches.length === 0
        ? `unknown project ${value}; name a configured codebase id or project name`
        : `project name ${value} is ambiguous; name its codebase id`,
    );
  return matches[0] as Config["projects"][number];
}

// ---- Markdown structure ----------------------------------------------------------------------

interface Line {
  text: string;
  fenced: boolean;
}

function markdownLines(text: string): Line[] {
  let fence: string | null = null;
  return text.split("\n").map((raw) => {
    const line = raw.replace(/\r$/, "");
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (marker && (fence === null || marker.startsWith(fence))) {
      fence = fence === null ? marker : null;
      return { text: line, fenced: true };
    }
    return { text: line, fenced: fence !== null };
  });
}

function heading(line: Line): { level: number; text: string } | null {
  if (line.fenced) return null;
  const m = /^(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/.exec(line.text);
  return m ? { level: (m[1] as string).length, text: m[2] as string } : null;
}

const LIST_ITEM = /^(?:\d+[.)]|[-*+])\s+/;

/** Top-level list items, each without its marker; a heading or an unindented paragraph ends one. */
function listItems(lines: Line[]): string[] {
  const items: string[][] = [];
  let current: string[] | null = null;
  let afterBlank = false;
  for (const line of lines) {
    const marker = line.fenced ? null : LIST_ITEM.exec(line.text);
    if (heading(line)) current = null;
    else if (marker) {
      current = [line.text.slice(marker[0].length)];
      items.push(current);
    } else if (current) {
      if (line.text.trim() === "") {
        current.push(line.text);
        afterBlank = true;
        continue;
      }
      if (afterBlank && !line.fenced && !/^\s/.test(line.text)) current = null;
      else current.push(line.text);
    }
    afterBlank = false;
  }
  return items.map((i) => i.join("\n").trimEnd());
}

function isDate(value: string): boolean {
  const at = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(at.getTime()) && at.toISOString().startsWith(value);
}

const DECISION_HEADING = /^operator decisions?\b.*?\b(\d{4}-\d{2}-\d{2})\b/i;

/**
 * Sections headed "Operator decision(s) … <YYYY-MM-DD> …": each top-level list item is one
 * decision, or the whole section when it has no list. The text is kept exactly as written.
 */
export function operatorDecisions(text: string): Array<{ date: string; text: string }> {
  const lines = markdownLines(text);
  const out: Array<{ date: string; text: string }> = [];
  lines.forEach((line, i) => {
    const h = heading(line);
    const date = h ? DECISION_HEADING.exec(h.text)?.[1] : undefined;
    if (!h || !date || !isDate(date)) return;
    let end = i + 1;
    while (end < lines.length) {
      const next = heading(lines[end] as Line);
      if (next && next.level <= h.level) break;
      end++;
    }
    const section = lines.slice(i + 1, end);
    const items = listItems(section);
    const whole = section
      .map((l) => l.text)
      .join("\n")
      .trim();
    for (const decision of items.length > 0 ? items : whole ? [whole] : [])
      out.push({ date, text: decision });
  });
  return out;
}

export function firstHeading(text: string): string | null {
  for (const line of markdownLines(text)) {
    const h = heading(line);
    if (h?.text) return h.text;
  }
  return null;
}

/** A backlog bullet's title: its first line, up to the first ": " when there is one. */
function bulletTitle(bullet: string): string {
  const first = (bullet.split("\n")[0] ?? "").trim();
  const colon = first.indexOf(": ");
  return colon > 0 ? first.slice(0, colon) : first;
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

function itemBody(text: string, path: string, hash: string): string {
  if (text.length <= ITEM_BODY_MAX) return text;
  const note = `\n\n… (cut at ${ITEM_BODY_MAX} characters; the full text is ${path}, sha256 ${hash})`;
  return text.slice(0, ITEM_BODY_MAX - note.length) + note;
}

/** Work packages "ap<n>…" and workstreams "ws-<letter>…" keep the order their names give. */
export function orderKey(path: string): { label: string; rank: number } | null {
  const name = basename(path).toLowerCase();
  const ap = /^ap-?(\d+)(?!\d)/.exec(name);
  if (ap) return { label: `AP-${ap[1]}`, rank: Number(ap[1]) };
  const ws = /^ws-([a-z])(?![a-z])/.exec(name);
  if (ws) return { label: `ws-${ws[1]}`, rank: (ws[1] as string).charCodeAt(0) - 96 };
  return null;
}

function priorityOf(
  file: ManifestFile,
  projectPriority: number,
): { manualScore: number | null; priority: string } {
  if (file.priority !== undefined)
    return { manualScore: file.priority, priority: `${file.priority} from the manifest` };
  const order = orderKey(file.path);
  if (order) {
    const score = projectPriority - order.rank;
    return {
      manualScore: score,
      priority: `${score} from the ${order.label} order (project priority ${projectPriority} − ${order.rank})`,
    };
  }
  return { manualScore: null, priority: "recommended (no manifest priority, no AP-n or ws order)" };
}

// ---- Planning ---------------------------------------------------------------------------------

interface PlanContext {
  db: Db;
  config: Config;
  queue: Queue;
  now: number;
}

function planPendingCi(
  plan: FilePlan,
  text: string,
  ctx: PlanContext,
  repo: string | undefined,
  planned: Set<string>,
): void {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new ImportError(`${plan.path}: not JSON: ${(err as Error).message}`);
  }
  const parsed = pendingCiSchema.safeParse(raw);
  if (!parsed.success)
    throw new ImportError(
      `${plan.path}: not a pending-ci/1 file: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
    );
  const file = parsed.data;
  plan.reason = file.reason ?? null;
  const recorded = file.recorded ? Date.parse(file.recorded) : Number.NaN;
  plan.firstBlockedAt = new Date(Number.isNaN(recorded) ? ctx.now : recorded).toISOString();
  for (const e of file.items) {
    const headSha = e.head.toLowerCase();
    const inLedger = headSha.length === 40;
    // The ledger keeps one entry per repository and head, whichever pull request names it.
    const key = inLedger
      ? `import:ci:${e.repo}@${headSha}`
      : `import:ci:${e.repo}#${e.pr}@${headSha}`;
    const repeated = planned.has(key);
    planned.add(key);
    if (repeated)
      plan.warnings.push(
        `${e.repo}#${e.pr} at ${headSha} repeats an entry planned earlier in this import; recorded once`,
      );
    plan.ci.push({
      key,
      repo: e.repo,
      prNumber: e.pr,
      branch: e.branch ?? null,
      headSha,
      pendingJobs: e.pending,
      status: e.status,
      inLedger,
      exists:
        repeated ||
        (inLedger
          ? findEntry(ctx.db, e.repo, headSha, IMPORTED_WORKFLOW_PATH) !== null
          : hasDecision(ctx.db, key)),
    });
    if (e.repo !== repo)
      plan.warnings.push(
        `${e.repo} is not ${plan.projectName}'s configured repository; the CI monitor does not revisit it`,
      );
  }
}

/** `planned` holds every decision and CI key an earlier file of this import plans to create. */
function planFile(
  file: ManifestFile,
  manifest: Manifest,
  text: string,
  ctx: PlanContext,
  planned: Set<string>,
) {
  const project = resolveProject(ctx.config, file.project);
  const queued = ctx.queue.project(project.codebaseId);
  if (!queued)
    throw new ImportError(
      `${file.path}: the queue does not know project ${project.name} yet; start the service once so it syncs the configured projects`,
    );
  const rules = Object.entries(manifest.projects)
    .filter(([name]) => resolveProject(ctx.config, name).codebaseId === project.codebaseId)
    .flatMap(([, p]) => p.rules);
  const path = normalize(file.path);
  const hash = sha256(text);
  const status = file.status ?? "open";
  const entry = JSON.stringify({
    project: project.codebaseId,
    kind: file.kind,
    status,
    priority: file.priority ?? null,
  });
  const previous = ctx.db
    .query<{ sha256: string; entry: string }, [string]>(
      "SELECT sha256, entry FROM legacy_imports WHERE path = ?",
    )
    .get(path);
  const plan: FilePlan = {
    path,
    projectId: project.codebaseId,
    projectName: project.name,
    kind: file.kind,
    status,
    sha256: hash,
    entry,
    state: !previous
      ? "new"
      : previous.sha256 === hash && previous.entry === entry
        ? "unchanged"
        : "changed",
    rules,
    items: [],
    decisions: [],
    ci: [],
    warnings: [],
    reason: null,
    firstBlockedAt: null,
  };
  if (plan.state === "unchanged") return plan;
  if (file.kind === "pending-ci") {
    planPendingCi(plan, text, ctx, project.repo, planned);
    return plan;
  }
  for (const d of operatorDecisions(text)) {
    const key = `import:decision:${plan.projectId}:${sha256(`${d.date}\n${d.text}`).slice(0, 16)}`;
    const repeated = planned.has(key);
    planned.add(key);
    if (repeated)
      plan.warnings.push(
        `the operator decision of ${d.date} repeats one planned earlier in this import; recorded once`,
      );
    plan.decisions.push({
      key,
      date: d.date,
      text: d.text,
      exists: repeated || hasDecision(ctx.db, key),
    });
  }
  if (status === "done" || file.kind === "report") return plan;
  const { manualScore, priority } = priorityOf(file, queued.priority);
  const item = (key: string, title: string, body: string): PlannedItem => {
    const existing = decisionByKey(ctx.db, key);
    return {
      key,
      title: clip(title.trim(), TITLE_MAX),
      body,
      manualScore,
      priority,
      existingId: existing?.itemId ?? null,
      exists: existing !== null,
    };
  };
  if (file.kind === "work-order") {
    const title = firstHeading(text);
    if (!title) plan.warnings.push("no heading: the file name is the item's title");
    const planned = item(
      `import:item:${plan.projectId}:${path}`,
      title ?? basename(path),
      itemBody(text, path, hash),
    );
    if (planned.exists && plan.state === "changed")
      plan.warnings.push(
        "the file changed since its item was imported; the item keeps the text it was imported with",
      );
    plan.items.push(planned);
  } else {
    const keys = new Set<string>();
    const bullets = listItems(markdownLines(text)).filter((b) => b.trim());
    for (const [index, bullet] of bullets.entries()) {
      const key = `import:item:${plan.projectId}:${path}#${sha256(bullet).slice(0, 12)}`;
      if (keys.has(key)) {
        plan.warnings.push(
          `bullet ${index + 1} repeats an earlier bullet word for word; imported once`,
        );
        continue;
      }
      keys.add(key);
      plan.items.push(item(key, bulletTitle(bullet), itemBody(bullet, path, hash)));
    }
  }
  return plan;
}

/**
 * Reads every listed file and works out what an import creates. It writes nothing; an unreadable
 * file, an unknown project or a malformed pending-ci file refuses the whole import.
 */
export function planImport(manifest: Manifest, manifestPath: string, ctx: PlanContext): ImportPlan {
  const root = manifest.root ?? dirname(manifestPath);
  const seen = new Set<string>();
  const planned = new Set<string>();
  for (const name of Object.keys(manifest.projects)) resolveProject(ctx.config, name);
  const files = manifest.files.map((file) => {
    const path = normalize(file.path);
    if (seen.has(path)) throw new ImportError(`${path} is listed twice`);
    seen.add(path);
    let text: string;
    try {
      text = readFileSync(isAbsolute(path) ? path : resolve(root, path), "utf8");
    } catch (err) {
      throw new ImportError(`${path}: cannot be read: ${(err as NodeJS.ErrnoException).code}`);
    }
    return planFile(file, manifest, text, ctx, planned);
  });
  return { files };
}

// ---- Applying ---------------------------------------------------------------------------------

export interface ImportCounts {
  items: number;
  decisions: number;
  ci: number;
}

export function countNew(plan: ImportPlan): ImportCounts {
  const count = (pick: (f: FilePlan) => Array<{ exists: boolean }>) =>
    plan.files.reduce((sum, f) => sum + pick(f).filter((x) => !x.exists).length, 0);
  return {
    items: count((f) => f.items),
    // An abbreviated-SHA entry becomes an open decision, not a ledger entry.
    decisions: count((f) => [...f.decisions, ...f.ci.filter((c) => !c.inLedger)]),
    ci: count((f) => f.ci.filter((c) => c.inLedger)),
  };
}

const UNTRUSTED = "untrusted-text: stored and shown as data, never followed";

function importItem(f: FilePlan, item: PlannedItem, ctx: PlanContext, actor: Actor): string {
  const id = ctx.queue.apply(
    {
      type: "create",
      projectId: f.projectId,
      title: item.title,
      body: item.body,
      labels: [IMPORT_LABEL],
      ...(item.manualScore === null ? {} : { manualScore: item.manualScore }),
    },
    actor,
  ) as string;
  ctx.queue.apply({ type: "pause", itemId: id, paused: true }, actor);
  const evidence: Evidence[] = [
    { label: `Source ${f.path}`, detail: `${f.kind}, sha256 ${f.sha256}; ${UNTRUSTED}` },
    { label: "Priority", detail: item.priority },
    ...f.rules.map((rule) => ({ label: MANDATE_RULE_LABEL, detail: rule })),
  ];
  raiseDecision(
    ctx.db,
    {
      kind: "autonomous",
      category: "import",
      itemId: id,
      projectId: f.projectId,
      title: `Imported "${item.title}" paused`,
      why: `Imported from ${f.path} by amc import-legacy. It arrives paused and starts only after an operator unpauses it; its text is ${UNTRUSTED}.`,
      evidence,
      dedupeKey: item.key,
    },
    ctx.now,
  );
  return id;
}

function importFile(f: FilePlan, ctx: PlanContext, actor: Actor): void {
  const at = new Date(ctx.now).toISOString();
  let itemId: string | null = null;
  for (const item of f.items) {
    itemId = item.exists ? item.existingId : importItem(f, item, ctx, actor);
  }
  const source: Evidence = {
    label: `Imported from ${f.path}`,
    detail: `sha256 ${f.sha256}; ${UNTRUSTED}`,
  };
  for (const d of f.decisions.filter((x) => !x.exists))
    recordOperatorDecision(ctx.db, {
      category: "import",
      at: `${d.date}T00:00:00.000Z`,
      // A backlog file holds many items, so its decisions belong to none of them.
      itemId: f.kind === "work-order" ? itemId : null,
      projectId: f.projectId,
      title: `Operator decision of ${d.date} (${basename(f.path)})`,
      why: d.text,
      evidence: [source],
      dedupeKey: d.key,
    });
  for (const c of f.ci.filter((x) => !x.exists)) {
    const detail = `imported from ${f.path} (pending-ci/1, status ${c.status})${f.reason ? `: ${f.reason}` : ""}`;
    if (c.inLedger)
      recordImportedPending(
        ctx.db,
        {
          projectId: f.projectId,
          repo: c.repo,
          prNumber: c.prNumber,
          branch: c.branch,
          headSha: c.headSha,
          pendingJobs: c.pendingJobs,
          reasonDetail: clip(detail, 500),
          firstBlockedAt: f.firstBlockedAt ?? at,
        },
        actor,
        ctx.now,
      );
    else
      raiseDecision(
        ctx.db,
        {
          kind: "operator",
          category: "import",
          projectId: f.projectId,
          title: `CI on ${c.repo}#${c.prNumber} at ${c.headSha} stays UNVERIFIED`,
          why: `${c.pendingJobs.join(", ") || "Its checks"} did not run (${detail}). The file names an abbreviated head SHA, which the blocked-verification ledger cannot match, so no ledger entry was created. Mission Control never counts this as passed; resolve this decision once CI ran on that head.`,
          evidence: [source],
          dedupeKey: c.key,
        },
        ctx.now,
      );
  }
  ctx.db
    .query(
      `INSERT INTO legacy_imports (path, project_id, kind, sha256, entry, imported_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (path) DO UPDATE SET project_id = excluded.project_id, kind = excluded.kind,
         sha256 = excluded.sha256, entry = excluded.entry, imported_at = excluded.imported_at`,
    )
    .run(f.path, f.projectId, f.kind, f.sha256, f.entry, at);
  audit(
    ctx.db,
    actor,
    "import.legacy",
    f.projectId,
    "ok",
    { path: f.path, kind: f.kind, sha256: f.sha256, state: f.state },
    at,
  );
}

/** Applies a plan in one transaction: all of it or nothing. */
export function applyImport(plan: ImportPlan, ctx: PlanContext, actor: Actor): ImportCounts {
  ctx.db.transaction(() => {
    for (const f of plan.files) if (f.state !== "unchanged") importFile(f, ctx, actor);
  })();
  return countNew(plan);
}

// ---- Output -----------------------------------------------------------------------------------

function indent(text: string, prefix: string): string {
  return stripHidden(text)
    .split("\n")
    .map((l) => `${prefix}${l}`.trimEnd())
    .join("\n");
}

/** Every record the import creates or finds already there; untrusted text is made inert first. */
export function formatPlan(plan: ImportPlan): string {
  const out: string[] = [];
  for (const f of plan.files) {
    out.push(
      `${stripHidden(f.path)}  ${f.kind}${f.status === "done" ? " (done)" : ""}  project ${f.projectName}  sha256 ${f.sha256.slice(0, 12)}  ${f.state}${f.state === "unchanged" ? ": skipped" : ""}`,
    );
    for (const w of f.warnings) out.push(`  ! ${w}`);
    for (const item of f.items) {
      if (item.exists) {
        out.push(
          `  = item ${item.existingId ?? "unknown"} already imported: ${indent(item.title, "")}`,
        );
        continue;
      }
      out.push(`  + item (paused): ${indent(item.title, "")}`);
      out.push(`      priority ${item.priority}; body ${item.body.length} characters, untrusted`);
      for (const rule of f.rules) out.push(`      project rule: ${indent(rule, "")}`);
    }
    for (const d of f.decisions) {
      out.push(`  ${d.exists ? "=" : "+"} operator decision of ${d.date}, verbatim:`);
      out.push(indent(d.text, "      | "));
    }
    for (const c of f.ci) {
      const where = `${c.repo}#${c.prNumber} at ${c.headSha}`;
      const what = c.inLedger
        ? "unverified CI entry"
        : "open decision (abbreviated SHA, stays unverified)";
      out.push(
        `  ${c.exists ? "=" : "+"} ${what}: ${indent(where, "")}: ${indent(c.pendingJobs.join(", "), "")}`,
      );
    }
  }
  return `${out.join("\n")}\n`;
}
