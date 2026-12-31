import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseConfig } from "../../src/config/load.ts";
import { assess, latestSample, recordSample } from "../../src/health/monitor.ts";
import { parseProcStat, readHostSample } from "../../src/health/reader.ts";
import {
  backupArchonDatabase,
  backupUncommittedWork,
  checkoutInventory,
  verifyAfterRestart,
} from "../../src/health/runbook.ts";
import { openMemoryDatabase } from "../../src/store/db.ts";
import { buildHost } from "../fixtures/proc-tree.ts";

const health = parseConfig({}).health;
const BTIME = 1_700_000_000;
const at = (secondsAfterBoot: number) => () => (BTIME + secondsAfterBoot) * 1000;

function sample(host: Parameters<typeof buildHost>[0], now = at(3600)) {
  return readHostSample({ ...buildHost(host), diskPaths: [], now });
}

describe("health reader", () => {
  test("parses a command name containing spaces and parentheses", () => {
    const stat = parseProcStat(`42 (my (odd) cmd) Z 7 ${Array(17).fill("0").join(" ")} 12345 0\n`);
    expect(stat).toEqual({ pid: 42, comm: "my (odd) cmd", state: "Z", ppid: 7, startTicks: 12345 });
  });

  test("healthy container: init PID 1, no zombies, no alerts", () => {
    const s = sample({
      btime: BTIME,
      processes: [
        { pid: 1, comm: "docker-init" },
        { pid: 7, comm: "bun", ppid: 1 },
      ],
      pidsCurrent: 120,
      pidsMax: 4096,
    });
    expect(s.tasks).toMatchObject({ current: 120, max: 4096 });
    expect(s.pid1).toEqual({ comm: "docker-init", knownInit: true });
    expect(s.memory).toMatchObject({ usedMiB: 1024, limitMiB: 8192, source: "cgroup memory" });
    expect(assess(s, [], health).alerts).toEqual([]);
  });

  test("zombie storm under a non-init PID 1 is grouped by name and age and blocks admission", () => {
    const zombies = Array.from({ length: 30 }, (_, i) => ({
      pid: 100 + i,
      comm: i < 25 ? "git" : "node",
      state: "Z",
      ppid: 1,
      startedAfterBoot: 600 + i,
    }));
    const s = sample({
      btime: BTIME,
      processes: [{ pid: 1, comm: "bun" }, ...zombies],
      pidsCurrent: 200,
      pidsMax: 4096,
    });
    expect(s.processes.zombies).toBe(30);
    expect(s.processes.zombieGroups[0]).toEqual({
      comm: "git",
      count: 25,
      oldestAgeSeconds: 3000,
      parents: [1],
    });
    const rules = assess(s, [], health).alerts.map((a) => [a.rule, a.blocksAdmission]);
    expect(rules).toContainEqual(["zombies", true]);
    expect(rules).toContainEqual(["pid1-not-reaping", true]);
  });

  test("pids.max 'max' falls back to the kernel pid_max", () => {
    const tree = buildHost({ processes: [{ pid: 1, comm: "tini" }], pidsMax: "max" });
    mkdirSync(join(tree.procRoot, "sys/kernel"), { recursive: true });
    writeFileSync(join(tree.procRoot, "sys/kernel/pid_max"), "32768\n");
    const s = readHostSample({ ...tree, diskPaths: [] });
    expect(s.tasks.max).toBe(32768);
    expect(s.tasks.source).toContain("pid_max");
  });

  test("unreadable cgroup refuses admission instead of guessing", () => {
    const s = sample({ processes: [{ pid: 1, comm: "tini" }], pidsCurrent: null, pidsMax: null });
    const alert = assess(s, [], health).alerts.find((a) => a.rule === "tasks-unreadable");
    expect(alert?.blocksAdmission).toBe(true);
  });

  test("low PID headroom blocks admission; growth rate is measured over history", () => {
    const procs = [{ pid: 1, comm: "tini" }];
    const before = sample({ processes: procs, pidsCurrent: 3000, pidsMax: 4096 }, at(3600));
    const now = sample({ processes: procs, pidsCurrent: 3700, pidsMax: 4096 }, at(3600 + 120));
    const result = assess(now, [before], health);
    expect(result.headroom).toBe(396);
    expect(result.requiredHeadroom).toBe(820);
    expect(result.growthPerMinute).toBe(350);
    expect(result.alerts.map((a) => a.rule)).toEqual(["pid-headroom", "task-growth"]);
  });

  test("samples persist and old samples are pruned", () => {
    const db = openMemoryDatabase();
    const procs = [{ pid: 1, comm: "tini" }];
    recordSample(db, sample({ processes: procs }, at(0)), health);
    recordSample(db, sample({ processes: procs }, at(49 * 3600)), health);
    expect(db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM health_samples").get()?.n).toBe(
      1,
    );
    expect(latestSample(db)?.at).toBe(new Date((BTIME + 49 * 3600) * 1000).toISOString());
  });
});

