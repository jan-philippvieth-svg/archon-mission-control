// The operator-confirmed recovery runbook. Every step runs only on an explicit operator
// request; Mission Control never restarts or reconfigures a host, it only shows the commands.
import { Database } from "bun:sqlite";
import { existsSync, lstatSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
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

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function checkoutInventory(runs: RecoveryRun[], mount: WorktreeMount): InventoryEntry[] {
  return runs
    .filter((r) => r.status === "running" || r.status === "paused" || r.status === "pending")
    .map((r) => {
      const wp = r.working_path;
      const q = wp ? shellQuote(wp) : "";
      return {
        runId: r.id,
        status: r.status,
        ownerObservation: r.owner_observation ?? null,
        workingPath: wp,
        readablePath: wp ? mountedPath(wp, mount) : null,
        commands: wp
          ? [
              `git --no-optional-locks -C ${q} status --porcelain`,
              `git --no-optional-locks -C ${q} diff --binary HEAD > recovery-${r.id}.patch`,
              `git --no-optional-locks -C ${q} log --oneline -5`,
            ]
          : [],
      };
    });
}

/**
 * Each git read of a backup stops after this long. A cancel or abandon waits on the backup, and a
 * hung mount or a blocked checkout must fail it visibly instead of stalling the stop.
 */
export const BACKUP_GIT_TIMEOUT_MS = 30_000;

/** Untracked files beyond this total are listed in the manifest but not copied. */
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
  readablePath: string;
  head: string | null;
  branch: string | null;
  patch: BackupFile;
  copied: BackupFile[];
  skipped: Array<{ path: string; reason: string }>;
}

export interface PatchBackup {
  dir: string;
  manifest: BackupManifest;
}

const sha256 = (data: Uint8Array) => new Bun.CryptoHasher("sha256").update(data).digest("hex");

/**
 * Writes the uncommitted diff, copies of the untracked files and a manifest into a new
 * `recovery/<run>/<UTC stamp>/` directory. Git only reads: optional locks are off, so not even the
 * index is refreshed, and the checkout is left exactly as found. `safe.directory=*` lets git read a
 * checkout another user owns.
 */
export function backupUncommittedWork(
  entry: InventoryEntry,
  dataDir: string,
  now = new Date(),
  gitTimeoutMs = BACKUP_GIT_TIMEOUT_MS,
): PatchBackup {
  if (!SAFE_ID.test(entry.runId)) throw new Error(`unexpected run id ${entry.runId}`);
  const root = entry.readablePath;
  if (!root) throw new Error(`checkout of run ${entry.runId} is not readable from Mission Control`);
  const run = (args: string[]) => {
    const r = Bun.spawnSync(
      ["git", "--no-optional-locks", "-c", "safe.directory=*", "-C", root, ...args],
      { timeout: gitTimeoutMs },
    );
    if (r.exitedDueToTimeout)
      throw new Error(`git ${args[0]} timed out after ${gitTimeoutMs / 1000} s`);
    return r;
  };
  const git = (args: string[]) => {
    const r = run(args);
    if (r.exitCode !== 0) throw new Error(`git ${args[0]} failed: ${r.stderr.toString().trim()}`);
    return r.stdout;
  };
  const optional = (args: string[]) => {
    const r = run(args);
    return r.exitCode === 0 ? r.stdout.toString().trim() || null : null;
  };
  const patch = git(["diff", "--binary", "HEAD"]);
  const untracked = git(["ls-files", "--others", "--exclude-standard", "-z"])
    .toString()
    .split("\0")
    .filter(Boolean);
  const head = optional(["rev-parse", "--verify", "-q", "HEAD"]);
  const branch = optional(["symbolic-ref", "--short", "-q", "HEAD"]);

  const runDir = join(dataDir, "recovery", entry.runId);
  mkdirSync(runDir, { recursive: true, mode: 0o700 });
  const stamp = now.toISOString().replace(/[:.]/g, "-");
  let dir = join(runDir, stamp);
  for (let n = 2; existsSync(dir); n++) dir = join(runDir, `${stamp}-${n}`);
  mkdirSync(join(dir, "untracked"), { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, "uncommitted.patch"), patch, { mode: 0o600 });
  const copied: BackupFile[] = [];
  const skipped: BackupManifest["skipped"] = [];
  let total = 0;
  for (const path of untracked) {
    const source = join(root, path);
    const stat = lstatSync(source, { throwIfNoEntry: false });
    if (!stat) skipped.push({ path, reason: "gone before it could be copied" });
    else if (stat.isSymbolicLink()) skipped.push({ path, reason: "symlink" });
    else if (!stat.isFile()) skipped.push({ path, reason: "not a regular file" });
    else if (total + stat.size > UNTRACKED_COPY_CAP_BYTES)
      skipped.push({ path, reason: "not copied: cap" });
    else {
      const data = readFileSync(source);
      const target = join(dir, "untracked", path);
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
      writeFileSync(target, data, { mode: 0o600 });
      total += data.length;
      copied.push({ path, bytes: data.length, sha256: sha256(data) });
    }
  }
  const manifest: BackupManifest = {
    runId: entry.runId,
    createdAt: now.toISOString(),
    workingPath: entry.workingPath,
    readablePath: root,
    head,
    branch,
    patch: { path: "uncommitted.patch", bytes: patch.length, sha256: sha256(patch) },
    copied,
    skipped,
  };
  writeFileSync(join(dir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, {
    mode: 0o600,
  });
  return { dir, manifest };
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
