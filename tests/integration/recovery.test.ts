import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { listDecisions } from "../../src/orchestrator/decisions.ts";
import { intents } from "../../src/orchestrator/intents.ts";
import { readState, setEmergencyStop, setMode } from "../../src/orchestrator/state.ts";
import { type Actor, recentAudit } from "../../src/store/audit.ts";
import { createServer } from "../../src/web/server.ts";
import { type Harness, harness } from "../fixtures/harness.ts";
import {
  linkedWorktree,
  restoreFromBackup,
  treeState,
  unpushedWork,
  workContent,
} from "../fixtures/worktree.ts";

const operator: Actor = { name: "ops", kind: "operator" };

// The data directory may not live below the system temporary directory.
const DIR = join(import.meta.dir, `../../.amc-tmp/recovery-${crypto.randomUUID()}`);
afterAll(() => rmSync(DIR, { recursive: true, force: true }));

/** Archon's workspaces, mounted at the identical path, and a data volume. */
function recoveryConfig(autoAdopt = false) {
  const root = join(DIR, crypto.randomUUID());
  const workspaces = join(root, "workspaces");
  return {
    root,
    workspaces,
    data: join(root, "data"),
    config: {
      dataDir: join(root, "data"),
      archon: { worktreesMount: workspaces, worktreesPrefix: workspaces },
      orchestrator: { recovery: { autoAdopt } },
    },
  };
}

function enable(h: Harness, minutes = 60) {
  setMode(
    h.app.db,
    { mode: "timeboxed", until: new Date(h.now() + minutes * 60_000).toISOString() },
    operator,
    h.app.config,
    h.now(),
  );
}

function createItem(h: Harness, title: string) {
  const id = h.app.queue.apply(
    { type: "create", projectId: "cb-demo-docs", title, taskClass: "light" },
    operator,
  );
  if (!id) throw new Error("not created");
  return id;
}

const runPosts = (h: Harness) => h.archonPosts().filter((p) => p.path.endsWith("/run"));
const abandonPosts = (h: Harness) => h.archonPosts().filter((p) => p.path.endsWith("/abandon"));

/** Launches one item and returns it with its Archon run. */
async function launched(h: Harness) {
  const itemId = createItem(h, "Recoverable task");
  enable(h);
  await h.app.orchestrator.tick();
  const runId = h.app.queue.item(itemId).currentRunId;
  const run = h.archon.runs.find((r) => r.id === runId);
  if (!run) throw new Error("not launched");
  return { itemId, run };
}

function ownerDied(h: Harness, runId: string) {
  return listDecisions(h.app.db).find((d) => d.category === "owner-died" && d.runId === runId);
}

