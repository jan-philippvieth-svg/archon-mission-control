// The operator-confirmed recovery runbook. Every step runs only on an explicit operator
// request; Mission Control never restarts or reconfigures a host, it only shows the commands.
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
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

export interface PatchBackup {
  runId: string;
  dir: string;
  patchBytes: number;
  untracked: string[];
}

/** Writes the uncommitted diff and the untracked-file list of a checkout; it never changes the checkout. */
export function backupUncommittedWork(entry: InventoryEntry, dataDir: string): PatchBackup {
  if (!SAFE_ID.test(entry.runId)) throw new Error(`unexpected run id ${entry.runId}`);
  if (!entry.readablePath)
    throw new Error(`checkout of run ${entry.runId} is not readable from Mission Control`);
  const git = (args: string[]) => {
    const r = Bun.spawnSync([
      "git",
      "--no-optional-locks",
      "-C",
      entry.readablePath as string,
      ...args,
    ]);
    if (r.exitCode !== 0) throw new Error(`git ${args[0]} failed: ${r.stderr.toString().trim()}`);
    return r.stdout;
  };
  const patch = git(["diff", "--binary", "HEAD"]);
  const status = git(["status", "--porcelain"]).toString();
  const untracked = status
    .split("\n")
    .filter((l) => l.startsWith("?? "))
    .map((l) => l.slice(3));
  const dir = join(dataDir, "recovery", entry.runId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "uncommitted.patch"), patch);
  writeFileSync(join(dir, "status.txt"), status);
  writeFileSync(join(dir, "untracked.txt"), untracked.join("\n"));
  return { runId: entry.runId, dir, patchBytes: patch.length, untracked };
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