describe("recovery runbook", () => {
  test("online backup of a synthetic Archon database passes the integrity check", () => {
    const dir = mkdtempSync(join(tmpdir(), "amc-runbook-"));
    const src = join(dir, "archon-synthetic.db");
    const writer = new Database(src);
    writer.exec(
      "PRAGMA journal_mode=WAL; CREATE TABLE runs(id TEXT); INSERT INTO runs VALUES ('r1'),('r2');",
    );
    const result = backupArchonDatabase(src, join(dir, "data"));
    writer.close();
    expect(result.integrity).toBe("ok");
    const copy = new Database(result.file, { readonly: true });
    expect(copy.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM runs").get()?.n).toBe(2);
  });

  test("checkout inventory maps working paths onto the read-only mount and backs up uncommitted work", () => {
    const dir = mkdtempSync(join(tmpdir(), "amc-wt-"));
    const checkout = join(dir, "mount/demo-api/run-1");
    Bun.spawnSync(["git", "init", "-q", checkout]);
    const git = (...args: string[]) =>
      Bun.spawnSync([
        "git",
        "-C",
        checkout,
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@example.com",
        ...args,
      ]);
    writeFileSync(join(checkout, "a.txt"), "one\n");
    git("add", "a.txt");
    git("commit", "-q", "-m", "init");
    writeFileSync(join(checkout, "a.txt"), "two\n");
    writeFileSync(join(checkout, "new.txt"), "x\n");

    const [entry, ...rest] = checkoutInventory(
      [
        {
          id: "run-1",
          status: "running",
          working_path: "/srv/archon/worktrees/demo-api/run-1",
          owner_observation: "unreachable",
        },
        { id: "run-2", status: "completed", working_path: "/srv/archon/worktrees/demo-api/run-2" },
      ],
      { worktreesMount: join(dir, "mount"), worktreesPrefix: "/srv/archon/worktrees" },
    );
    expect(rest).toEqual([]);
    expect(entry?.readablePath).toBe(checkout);
    if (!entry) throw new Error("inventory entry missing");
    const backup = backupUncommittedWork(entry, join(dir, "data"));
    expect(readFileSync(join(backup.dir, "uncommitted.patch"), "utf8")).toContain("+two");
    expect(backup.untracked).toEqual(["new.txt"]);
  });

  test("a working path outside the configured prefix is not readable", () => {
    const [entry] = checkoutInventory(
      [{ id: "r", status: "running", working_path: "/elsewhere/x" }],
      { worktreesMount: "/mnt/wt", worktreesPrefix: "/srv/archon/worktrees" },
    );
    expect(entry?.readablePath).toBeNull();
    expect(entry?.commands[0]).toContain("status --porcelain");
  });

  test("post-restart verification flags runs whose owner is still unreachable", () => {
    const checks = verifyAfterRestart({ reachable: true, version: "0.13.2" }, null, [
      { id: "r9", status: "running", working_path: null, owner_observation: "unreachable" },
    ]);
    expect(checks.find((c) => c.name.startsWith("No running run"))?.ok).toBe(false);
    expect(checks.find((c) => c.name.startsWith("PID 1"))?.ok).toBeNull();
  });
});
