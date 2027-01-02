// The operator-confirmed recovery runbook. Every step runs only on an explicit operator
// request; Mission Control never restarts or reconfigures a host, it only shows the commands.
import { Database } from "bun:sqlite";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { type ResumeCheck, type ResumeFacts, resumeCheck } from "../orchestrator/recovery.ts";
import type { HealthAssessment } from "./monitor.ts";

export interface BackupResult {
  file: string;
  bytes: number;
  integrity: string;
}

/** Online copy of Archon's SQLite database through a read-only connection, then an integrity check of the copy. */
export function backupArchonDatabase(
  sqlitePath: string,
  dataDir: string,
  now = new Date(),
): BackupResult {
  if (!existsSync(sqlitePath)) throw new Error(`Archon database not found at ${sqlitePath}`);
  const dir = join(dataDir, "backups");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `archon-${now.toISOString().replace(/[:.]/g, "-")}.db`);
  const source = new Database(sqlitePath, { readonly: true });
  try {
    source.query("VACUUM INTO ?").run(file);
  } finally {
    source.close();
  }
  const copy = new Database(file, { readonly: true });
  try {
    const rows = copy.query<{ integrity_check: string }, []>("PRAGMA integrity_check").all();
    return {
      file,
      bytes: statSync(file).size,
      integrity: rows.map((r) => r.integrity_check).join("; "),
    };
  } finally {
    copy.close();
  }
}

export interface RecoveryRun {
  id: string;
  status: string;
  working_path: string | null;
  owner_observation?: string | null;
}

export interface InventoryEntry {
  runId: string;
  status: string;
  ownerObservation: string | null;
  workingPath: string | null;
  /** Where Mission Control can read the checkout; null when no read-only mount is configured. */
  readablePath: string | null;
  /** Where Mission Control can read the run's artifacts directory, beside Archon's `worktrees/`. */
  readableArtifacts: string | null;
  /** What the operator runs on the Archon host when Mission Control cannot read the checkout. */
  commands: string[];
}

export interface WorktreeMount {
  worktreesMount?: string;
  worktreesPrefix?: string;
}

const SAFE_ID = /^[\w-]+$/;

export function mountedPath(workingPath: string, mount: WorktreeMount): string | null {
  if (!mount.worktreesMount || !mount.worktreesPrefix) return null;
  const rel = relative(mount.worktreesPrefix, workingPath);
  if (rel.startsWith("..") || resolve(mount.worktreesPrefix, rel) !== resolve(workingPath))
    return null;
  return join(mount.worktreesMount, rel);
}

/**
 * Archon keeps `<project>/artifacts/runs/<run>/` beside `<project>/worktrees/`; the first
 * `worktrees` segment below the mounted prefix marks the project.
 */