describe("restart of Mission Control, Archon and the host", () => {
  test("a launch in flight at the restart is linked, not relaunched; a time box that expired meanwhile is disabled", async () => {
    const { config } = recoveryConfig();
    const h = harness({ config });
    const itemId = createItem(h, "Task launched as the host went down");
    enable(h);
    const launch = h.app.archon.launch.bind(h.app.archon);
    h.app.archon.launch = async (...args) => {
      await launch(...args);
      return new Promise(() => {});
    };
    void h.app.orchestrator.tick();
    for (let i = 0; i < 100 && runPosts(h).length === 0; i++) await Bun.sleep(1);
    expect(runPosts(h)).toHaveLength(1);
    expect(intents(h.app.db, { itemId }).find((i) => i.kind === "launch")?.outcome).toBe("pending");

    const restarted = harness({ config, restartOf: h });
    h.advance(60_000);
    const first = await restarted.app.orchestrator.tick();
    expect(first.launched).toBeNull();
    expect(runPosts(h)).toHaveLength(1);
    const [run] = h.archon.runs.slice(-1);
    expect(restarted.app.queue.item(itemId)).toMatchObject({
      state: "active",
      currentRunId: run?.id,
    });
    expect(intents(h.app.db, { itemId }).find((i) => i.kind === "launch")?.outcome).toBe("done");

    h.advance(2 * 60 * 60_000);
    const again = harness({ config, restartOf: h });
    const afterDowntime = await again.app.orchestrator.tick();
    expect(afterDowntime.autonomy).toEqual({
      active: false,
      reason: "time box expired; autonomy disabled",
    });
    expect(readState(h.app.db).mode).toBe("disabled");
    expect(runPosts(h)).toHaveLength(1);
  });

  test("an owner-died run only raises a decision while autoAdopt is off", async () => {
    const { config, data } = recoveryConfig(false);
    const h = harness({ config });
    const { itemId, run } = await launched(h);
    run.owner_observation = "unreachable";
    await h.app.orchestrator.tick();
    h.advance(20 * 60_000);
    await h.app.orchestrator.tick();
    expect(ownerDied(h, run.id)?.status).toBe("open");
    expect(abandonPosts(h)).toEqual([]);
    expect(h.app.queue.item(itemId).state).toBe("active");
    expect(existsSync(join(data, "recovery"))).toBe(false);
  });

  test("with autoAdopt on, a restarted instance backs up, abandons, releases and adopts the orphaned run", async () => {
    const { config, data, workspaces } = recoveryConfig(true);
    const h = harness({ config });
    const { itemId, run } = await launched(h);
    const { repo, worktree } = linkedWorktree(workspaces);
    run.working_path = worktree;
    run.owner_observation = "unreachable";
    await h.app.orchestrator.tick();
    const before = { repo: treeState(repo), worktree: treeState(worktree) };

    const restarted = harness({ config, restartOf: h });
    h.advance(10 * 60_000);
    await restarted.app.orchestrator.tick();
    expect(abandonPosts(h)).toEqual([]);

    h.advance(6 * 60_000);
    const recovered = await restarted.app.orchestrator.tick();
    expect(recovered.notes).toContain(
      `abandoned ${run.id} after a backup; its item is adopted next`,
    );
    expect(abandonPosts(h).map((p) => p.path)).toEqual([`/api/workflows/runs/${run.id}/abandon`]);
    const [stamp] = readdirSync(join(data, "recovery", run.id));
    const dir = join(data, "recovery", run.id, stamp ?? "");
    const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
    expect(manifest).toMatchObject({ runId: run.id, workingPath: worktree });
    expect(readFileSync(join(dir, "untracked/notes/new.txt"), "utf8")).toBe("untracked\n");
    expect({ repo: treeState(repo), worktree: treeState(worktree) }).toEqual(before);
    const abandon = recentAudit(h.app.db).find(
      (e) => e.action === "archon.abandon" && e.outcome === "ok",
    );
    expect(JSON.parse(abandon?.detail ?? "{}")).toMatchObject({
      reason: "owner-died recovery",
      backup: dir,
    });
    const record = listDecisions(h.app.db).find((d) =>
      d.title.startsWith(`Abandoned run ${run.id}`),
    );
    expect(record).toMatchObject({ kind: "autonomous", category: "recovery", itemId });
    expect(record?.evidence.find((e) => e.label === "backup")?.detail).toStartWith(dir);

    const adopted = await restarted.app.orchestrator.tick();
    expect(adopted.launched).toBe(itemId);
    expect((runPosts(h).at(-1)?.body as { adopt_run_id?: string } | undefined)?.adopt_run_id).toBe(
      run.id,
    );
    expect(ownerDied(h, run.id)?.status).toBe("resolved");
  });

  test("with autoAdopt on, a runs-list read failure neither resolves the owner-died decision nor stops the recovery", async () => {
    const { config, data, workspaces } = recoveryConfig(true);
    const h = harness({ config });
    const { run } = await launched(h);
    run.working_path = linkedWorktree(workspaces).worktree;
    run.owner_observation = "unreachable";
    await h.app.orchestrator.tick();
    const list = h.app.archon.dashboardRuns.bind(h.app.archon);
    h.app.archon.dashboardRuns = (opts) =>
      opts?.search ? list(opts) : Promise.reject(new Error("synthetic 502"));
    h.advance(10 * 60_000);
    await h.app.orchestrator.tick();
    expect(ownerDied(h, run.id)?.status).toBe("open");

    h.app.archon.dashboardRuns = list;
    h.advance(6 * 60_000);
    await h.app.orchestrator.tick();
    expect(abandonPosts(h).map((p) => p.path)).toEqual([`/api/workflows/runs/${run.id}/abandon`]);
    expect(readdirSync(join(data, "recovery", run.id))).toHaveLength(1);
  });

  test("a runs-list read failure resolves neither an owner-died nor a stale-run decision", async () => {
    const { config } = recoveryConfig(false);
    const h = harness({ config });
    const { run: dead } = await launched(h);
    dead.owner_observation = "unreachable";
    const { run: silent } = await launched(h);
    silent.owner_observation = "unknown";
    silent.last_activity_at = new Date(h.now()).toISOString();
    h.advance(61 * 60_000);
    await h.app.orchestrator.tick();
    const stale = () =>
      listDecisions(h.app.db).find((d) => d.category === "recovery" && d.runId === silent.id);
    expect(ownerDied(h, dead.id)?.status).toBe("open");
    expect(stale()?.status).toBe("open");

    const list = h.app.archon.dashboardRuns.bind(h.app.archon);
    h.app.archon.dashboardRuns = (opts) =>
      opts?.search ? list(opts) : Promise.reject(new Error("synthetic 502"));
    h.advance(60_000);
    await h.app.orchestrator.tick();
    expect(ownerDied(h, dead.id)?.status).toBe("open");
    expect(stale()?.status).toBe("open");
  });

  test("with autoAdopt on, nothing is backed up or abandoned during an emergency stop or after the time box expired", async () => {
    const { config, data, workspaces } = recoveryConfig(true);
    const h = harness({ config });
    const { run } = await launched(h);
    run.working_path = linkedWorktree(workspaces).worktree;
    run.owner_observation = "unreachable";
    await h.app.orchestrator.tick();
    h.advance(16 * 60_000);
    setEmergencyStop(h.app.db, true, "drill", operator, h.now());
    await h.app.orchestrator.tick();
    expect(abandonPosts(h)).toEqual([]);

    setEmergencyStop(h.app.db, false, "drill over", operator, h.now());
    h.advance(60 * 60_000);
    const expired = await h.app.orchestrator.tick();
    expect(expired.autonomy.active).toBe(false);
    expect(abandonPosts(h)).toEqual([]);
    expect(existsSync(join(data, "recovery"))).toBe(false);
    expect(ownerDied(h, run.id)?.status).toBe("open");
  });

  test("with autoAdopt on, an emergency stop engaged during the tick stops the backup and the abandon", async () => {
    const { config, data, workspaces } = recoveryConfig(true);
    const h = harness({ config });
    const { run } = await launched(h);
    run.working_path = linkedWorktree(workspaces).worktree;
    run.owner_observation = "unreachable";
    await h.app.orchestrator.tick();
    h.advance(16 * 60_000);
    // The tick reads GitHub after it has checked autonomy and before it recovers owner-died runs.
    const requests = h.github.requests;
    const record = requests.push.bind(requests);
    requests.push = (...r) => {
      if (!readState(h.app.db).emergencyStop)
        setEmergencyStop(h.app.db, true, "drill", operator, h.now());
      return record(...r);
    };
    const stopped = await h.app.orchestrator.tick();
    expect(stopped.autonomy.active).toBe(true);
    expect(requests.length).toBeGreaterThan(0);
    expect(stopped.notes).toContain("owner-died recovery stopped: emergency stop: drill");
    expect(abandonPosts(h)).toEqual([]);
    expect(existsSync(join(data, "recovery"))).toBe(false);
    expect(ownerDied(h, run.id)?.evidence.map((e) => e.label)).not.toContain(
      "automatic recovery skipped",
    );

    requests.push = record;
    setEmergencyStop(h.app.db, false, "drill over", operator, h.now());
    await h.app.orchestrator.tick();
    expect(abandonPosts(h).map((p) => p.path)).toEqual([`/api/workflows/runs/${run.id}/abandon`]);
  });

  test("with autoAdopt on and the worktree unreadable, nothing is abandoned and the decision says why, once", async () => {
    const { config } = recoveryConfig(true);
    const h = harness({ config });
    const { run } = await launched(h);
    run.working_path = "/elsewhere/worktrees/task";
    run.owner_observation = "unreachable";
    await h.app.orchestrator.tick();
    h.advance(16 * 60_000);
    await h.app.orchestrator.tick();
    h.advance(60_000);
    await h.app.orchestrator.tick();
    expect(abandonPosts(h)).toEqual([]);
    const skipped = ownerDied(h, run.id)?.evidence.filter(
      (e) => e.label === "automatic recovery skipped",
    );
    expect(skipped).toHaveLength(1);
    expect(skipped?.[0]?.detail).toContain("no backup possible");
    expect(skipped?.[0]?.detail).toContain("not readable from Mission Control");
  });
});

