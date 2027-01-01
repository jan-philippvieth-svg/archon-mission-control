import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseConfig } from "../../src/config/load.ts";
import {
  assess,
  latestSample,
  recordSample,
  sampleHistory,
  storedAssessment,
} from "../../src/health/monitor.ts";
import { parseProcStat, readHostSample } from "../../src/health/reader.ts";
import {
  backupArchonDatabase,
  backupRun,
  checkoutFacts,
  checkoutInventory,
  UNTRACKED_COPY_CAP_BYTES,
  verifyAfterRestart,
} from "../../src/health/runbook.ts";
import { openMemoryDatabase } from "../../src/store/db.ts";
import { buildHost } from "../fixtures/proc-tree.ts";
import { linkedWorktree, treeState } from "../fixtures/worktree.ts";

const health = parseConfig({}).health;
const BTIME = 1_700_000_000;
const at = (secondsAfterBoot: number) => () => (BTIME + secondsAfterBoot) * 1000;

function sample(host: Parameters<typeof buildHost>[0], now = at(3600)) {
  return readHostSample({ ...buildHost(host), diskPaths: [], now });
}

/** Samples one synthetic host again with a new task count, so successive samples share a cgroup. */
function tasksAt(tree: ReturnType<typeof buildHost>, tasks: number, now: () => number) {
  writeFileSync(join(tree.cgroupRoot, "pids.current"), `${tasks}\n`);
  return readHostSample({ ...tree, diskPaths: [], now });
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
    expect(s.tasks).toMatchObject({ max: 32768, scope: "mission-control", maxScope: "host" });
    expect(s.tasks.source).toContain("pid_max");
  });

  test("health.cgroupPath reads Archon's scope directly and labels it as Archon's", () => {
    const tree = buildHost({
      processes: [{ pid: 1, comm: "systemd" }],
      cgroups: { "system.slice/docker-abc123.scope": { pidsCurrent: 700, pidsMax: 2048 } },
      nsPids: [4242, 7],
    });
    const s = readHostSample({
      ...tree,
      cgroupPath: "system.slice/docker-abc123.scope",
      diskPaths: [],
    });
    expect(s.tasks).toEqual({
      current: 700,
      max: 2048,
      source: `cgroup ${join(tree.cgroupRoot, "system.slice/docker-abc123.scope")}`,
      scope: "archon-cgroup",
      maxScope: "archon-cgroup",
    });
    expect(s.processes.scope).toBe("host");
  });

  test("memory and CPU cores are Archon's when its cgroup limits them, the host's otherwise", () => {
    const tree = buildHost({
      processes: [{ pid: 1, comm: "systemd" }],
      cgroups: {
        "archon.slice/docker-limited.scope": {
          pidsCurrent: 100,
          pidsMax: 2048,
          memoryCurrentMiB: 512,
          memoryMaxMiB: 2048,
          cpuMax: "200000 100000",
        },
        "archon.slice/docker-open.scope": { pidsCurrent: 100, pidsMax: 2048 },
      },
    });
    const limited = readHostSample({
      ...tree,
      cgroupPath: "archon.slice/docker-limited.scope",
      diskPaths: [],
    });
    expect(limited.memory).toMatchObject({ usedMiB: 512, limitMiB: 2048, scope: "archon-cgroup" });
    expect(limited.cpu).toMatchObject({ cores: 2, coresScope: "archon-cgroup" });
    const open = readHostSample({
      ...tree,
      cgroupPath: "archon.slice/docker-open.scope",
      diskPaths: [],
    });
    expect(open.memory).toMatchObject({ source: "/proc/meminfo", scope: "host" });
    expect(open.cpu).toMatchObject({ cores: 4, coresScope: "host" });
  });

  test("a slice without its own PID limit is judged by its child with the least headroom", () => {
    const tree = buildHost({
      processes: [{ pid: 1, comm: "systemd" }],
      cgroups: {
        "archon.slice": { pidsCurrent: 1500, pidsMax: "max" },
        "archon.slice/docker-archon.scope": { pidsCurrent: 1000, pidsMax: 4096 },
        "archon.slice/docker-postgres.scope": { pidsCurrent: 450, pidsMax: 512 },
      },
    });
    const s = readHostSample({ ...tree, cgroupPath: "archon.slice", diskPaths: [] });
    expect(s.tasks).toMatchObject({ current: 450, max: 512, scope: "archon-cgroup" });
    expect(s.tasks.source).toContain("docker-postgres.scope (least PID headroom under");
  });

  test("a cgroupPath that no longer exists reports the error and refuses admission", () => {
    const tree = buildHost({ processes: [{ pid: 1, comm: "tini" }] });
    const s = readHostSample({
      ...tree,
      cgroupPath: "system.slice/docker-gone.scope",
      diskPaths: [],
    });
    expect(s.errors.join()).toContain("pids.current unreadable");
    const alert = assess(s, [], health).alerts.find((a) => a.rule === "tasks-unreadable");
    expect(alert?.blocksAdmission).toBe(true);
  });

  test("without cgroupPath the figures are Mission Control's own; host threads are always the host's", () => {
    const tree = buildHost({ processes: [{ pid: 1, comm: "tini" }], load1: 0.5 });
    mkdirSync(join(tree.procRoot, "sys/kernel"), { recursive: true });
    writeFileSync(join(tree.procRoot, "sys/kernel/pid_max"), "4194304\n");
    writeFileSync(join(tree.procRoot, "sys/kernel/threads-max"), "94388\n");
    const s = readHostSample({ ...tree, diskPaths: [] });
    expect(s.tasks.scope).toBe("mission-control");
    expect(s.processes.scope).toBe("mission-control");
    expect(s.memory.scope).toBe("mission-control");
    expect(s.cpu).toMatchObject({ cores: 4, coresScope: "host" });
    expect(s.hostTasks).toMatchObject({ current: 100, max: 94388 });
  });

  test("unreadable cgroup refuses admission instead of guessing", () => {
    const s = sample({ processes: [{ pid: 1, comm: "tini" }], pidsCurrent: null, pidsMax: null });
    const alert = assess(s, [], health).alerts.find((a) => a.rule === "tasks-unreadable");
    expect(alert?.blocksAdmission).toBe(true);
  });

  test("low PID headroom blocks admission; growth rate is measured over history", () => {
    const tree = buildHost({ processes: [{ pid: 1, comm: "tini" }], pidsMax: 4096 });
    const before = tasksAt(tree, 3000, at(3600));
    const now = tasksAt(tree, 3700, at(3600 + 120));
    const result = assess(now, [before], health);
    expect(result.headroom).toBe(396);
    expect(result.requiredHeadroom).toBe(820);
    expect(result.growthPerMinute).toBe(350);
    expect(result.alerts.map((a) => a.rule)).toEqual(["pid-headroom", "task-growth"]);
  });

  test("task growth compares only samples of the same cgroup", () => {
    const procs = [{ pid: 1, comm: "tini" }];
    const ownCgroup = sample({ processes: procs, pidsCurrent: 50, pidsMax: 4096 }, at(3600));
    const tree = buildHost({
      processes: procs,
      cgroups: {
        "archon.slice": { pidsCurrent: 1500, pidsMax: "max" },
        "archon.slice/docker-archon.scope": { pidsCurrent: 1000, pidsMax: 4096 },
        "archon.slice/docker-postgres.scope": { pidsCurrent: 450, pidsMax: 512 },
      },
    });
    const archon = readHostSample({
      ...tree,
      cgroupPath: "archon.slice",
      diskPaths: [],
      now: at(3600 + 120),
    });
    expect(assess(archon, [ownCgroup], health).growthPerMinute).toBeNull();
    const otherChild = {
      ...archon,
      at: new Date(at(3600)()).toISOString(),
      tasks: { ...archon.tasks, current: 10, source: "cgroup archon.slice/docker-archon.scope" },
    };
    expect(assess(archon, [otherChild], health).alerts.map((a) => a.rule)).not.toContain(
      "task-growth",
    );
  });

  test("history leaves out samples stored before source labels", () => {
    const db = openMemoryDatabase();
    const tree = buildHost({ processes: [{ pid: 1, comm: "tini" }] });
    const { hostTasks: _, ...legacy } = tasksAt(tree, 50, at(3600));
    db.query("INSERT INTO health_samples (at, data) VALUES (?, ?)").run(
      legacy.at,
      JSON.stringify(legacy),
    );
    const current = tasksAt(tree, 3000, at(3600 + 120));
    recordSample(db, current, health);
    expect(sampleHistory(db, legacy.at).map((s) => s.at)).toEqual([current.at]);
    expect(storedAssessment(db, health)?.growthPerMinute).toBeNull();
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

  test("a stored sample from before source labels counts as no sample", () => {
    const db = openMemoryDatabase();
    const { hostTasks: _, ...legacy } = sample({ processes: [{ pid: 1, comm: "tini" }] });
    db.query("INSERT INTO health_samples (at, data) VALUES (?, ?)").run(
      legacy.at,
      JSON.stringify(legacy),
    );
    expect(latestSample(db)).toBeNull();

    const current = sample({ processes: [{ pid: 1, comm: "tini" }] });
    const { maxScope: __, ...tasks } = current.tasks;
    db.query("INSERT INTO health_samples (at, data) VALUES (?, ?)").run(
      current.at,
      JSON.stringify({ ...current, tasks }),
    );
    expect(latestSample(db)).toBeNull();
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

  test("checkout inventory maps working paths onto the read-only mount", () => {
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
      { worktreesMount: "/mnt/archon", worktreesPrefix: "/srv/archon/worktrees" },
    );
    expect(rest).toEqual([]);
    expect(entry?.readablePath).toBe("/mnt/archon/demo-api/run-1");
  });

  describe("backup of a run", () => {
    function setup() {
      const root = mkdtempSync(join(tmpdir(), "amc-wt-"));
      const { repo, worktree } = linkedWorktree(join(root, "workspaces"));
      const [entry] = checkoutInventory(
        [{ id: "run-1", status: "running", working_path: worktree }],
        { worktreesMount: join(root, "workspaces"), worktreesPrefix: join(root, "workspaces") },
      );
      if (!entry) throw new Error("inventory entry missing");
      return { root, repo, worktree, entry, data: join(root, "data") };
    }

    test("writes the patch, copies untracked files, the run record and a manifest, and leaves the worktree as found", () => {
      const { repo, worktree, entry, data } = setup();
      symlinkSync("a.txt", join(worktree, "link.txt"));
      const before = { repo: treeState(repo), worktree: treeState(worktree) };

      const { dir, manifest, manifestSha256 } = backupRun(
        entry,
        data,
        { record: { id: "run-1", status: "running" } },
        new Date("2026-06-01T10:00:00Z"),
      );

      expect(dir).toBe(join(data, "recovery", "run-1", "2026-06-01T10-00-00-000Z"));
      const patch = readFileSync(join(dir, "uncommitted.patch"));
      expect(patch.toString()).toContain("+two");
      expect(readFileSync(join(dir, "untracked/notes/new.txt"), "utf8")).toBe("untracked\n");
      expect(existsSync(join(dir, "untracked/ignored.log"))).toBe(false);
      expect(statSync(join(dir, "manifest.json")).mode & 0o777).toBe(0o600);
      const text = readFileSync(join(dir, "manifest.json"));
      expect(JSON.parse(text.toString())).toEqual(manifest);
      expect(createHash("sha256").update(text).digest("hex")).toBe(manifestSha256);
      expect(JSON.parse(readFileSync(join(dir, "run.json"), "utf8"))).toEqual({
        id: "run-1",
        status: "running",
      });
      expect(manifest).toMatchObject({
        runId: "run-1",
        workingPath: worktree,
        worktree: "backed up",
        branch: "archon/task-1",
        bundle: { ref: "HEAD", commits: 1 },
        artifacts: { path: null },
        skipped: [{ path: "untracked/link.txt", reason: "symlink" }],
      });
      expect(manifest.files.map((f) => f.path)).toEqual([
        "uncommitted.patch",
        "untracked/notes/new.txt",
        "unpushed.bundle",
        "run.json",
      ]);
      expect(manifest.files[0]).toEqual({
        path: "uncommitted.patch",
        bytes: patch.length,
        sha256: createHash("sha256").update(patch).digest("hex"),
      });
      expect(manifest.head).toMatch(/^[0-9a-f]{40}$/);
      expect({ repo: treeState(repo), worktree: treeState(worktree) }).toEqual(before);
    });

    test("lists untracked files beyond the size cap without copying them", () => {
      const { worktree, entry, data } = setup();
      writeFileSync(join(worktree, "big.bin"), Buffer.alloc(UNTRACKED_COPY_CAP_BYTES + 1));
      const { dir, manifest } = backupRun(entry, data);
      expect(manifest.skipped).toEqual([{ path: "untracked/big.bin", reason: "not copied: cap" }]);
      expect(manifest.files.map((f) => f.path)).toContain("untracked/notes/new.txt");
      expect(existsSync(join(dir, "untracked/big.bin"))).toBe(false);
    });

    test("a second backup never overwrites the first", () => {
      const { worktree, entry, data } = setup();
      const at = new Date("2026-06-01T10:00:00Z");
      const first = backupRun(entry, data, {}, at);
      writeFileSync(join(worktree, "a.txt"), "three\n");
      const same = backupRun(entry, data, {}, at);
      const later = backupRun(entry, data, {}, new Date("2026-06-01T11:00:00Z"));
      expect(new Set([first.dir, same.dir, later.dir]).size).toBe(3);
      expect(readFileSync(join(first.dir, "uncommitted.patch"), "utf8")).toContain("+two");
      expect(readFileSync(join(same.dir, "uncommitted.patch"), "utf8")).toContain("+three");
    });

    test("a missing worktree fails the backup unless the intervention leaves worktrees alone; then the branch is bundled from the recorded repository", () => {
      const { worktree, entry, data } = setup();
      const first = backupRun(entry, data, {}, new Date("2026-06-01T10:00:00Z"));
      rmSync(worktree, { recursive: true });
      expect(() => backupRun(entry, data)).toThrow(
        `worktree of run run-1 not found at ${worktree}`,
      );
      expect(checkoutFacts(entry, first.manifest)).toEqual({
        worktree: "absent",
        branch: { name: "archon/task-1", present: true },
      });
      expect(checkoutFacts(entry, null)).toEqual({ worktree: "absent", branch: null });

      const repository = { gitDir: first.manifest.gitDir ?? "", branch: "archon/task-1" };
      const { dir, manifest } = backupRun(
        entry,
        data,
        { worktreeOptional: true, repository },
        new Date("2026-06-01T11:00:00Z"),
      );
      expect(manifest).toMatchObject({
        worktree: "absent",
        bundle: { ref: "refs/heads/archon/task-1", commits: 1 },
      });
      expect(manifest.files.map((f) => f.path)).toEqual(["unpushed.bundle"]);
      expect(statSync(join(dir, "unpushed.bundle")).mode & 0o777).toBe(0o600);
    });

    test("checkout facts read a present worktree's branch and call an unmounted one unreadable", () => {
      const { entry } = setup();
      expect(checkoutFacts(entry, null)).toEqual({
        worktree: "present",
        branch: { name: "archon/task-1", present: true },
      });
      expect(checkoutFacts({ ...entry, readablePath: null }, null).worktree).toBe("unreadable");
    });

    test("a worktree mounted under another path is unreadable and nothing is written", () => {
      const { root, entry, data } = setup();
      renameSync(join(root, "workspaces"), join(root, "moved"));
      const moved = { ...entry, readablePath: join(root, "moved/worktrees/archon/task-1") };
      expect(() => backupRun(moved, data)).toThrow(/git diff failed/);
      expect(existsSync(join(data, "recovery"))).toBe(false);
    });

    test("a git read that hangs fails the backup by name, writes nothing and leaves the worktree as found", () => {
      const { root, repo, worktree, entry, data } = setup();
      const hook = join(root, "slow-fsmonitor");
      writeFileSync(hook, "#!/bin/sh\nsleep 5\n", { mode: 0o755 });
      Bun.spawnSync(["git", "-C", worktree, "config", "core.fsmonitor", hook]);
      const before = { repo: treeState(repo), worktree: treeState(worktree) };

      const started = Date.now();
      expect(() => backupRun(entry, data, {}, new Date(), 200)).toThrow(
        "git diff timed out after 0.2 s",
      );
      expect(Date.now() - started).toBeLessThan(4000);
      expect(existsSync(join(data, "recovery"))).toBe(false);
      expect({ repo: treeState(repo), worktree: treeState(worktree) }).toEqual(before);
    });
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