function readableArtifacts(
  workingPath: string,
  runId: string,
  mount: WorktreeMount,
): string | null {
  const readable = mountedPath(workingPath, mount);
  if (!readable || !mount.worktreesMount) return null;
  const segments = relative(mount.worktreesMount, readable).split("/");
  const at = segments.indexOf("worktrees");
  return at < 0
    ? null
    : join(mount.worktreesMount, ...segments.slice(0, at), "artifacts", "runs", runId);
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function inventoryEntry(r: RecoveryRun, mount: WorktreeMount): InventoryEntry {
  const wp = r.working_path;
  const q = wp ? shellQuote(wp) : "";
  return {
    runId: r.id,
    status: r.status,
    ownerObservation: r.owner_observation ?? null,
    workingPath: wp,
    readablePath: wp ? mountedPath(wp, mount) : null,
    readableArtifacts: wp ? readableArtifacts(wp, r.id, mount) : null,
    commands: wp
      ? [
          `git --no-optional-locks -C ${q} status --porcelain`,
          `git --no-optional-locks -C ${q} diff --binary HEAD > recovery-${r.id}.patch`,
          `git --no-optional-locks -C ${q} bundle create recovery-${r.id}.bundle HEAD --not --remotes`,
          `git --no-optional-locks -C ${q} log --oneline -5`,
        ]
      : [],
  };
}

export function checkoutInventory(runs: RecoveryRun[], mount: WorktreeMount): InventoryEntry[] {
  return runs
    .filter((r) => r.status === "running" || r.status === "paused" || r.status === "pending")
    .map((r) => inventoryEntry(r, mount));
}

/**
 * Each git read of a backup stops after this long. An intervention waits on the backup, and a
 * hung mount or a blocked checkout must fail it visibly instead of stalling it.
 */
export const BACKUP_GIT_TIMEOUT_MS = 30_000;

/** Untracked files and artifacts beyond this total are listed in the manifest but not copied. */
export const UNTRACKED_COPY_CAP_BYTES = 50 * 1024 * 1024;

export interface BackupFile {
  path: string;
  bytes: number;
  sha256: string;
}

export interface BackupManifest {
  runId: string;
  createdAt: string;
  workingPath: string | null;
  readablePath: string | null;
  /** `absent` only where the caller allowed it: the intervention does not touch a worktree. */
  worktree: "backed up" | "absent";
  head: string | null;
  branch: string | null;
  /** The repository's git directory, so the branch can be read after the worktree is gone. */
  gitDir: string | null;
  /** Commits not on any remote; restore with `git fetch unpushed.bundle <ref>`. */
  bundle: { ref: string; commits: number } | { ref: null; reason: string };
  artifacts: { path: string; copied: number } | { path: null; reason: string };
  /** Every file written except the manifest itself. */
  files: BackupFile[];
  skipped: Array<{ path: string; reason: string }>;
}

export interface RunBackup {
  dir: string;
  manifest: BackupManifest;
  manifestSha256: string;
}

export interface BackupExtras {
  /** Written as `run.json`: the run as Archon reported it, with its node states and owner facts. */
  record?: unknown;
  /** A missing worktree is recorded instead of failing the backup. */
  worktreeOptional?: boolean;
  /** Where the branch is read when the worktree is gone, from an earlier backup's manifest. */
  repository?: { gitDir: string; branch: string } | null;
}

const sha256 = (data: Uint8Array) => new Bun.CryptoHasher("sha256").update(data).digest("hex");

type Git = {
  run: (args: string[]) => ReturnType<typeof Bun.spawnSync>;
  must: (args: string[]) => Buffer;
  optional: (args: string[]) => string | null;
};

function gitReader(base: string[], gitTimeoutMs: number): Git {
  const run = (args: string[]) => {
    const r = Bun.spawnSync(
      ["git", "--no-optional-locks", "-c", "safe.directory=*", ...base, ...args],
      {
        timeout: gitTimeoutMs,
      },
    );
    if (r.exitedDueToTimeout)
      throw new Error(`git ${args[0]} timed out after ${gitTimeoutMs / 1000} s`);
    return r;
  };
  return {
    run,
    must(args) {
      const r = run(args);
      if (r.exitCode !== 0) throw new Error(`git ${args[0]} failed: ${r.stderr.toString().trim()}`);
      return r.stdout;
    },
    optional(args) {
      const r = run(args);
      return r.exitCode === 0 ? r.stdout.toString().trim() || null : null;
    },
  };
}

/**
 * Writes everything an intervention could lose into a new `recovery/<run>/<UTC stamp>/` directory:
 * the uncommitted diff, copies of untracked files, a bundle of the commits on no remote, the run's
 * artifacts, the run record, and a manifest with the SHA-256 of each file. Git only reads: optional
 * locks are off, so not even the index is refreshed, and the checkout is left exactly as found.
 * `safe.directory=*` lets git read a checkout another user owns. A failure writes nothing.
 */
export function backupRun(
  entry: InventoryEntry,
  dataDir: string,
  extras: BackupExtras = {},
  now = new Date(),
  gitTimeoutMs = BACKUP_GIT_TIMEOUT_MS,
): RunBackup {
  if (!SAFE_ID.test(entry.runId)) throw new Error(`unexpected run id ${entry.runId}`);
  const root = entry.readablePath;
  if (!root) throw new Error(`checkout of run ${entry.runId} is not readable from Mission Control`);
  const present = existsSync(root);
  if (!present && !extras.worktreeOptional)
    throw new Error(`worktree of run ${entry.runId} not found at ${root}`);

  let patch: Buffer | null = null;
  let untracked: string[] = [];
  let head: string | null = null;
  let branch: string | null = null;
  let gitDir: string | null = null;
  let bundleSource: { git: Git; ref: string } | null = null;
  if (present) {
    const git = gitReader(["-C", root], gitTimeoutMs);
    patch = git.must(["diff", "--binary", "HEAD"]);
    untracked = git
      .must(["ls-files", "--others", "--exclude-standard", "-z"])
      .toString()
      .split("\0")
      .filter(Boolean);
    head = git.optional(["rev-parse", "--verify", "-q", "HEAD"]);
    branch = git.optional(["symbolic-ref", "--short", "-q", "HEAD"]);
    gitDir = git.optional(["rev-parse", "--path-format=absolute", "--git-common-dir"]);
    if (head) bundleSource = { git, ref: "HEAD" };
  } else if (extras.repository) {
    const git = gitReader([`--git-dir=${extras.repository.gitDir}`], gitTimeoutMs);
    branch = extras.repository.branch;
    gitDir = extras.repository.gitDir;
    head = git
      .must(["rev-parse", "--verify", "-q", `refs/heads/${branch}`])
      .toString()
      .trim();
    bundleSource = { git, ref: `refs/heads/${branch}` };
  }
  const unpushed = bundleSource
    ? Number(
        bundleSource.git
          .must(["rev-list", "--count", bundleSource.ref, "--not", "--remotes"])
          .toString()
          .trim(),
      )
    : 0;

  const runDir = join(dataDir, "recovery", entry.runId);
  mkdirSync(runDir, { recursive: true, mode: 0o700 });
  const stamp = now.toISOString().replace(/[:.]/g, "-");
  let dir = join(runDir, stamp);
  for (let n = 2; existsSync(dir); n++) dir = join(runDir, `${stamp}-${n}`);
  mkdirSync(dir, { mode: 0o700 });
  const files: BackupFile[] = [];
  const skipped: BackupManifest["skipped"] = [];
  const write = (path: string, data: Uint8Array) => {
    const target = join(dir, path);
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    writeFileSync(target, data, { mode: 0o600 });
    files.push({ path, bytes: data.length, sha256: sha256(data) });
  };
  let copiedBytes = 0;
  const copy = (source: string, path: string) => {
    const stat = lstatSync(source, { throwIfNoEntry: false });
    if (!stat) skipped.push({ path, reason: "gone before it could be copied" });
    else if (stat.isSymbolicLink()) skipped.push({ path, reason: "symlink" });
    else if (!stat.isFile()) skipped.push({ path, reason: "not a regular file" });
    else if (copiedBytes + stat.size > UNTRACKED_COPY_CAP_BYTES)
      skipped.push({ path, reason: "not copied: cap" });
    else {
      const data = readFileSync(source);
      copiedBytes += data.length;
      write(path, data);
    }
  };
  try {
    if (patch) write("uncommitted.patch", patch);
    for (const path of untracked) copy(join(root, path), join("untracked", path));
    let bundle: BackupManifest["bundle"] = {
      ref: null,
      reason: bundleSource ? "no commits outside the remotes" : "no worktree or known branch",
    };
    if (bundleSource && unpushed > 0) {
      const file = join(dir, "unpushed.bundle");
      bundleSource.git.must(["bundle", "create", file, bundleSource.ref, "--not", "--remotes"]);
      const data = readFileSync(file);
      files.push({ path: "unpushed.bundle", bytes: data.length, sha256: sha256(data) });
      chmodSync(file, 0o600);
      bundle = { ref: bundleSource.ref, commits: unpushed };
    }
    let artifacts: BackupManifest["artifacts"] = {
      path: null,
      reason: "no artifacts directory beside the worktree is readable",
    };
    const artifactsRoot = entry.readableArtifacts;
    if (artifactsRoot && statSync(artifactsRoot, { throwIfNoEntry: false })?.isDirectory()) {
      const before = files.length;
      const walk = (rel: string) => {
        for (const name of readdirSync(join(artifactsRoot, rel))) {
          const path = join(rel, name);
          if (lstatSync(join(artifactsRoot, path)).isDirectory()) walk(path);
          else copy(join(artifactsRoot, path), join("artifacts", path));
        }
      };
      walk("");
      artifacts = { path: artifactsRoot, copied: files.length - before };
    }
    if (extras.record !== undefined)
      write("run.json", Buffer.from(`${JSON.stringify(extras.record, null, 2)}\n`));
    const manifest: BackupManifest = {
      runId: entry.runId,
      createdAt: now.toISOString(),
      workingPath: entry.workingPath,
      readablePath: root,
      worktree: present ? "backed up" : "absent",
      head,
      branch,
      gitDir,
      bundle,
      artifacts,
      files,
      skipped,
    };
    const text = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
    writeFileSync(join(dir, "manifest.json"), text, { mode: 0o600 });
    return { dir, manifest, manifestSha256: sha256(text) };
  } catch (err) {
    rmSync(dir, { recursive: true, force: true });
    throw err;
  }
}

/**
 * Whether a run's worktree and branch still exist, read through the mount. With the worktree gone,
 * the branch is looked up in the repository an earlier backup recorded; without one it is unknown.
 */
export function checkoutFacts(
  entry: InventoryEntry,
  earlier: BackupManifest | null,
  gitTimeoutMs = BACKUP_GIT_TIMEOUT_MS,
): Pick<ResumeFacts, "worktree" | "branch"> {
  const inRepository = (): ResumeFacts["branch"] => {
    if (!earlier?.gitDir || !earlier.branch) return null;
    const git = gitReader([`--git-dir=${earlier.gitDir}`], gitTimeoutMs);
    const found = git.run(["rev-parse", "--verify", "-q", `refs/heads/${earlier.branch}`]);
    return { name: earlier.branch, present: found.exitCode === 0 };
  };
  const root = entry.readablePath;
  if (!root) return { worktree: "unreadable", branch: inRepository() };
  if (!existsSync(root)) return { worktree: "absent", branch: inRepository() };
  const git = gitReader(["-C", root], gitTimeoutMs);
  if (git.run(["rev-parse", "--verify", "-q", "HEAD"]).exitCode !== 0)
    return { worktree: "unreadable", branch: inRepository() };
  const name = git.optional(["symbolic-ref", "--short", "-q", "HEAD"]);
  return { worktree: "present", branch: name ? { name, present: true } : null };
}

/**
 * The resume check of a run from its checkout, read through the mount, and Archon's node states.
 * A checkout or backup that cannot be read (a hung mount, a denied directory) makes it `manual`.
 */
export function recoveryCheck(
  run: RecoveryRun & { status: ResumeFacts["status"] },
  nodes: ResumeFacts["nodes"],
  mount: WorktreeMount,
  dataDir: string,
): ResumeCheck {
  try {
    const entry = inventoryEntry(run, mount);
    return resumeCheck({
      status: run.status,
      nodes,
      ...checkoutFacts(entry, latestBackup(dataDir, run.id)?.manifest ?? null),
    });
  } catch (err) {
    return {
      verdict: "manual",
      reasons: [
        `status ${run.status}`,
        `the checkout could not be read: ${(err as Error).message}`,
        "inspect it on the Archon host",
      ],
    };
  }
}

/** The newest backup of a run, for the branch and repository it recorded. */
export function latestBackup(dataDir: string, runId: string): RunBackup | null {
  if (!SAFE_ID.test(runId)) return null;
  const runDir = join(dataDir, "recovery", runId);
  if (!existsSync(runDir)) return null;
  for (const stamp of readdirSync(runDir).sort().reverse()) {
    const dir = join(runDir, stamp);
    try {
      const data = readFileSync(join(dir, "manifest.json"));
      return { dir, manifest: JSON.parse(data.toString("utf8")), manifestSha256: sha256(data) };
    } catch {}
  }
  return null;
}

export function restartInstructions(): { title: string; commands: string[]; notes: string[] } {
  return {
    title: "Controlled restart (run these yourself on the Archon host)",
    commands: [
      "# Docker Compose: make sure the Archon service has `init: true`, then",
      "docker compose up -d --force-recreate <archon-service>",
      "# systemd:",
      "sudo systemctl restart <archon-unit>",
    ],
    notes: [
      "Mission Control never runs these commands.",
      "Finish the backup and the checkout inventory first.",
      "Recreating a container drops everything kept under /tmp inside it.",
    ],
  };
}

export interface VerificationCheck {
  name: string;
  ok: boolean | null;
  detail: string;
}

export function verifyAfterRestart(
  archon: { reachable: boolean; version: string | null; error?: string },
  health: HealthAssessment | null,
  runs: RecoveryRun[],
): VerificationCheck[] {
  const stillRunningUnreachable = runs.filter(
    (r) => r.status === "running" && r.owner_observation === "unreachable",
  );
  return [
    {
      name: "Archon answers /api/health",
      ok: archon.reachable,
      detail: archon.reachable
        ? `version ${archon.version ?? "not reported"}`
        : (archon.error ?? "unreachable"),
    },
    {
      name: "PID 1 is an init that reaps",
      ok: health ? health.sample.pid1.knownInit : null,
      detail: health ? `PID 1 is ${health.sample.pid1.comm ?? "unreadable"}` : "no health sample",
    },
    {
      name: "Zombie count within limit",
      ok: health ? !health.alerts.some((a) => a.rule === "zombies") : null,
      detail: health ? `${health.sample.processes.zombies} zombies` : "no health sample",
    },
    {
      name: "PID headroom sufficient",
      ok: health
        ? !health.alerts.some((a) => a.rule === "pid-headroom" || a.rule === "tasks-unreadable")
        : null,
      detail:
        health && health.headroom !== null
          ? `headroom ${health.headroom} (required ${health.requiredHeadroom})`
          : "unmeasured",
    },
    {
      name: "No running run without a live owner",
      ok: stillRunningUnreachable.length === 0,
      detail:
        stillRunningUnreachable.length === 0
          ? "all running runs have a reachable or unknown owner"
          : `${stillRunningUnreachable.map((r) => r.id).join(", ")}: abandon, then adopt (separate confirmed actions)`,
    },
  ];
}