describe("backup before abandon and cancel", () => {
  test("an operator abandon without a backup is refused and leaves the worktree unchanged", async () => {
    const { root, config } = recoveryConfig();
    const { worktree } = linkedWorktree(join(root, "archon-path"));
    // Mounted under another path than Archon's: the worktree's absolute gitdir no longer resolves.
    renameSync(join(root, "archon-path"), join(root, "mounted"));
    const h = harness({
      config: {
        ...config,
        archon: {
          worktreesMount: join(root, "mounted"),
          worktreesPrefix: join(root, "archon-path"),
        },
      },
    });
    const { run } = await launched(h);
    run.working_path = worktree;
    run.owner_observation = "unreachable";
    await h.app.orchestrator.tick();
    const before = treeState(join(root, "mounted"));

    await expect(
      h.app.orchestrator.operatorAction(
        { type: "abandon", runId: run.id, confirm: true },
        operator,
      ),
    ).rejects.toThrow(
      /^no backup possible: git diff failed: .*Mission Control abandons only after a backup\. Back up by hand and abandon in Archon if you accept the loss$/s,
    );
    expect(abandonPosts(h)).toEqual([]);
    expect(run.status).toBe("running");
    expect(treeState(join(root, "mounted"))).toEqual(before);
    expect(recentAudit(h.app.db).find((e) => e.action === "archon.abandon")?.outcome).toBe(
      "refused",
    );
  });

  test("an operator abandon with a partial backup records and shows where it is and what it skipped", async () => {
    const { config, data, workspaces } = recoveryConfig();
    const h = harness({ config });
    const { run } = await launched(h);
    const { worktree } = linkedWorktree(workspaces);
    symlinkSync("a.txt", join(worktree, "link.txt"));
    run.working_path = worktree;
    await h.app.orchestrator.tick();
    const result = await h.app.orchestrator.operatorAction(
      { type: "abandon", runId: run.id, confirm: true },
      operator,
    );
    expect(abandonPosts(h)).toHaveLength(1);
    const intent = intents(h.app.db, { runId: run.id }).find((i) => i.kind === "abandon");
    const dir = String(intent?.params.backup);
    expect(dir).toStartWith(join(data, "recovery", run.id));
    expect(existsSync(join(dir, "manifest.json"))).toBe(true);
    const shown = `${dir} (uncommitted.patch, untracked/, manifest.json; 1 untracked files not copied, listed in manifest.json)`;
    expect(result).toBe(`abandon sent for run ${run.id}; uncommitted work backed up to ${shown}`);
    const abandon = recentAudit(h.app.db).find(
      (e) => e.action === "archon.abandon" && e.outcome === "ok",
    );
    expect(JSON.parse(abandon?.detail ?? "{}")).toMatchObject({ backup: dir, backupSkipped: 1 });
    const page = await (await createServer(h.app).request("/decisions")).text();
    expect(page).toContain(`[backup] ${shown}`);
  });

  test("a cancel during an emergency stop goes through without a backup and records why", async () => {
    const { config } = recoveryConfig();
    const h = harness({ config });
    const { run } = await launched(h);
    run.working_path = "/elsewhere/worktrees/task";
    setEmergencyStop(h.app.db, true, "drill", operator, h.now());
    const result = await h.app.orchestrator.operatorAction(
      { type: "cancelLaunchedRuns", confirm: true },
      operator,
    );
    expect(result).toContain(`${run.id}: cancelled (not backed up:`);
    expect(h.archonPosts().at(-1)?.path).toBe(`/api/workflows/runs/${run.id}/cancel`);
    const intent = intents(h.app.db, { runId: run.id }).find((i) => i.kind === "cancel-for-pause");
    expect(intent?.params).toMatchObject({ reason: "emergency stop" });
    expect(String(intent?.params.backup)).toContain("not readable from Mission Control");
  });

  test("pausing a running item backs up its worktree before the cancel", async () => {
    const { config, data, workspaces } = recoveryConfig();
    const h = harness({ config });
    const { itemId, run } = await launched(h);
    run.working_path = linkedWorktree(workspaces).worktree;
    await h.app.orchestrator.tick();
    const result = await h.app.orchestrator.operatorAction(
      { type: "pauseRunning", itemId, confirm: true },
      operator,
    );
    expect(result).toContain(`uncommitted work backed up to ${join(data, "recovery", run.id)}`);
    expect(h.archonPosts().at(-1)?.path).toBe(`/api/workflows/runs/${run.id}/cancel`);
  });
});

describe("an orphaned run with unpushed work (the 2026-12-31 loss)", () => {
  test("the recovery flow backs up the patch, untracked files, a bundle of unpushed commits, artifacts and the run record, and they restore the exact content", async () => {
    const { root, config, data, workspaces } = recoveryConfig();
    const h = harness({ config });
    const { run } = await launched(h);
    const { repo, worktree } = linkedWorktree(workspaces);
    const { origin } = unpushedWork(root, repo, worktree);
    const artifacts = join(workspaces, "artifacts", "runs", run.id);
    mkdirSync(join(artifacts, "review"), { recursive: true });
    writeFileSync(join(artifacts, "review", "report.md"), "R1-R5 findings\n");
    run.working_path = worktree;
    run.owner_observation = "unreachable";
    await h.app.orchestrator.tick();
    const before = { repo: treeState(repo), worktree: treeState(worktree) };
    const content = workContent(worktree);

    await h.app.orchestrator.operatorAction(
      { type: "abandon", runId: run.id, confirm: true },
      operator,
    );

    expect(abandonPosts(h)).toHaveLength(1);
    expect({ repo: treeState(repo), worktree: treeState(worktree) }).toEqual(before);
    const [stamp] = readdirSync(join(data, "recovery", run.id));
    const dir = join(data, "recovery", run.id, stamp ?? "");
    for (const f of ["uncommitted.patch", "unpushed.bundle", "run.json", "manifest.json"])
      expect(existsSync(join(dir, f)), f).toBe(true);
    expect(readFileSync(join(dir, "artifacts/review/report.md"), "utf8")).toBe("R1-R5 findings\n");
    expect(JSON.parse(readFileSync(join(dir, "run.json"), "utf8"))).toMatchObject({
      id: run.id,
      status: "running",
      owner_observation: "unreachable",
    });
    const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as {
      files: { path: string; sha256: string }[];
    };
    expect(manifest.files.map((f) => f.path).sort()).toEqual([
      "artifacts/review/report.md",
      "run.json",
      "uncommitted.patch",
      "unpushed.bundle",
      "untracked/notes/new.txt",
    ]);
    for (const f of manifest.files) {
      expect(createHash("sha256").update(readFileSync(join(dir, f.path))).digest("hex")).toBe(
        f.sha256,
      );
      expect(statSync(join(dir, f.path)).mode & 0o777, f.path).toBe(0o600);
    }
    for (const d of [join(data, "recovery"), dir, join(dir, "untracked"), join(dir, "artifacts")])
      expect(statSync(d).mode & 0o777, d).toBe(0o700);

    const restored = join(root, "restored");
    restoreFromBackup(origin, dir, restored);
    expect(workContent(restored)).toEqual(content);
  });

  test("abandon without a backup is refused", async () => {
    const { config } = recoveryConfig();
    const h = harness({ config });
    const { run } = await launched(h);
    run.working_path = "/elsewhere/worktrees/task";
    run.owner_observation = "unreachable";
    await h.app.orchestrator.tick();
    await expect(
      h.app.orchestrator.operatorAction(
        { type: "abandon", runId: run.id, confirm: true },
        operator,
      ),
    ).rejects.toThrow(/Mission Control abandons only after a backup/);
    expect(abandonPosts(h)).toEqual([]);
  });
});
