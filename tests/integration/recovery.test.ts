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
import { ArchonError } from "../../src/archon/client.ts";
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
    expect(ownerDied(h, run.id)?.why).toContain("Recover run backs up the run completely");
    // No item launched this one, so nothing adopts it and Recover is not offered.
    expect(ownerDied(h, "run-docs-0005")?.why).toContain(
      "nothing adopts its branch: Abandon run backs it up completely",
    );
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
    const hash = createHash("sha256")
      .update(readFileSync(join(dir, "manifest.json")))
      .digest("hex");
    const shown = `${dir} (manifest.json sha256 ${hash}; 1 files not copied, listed in manifest.json)`;
    expect(result).toBe(`abandon sent for run ${run.id}; backed up to ${shown}`);
    const abandon = recentAudit(h.app.db).find(
      (e) => e.action === "archon.abandon" && e.outcome === "ok",
    );
    expect(JSON.parse(abandon?.detail ?? "{}")).toMatchObject({ backup: dir, backupSkipped: 1 });
    const page = await (await createServer(h.app).request("/decisions")).text();
    expect(page).toContain(`[backup] ${shown}`);
  });

  test("an abandon whose outcome stayed unknown frees its key once Archon still reports the run running", async () => {
    const { config, workspaces } = recoveryConfig();
    const h = harness({ config });
    const { run } = await launched(h);
    run.working_path = linkedWorktree(workspaces).worktree;
    run.owner_observation = "unreachable";
    await h.app.orchestrator.tick();
    const abandon = h.app.archon.abandon.bind(h.app.archon);
    h.app.archon.abandon = () => Promise.reject(new Error("the request timed out"));
    const act = () =>
      h.app.orchestrator.operatorAction(
        { type: "abandon", runId: run.id, confirm: true },
        operator,
      );
    await expect(act()).rejects.toThrow("the request timed out");
    h.app.archon.abandon = abandon;
    expect(await act()).toStartWith(`abandon sent for run ${run.id}`);
    expect(abandonPosts(h)).toHaveLength(1);
    expect(
      intents(h.app.db, { runId: run.id })
        .filter((i) => i.kind === "abandon")
        .map((i) => i.outcome),
    ).toEqual(["done", "lost"]);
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

  test("an emergency stop cancels every run, also after one whose backups cannot be read", async () => {
    const { config, data } = recoveryConfig();
    const h = harness({ config });
    const { run: first } = await launched(h);
    const { run: second } = await launched(h);
    mkdirSync(join(data, "recovery"), { recursive: true });
    writeFileSync(join(data, "recovery", first.id), "");
    setEmergencyStop(h.app.db, true, "drill", operator, h.now());
    const result = await h.app.orchestrator.operatorAction(
      { type: "cancelLaunchedRuns", confirm: true },
      operator,
    );
    expect(result).toContain(`${first.id}: cancelled (not backed up:`);
    expect(result).toContain(`${second.id}: cancelled`);
    expect(
      h
        .archonPosts()
        .filter((p) => p.path.endsWith("/cancel"))
        .map((p) => p.path),
    ).toEqual(
      expect.arrayContaining([
        `/api/workflows/runs/${first.id}/cancel`,
        `/api/workflows/runs/${second.id}/cancel`,
      ]),
    );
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
    expect(result).toContain(`backed up to ${join(data, "recovery", run.id)}`);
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
      expect(
        createHash("sha256")
          .update(readFileSync(join(dir, f.path)))
          .digest("hex"),
      ).toBe(f.sha256);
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

const recoveryLog = (h: Harness) =>
  recentAudit(h.app.db, 200, { prefix: "recovery." }).map((e) => ({
    action: e.action,
    target: e.target,
    outcome: e.outcome,
    actorKind: e.actor_kind,
    detail: JSON.parse(e.detail) as Record<string, unknown>,
  }));

/** A run whose foreground continuation was killed: Archon marks it failed, its worktree stays. */
async function killedContinuation(h: Harness, workspaces: string) {
  const { itemId, run } = await launched(h);
  const { worktree } = linkedWorktree(workspaces);
  run.working_path = worktree;
  run.status = "failed";
  run.outcome = "failed";
  run.owner_observation = null;
  run.completed_at = new Date(h.now()).toISOString();
  run.nodes = [
    { node_id: "plan", state: "completed" },
    { node_id: "implement", state: "failed", error: "continuation process killed" },
  ];
  await h.app.orchestrator.tick();
  expect(h.app.queue.item(itemId).state).toBe("needs_decision");
  return { itemId, run, worktree };
}

const resumePosts = (h: Harness) => h.archonPosts().filter((p) => p.path.endsWith("/resume"));

describe("run classes and the controlled recovery", () => {
  test("a paused run with an open attention item is waiting: no owner-died decision, no backup, no abandon, and Recover refuses it", async () => {
    const { config, data, workspaces } = recoveryConfig(true);
    const h = harness({ config });
    const { run } = await launched(h);
    run.working_path = linkedWorktree(workspaces).worktree;
    run.status = "paused";
    run.owner_observation = "unreachable";
    const { run: limited } = await launched(h);
    limited.owner_observation = "unreachable";
    h.archon.usageLimits.push({ runId: limited.id, workflow: limited.workflow_name });
    for (let i = 0; i < 3; i++) {
      await h.app.orchestrator.tick();
      h.advance(20 * 60_000);
    }
    expect(ownerDied(h, run.id)).toBeUndefined();
    expect(ownerDied(h, limited.id)).toBeUndefined();
    expect(abandonPosts(h)).toEqual([]);
    expect(existsSync(join(data, "recovery"))).toBe(false);

    await expect(
      h.app.orchestrator.operatorAction(
        { type: "recover", runId: run.id, confirm: true },
        operator,
      ),
    ).rejects.toThrow(
      `run ${run.id} is waiting (status paused; attention item awaiting_response at plan); only an orphaned, failed or cancelled run is recovered`,
    );
    expect(h.archonPosts().filter((p) => p.path.includes(run.id))).toEqual([]);
    expect(recoveryLog(h)[0]).toMatchObject({
      action: "recovery.recover",
      target: run.id,
      outcome: "refused",
      actorKind: "operator",
      detail: { class: "waiting" },
    });
  });

  test("a long-running run with a live owner and old activity is silent-but-alive: a warning, never an owner-died recovery", async () => {
    const { config, data } = recoveryConfig(true);
    const h = harness({ config });
    const { run } = await launched(h);
    run.owner_observation = "reachable";
    run.last_activity_at = new Date(h.now()).toISOString();
    h.advance(3 * 60 * 60_000);
    await h.app.orchestrator.tick();
    h.advance(20 * 60_000);
    await h.app.orchestrator.tick();

    const warning = listDecisions(h.app.db).find(
      (d) => d.category === "recovery" && d.runId === run.id,
    );
    expect(warning?.why).toContain("This is a warning only; Mission Control does not act on it.");
    expect(warning?.evidence.find((e) => e.label === "class silent-but-alive")).toBeDefined();
    expect(ownerDied(h, run.id)).toBeUndefined();
    expect(abandonPosts(h)).toEqual([]);
    expect(existsSync(join(data, "recovery"))).toBe(false);
    await expect(
      h.app.orchestrator.operatorAction(
        { type: "recover", runId: run.id, confirm: true },
        operator,
      ),
    ).rejects.toThrow(`run ${run.id} is silent-but-alive`);
  });

  test("a killed foreground continuation is resumable: Recover backs it up completely, then resumes it once", async () => {
    const { config, data, workspaces } = recoveryConfig();
    const h = harness({ config });
    const { itemId, run } = await killedContinuation(h, workspaces);

    const result = await h.app.orchestrator.operatorAction(
      { type: "recover", runId: run.id, confirm: true },
      operator,
    );
    expect(result).toStartWith(
      `resume sent for run ${run.id} after a complete backup to ${join(data, "recovery", run.id)}`,
    );
    expect(resumePosts(h).map((p) => p.path)).toEqual([`/api/workflows/runs/${run.id}/resume`]);
    expect(h.app.queue.item(itemId)).toMatchObject({ state: "active", currentRunId: run.id });
    const [entry] = recoveryLog(h);
    expect(entry).toMatchObject({
      action: "recovery.resume",
      target: run.id,
      outcome: "ok",
      actorKind: "operator",
      detail: {
        class: "ended",
        verdict: "resumable",
        reasons: expect.arrayContaining(["resume skips the completed nodes plan"]),
      },
    });
    const dir = String(entry?.detail.backup);
    expect(entry?.detail.manifestSha256).toBe(
      createHash("sha256")
        .update(readFileSync(join(dir, "manifest.json")))
        .digest("hex"),
    );
    expect(JSON.parse(readFileSync(join(dir, "run.json"), "utf8"))).toMatchObject({
      status: "failed",
      nodes: [
        { node_id: "plan", state: "completed" },
        { node_id: "implement", state: "failed" },
      ],
    });
  });

  test("a second resume of the same failure, by Recover and then the operator's Resume, sends nothing", async () => {
    const { config, workspaces } = recoveryConfig();
    const h = harness({ config });
    const { run } = await killedContinuation(h, workspaces);
    const failedAt = run.completed_at;
    await h.app.orchestrator.operatorAction(
      { type: "recover", runId: run.id, confirm: true },
      operator,
    );
    await expect(
      h.app.orchestrator.operatorAction({ type: "resume", runId: run.id }, operator),
    ).rejects.toThrow(`run ${run.id} is running; Archon resumes only failed runs`);
    // Archon has not yet shown the accepted resume; only its activity time moved.
    run.status = "failed";
    run.completed_at = failedAt;
    await expect(
      h.app.orchestrator.operatorAction({ type: "resume", runId: run.id }, operator),
    ).rejects.toThrow(`resume:${run.id}:${failedAt} is already done`);
    expect(resumePosts(h)).toHaveLength(1);
  });

  test("a resume whose outcome stayed unknown frees its key once Archon still reports the same failure", async () => {
    const { config, workspaces } = recoveryConfig();
    const h = harness({ config });
    const { itemId, run } = await killedContinuation(h, workspaces);
    const resume = h.app.archon.resume.bind(h.app.archon);
    h.app.archon.resume = () => Promise.reject(new Error("the request timed out"));
    await expect(
      h.app.orchestrator.operatorAction({ type: "resume", runId: run.id }, operator),
    ).rejects.toThrow("the request timed out");
    const [timedOut] = intents(h.app.db, { runId: run.id }).filter((i) => i.kind === "resume");
    expect(timedOut?.outcome).toBe("unknown");

    h.app.archon.resume = resume;
    const result = await h.app.orchestrator.operatorAction(
      { type: "recover", runId: run.id, confirm: true },
      operator,
    );
    expect(result).toStartWith(`resume sent for run ${run.id}`);
    expect(resumePosts(h)).toHaveLength(1);
    expect(intents(h.app.db, { runId: run.id }).find((i) => i.id === timedOut?.id)).toMatchObject({
      outcome: "lost",
      result: {
        error: "the request timed out",
        released: expect.stringContaining("the resume did not take effect"),
      },
    });
    expect(h.app.queue.item(itemId).state).toBe("active");
  });

  test("a failed backup refuses Recover, Resume and the adopting launch, and nothing is sent", async () => {
    const { config, data, workspaces } = recoveryConfig();
    const h = harness({ config });
    const { itemId, run } = await killedContinuation(h, workspaces);
    // A data volume the backup cannot write to.
    mkdirSync(data, { recursive: true });
    writeFileSync(join(data, "recovery"), "");

    await expect(
      h.app.orchestrator.operatorAction(
        { type: "recover", runId: run.id, confirm: true },
        operator,
      ),
    ).rejects.toThrow(
      /^no backup possible: .*Mission Control resumes a run only after a complete backup$/s,
    );
    await expect(
      h.app.orchestrator.operatorAction({ type: "resume", runId: run.id }, operator),
    ).rejects.toThrow(
      /^no backup possible: .*Mission Control resumes a run only after a complete backup$/s,
    );
    expect(resumePosts(h)).toEqual([]);
    expect(recoveryLog(h).slice(0, 2)).toEqual([
      expect.objectContaining({ action: "recovery.resume", outcome: "refused" }),
      expect.objectContaining({ action: "recovery.resume", outcome: "refused" }),
    ]);
    expect(h.app.queue.item(itemId).state).toBe("needs_decision");

    run.status = "cancelled";
    await expect(
      h.app.orchestrator.operatorAction(
        { type: "recover", runId: run.id, confirm: true },
        operator,
      ),
    ).rejects.toThrow(
      /^no backup possible: .*Mission Control recovers a run only after a complete backup$/s,
    );
    expect(h.app.queue.item(itemId).state).toBe("needs_decision");
    expect(recoveryLog(h)[0]).toMatchObject({
      action: "recovery.adopt",
      outcome: "refused",
      detail: { verdict: "adopt" },
    });

    await h.app.orchestrator.operatorAction({ type: "requeue", itemId }, operator);
    await expect(
      h.app.orchestrator.operatorAction({ type: "start", itemId }, operator),
    ).rejects.toThrow();
    expect(runPosts(h)).toHaveLength(1);
    expect(recoveryLog(h)[0]).toMatchObject({
      action: "recovery.adopt",
      target: run.id,
      outcome: "refused",
      detail: { reason: expect.stringContaining("adopts a run only after a complete backup") },
    });
    expect(
      listDecisions(h.app.db).find((d) => d.category === "launch" && d.itemId === itemId)?.why,
    ).toContain("no backup possible");
  });

  test("the Recovery page checks every failed run, and offers Recover only where a resume or an adopt can follow", async () => {
    const { config, workspaces } = recoveryConfig();
    const h = harness({ config });
    const { run } = await launched(h);
    const outside = {
      user_message: "started outside Mission Control",
      codebase_id: run.codebase_id,
    };
    h.archon.runs.push(
      {
        ...run,
        ...outside,
        id: "run-outside-failed",
        status: "failed",
        owner_observation: null,
        completed_at: new Date(h.now()).toISOString(),
        working_path: linkedWorktree(join(workspaces, "a")).worktree,
        nodes: [{ node_id: "plan", state: "completed" }],
      },
      {
        ...run,
        ...outside,
        id: "run-outside-orphaned",
        owner_observation: "unreachable",
        working_path: linkedWorktree(join(workspaces, "b")).worktree,
      },
    );
    await h.app.orchestrator.tick();

    const server = createServer(h.app);
    const page = await (await server.request("/recovery")).text();
    expect(page).toContain("Recover run-outside-failed");
    expect(page).toContain(
      "the run belongs to no Mission Control item, so no launch would adopt it; adopt it in Archon",
    );
    expect(page).not.toContain("Recover run-outside-orphaned");
    const decisions = await (await server.request("/decisions")).text();
    expect(decisions).toContain("run-outside-orphaned");
    expect(decisions).not.toContain('value="recover"');
  });

  test("a checkout Mission Control cannot read makes the resume check manual instead of failing the Recovery page", async () => {
    const { config, data, workspaces } = recoveryConfig();
    const h = harness({ config });
    const { run } = await killedContinuation(h, workspaces);
    mkdirSync(join(data, "recovery"), { recursive: true });
    writeFileSync(join(data, "recovery", run.id), "");

    const page = await createServer(h.app).request("/recovery");
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("the checkout could not be read");
    await expect(
      h.app.orchestrator.operatorAction(
        { type: "recover", runId: run.id, confirm: true },
        operator,
      ),
    ).rejects.toThrow(`run ${run.id} needs a manual recovery`);
    expect(recoveryLog(h)[0]).toMatchObject({
      action: "recovery.recover",
      outcome: "refused",
      detail: { verdict: "manual" },
    });
    expect(resumePosts(h)).toEqual([]);
  });

  test("Archon's 'already continuing in another process' is recorded as skipped, in flight, not as a failure", async () => {
    const { config, workspaces } = recoveryConfig();
    const h = harness({ config });
    const { itemId, run } = await killedContinuation(h, workspaces);
    h.app.archon.resume = () =>
      Promise.reject(
        new ArchonError(
          `POST /api/workflows/runs/${run.id}/resume → 409: Workflow run is already continuing in another process`,
          409,
          `/api/workflows/runs/${run.id}/resume`,
        ),
      );
    await expect(
      h.app.orchestrator.operatorAction(
        { type: "recover", runId: run.id, confirm: true },
        operator,
      ),
    ).rejects.toThrow(
      `skipped, in flight: run ${run.id} is already continuing in another process; nothing was started`,
    );
    expect(intents(h.app.db, { runId: run.id }).find((i) => i.kind === "resume")?.outcome).toBe(
      "skipped",
    );
    expect(recoveryLog(h)[0]).toMatchObject({ action: "recovery.resume", outcome: "refused" });
    expect(h.app.queue.item(itemId).state).toBe("needs_decision");
  });

  test("a recovery tick and a concurrent operator Recover abandon an orphaned run once, and a retried tick does not again", async () => {
    const { config, workspaces } = recoveryConfig(true);
    const h = harness({ config });
    const { itemId, run } = await launched(h);
    run.working_path = linkedWorktree(workspaces).worktree;
    run.owner_observation = "unreachable";
    await h.app.orchestrator.tick();
    h.advance(16 * 60_000);

    const [, recovered] = await Promise.allSettled([
      h.app.orchestrator.tick(),
      h.app.orchestrator.operatorAction(
        { type: "recover", runId: run.id, confirm: true },
        operator,
      ),
    ]);
    await h.app.orchestrator.tick();
    expect(abandonPosts(h)).toHaveLength(1);
    if (recovered.status === "rejected")
      expect(String(recovered.reason)).toMatch(/in flight|already done|is ended|abandon:/);

    await h.app.orchestrator.tick();
    expect(runPosts(h).at(-1)?.body).toMatchObject({ adopt_run_id: run.id });
    expect(h.app.queue.item(itemId).state).toBe("active");
    await expect(
      h.app.orchestrator.operatorAction(
        { type: "recover", runId: run.id, confirm: true },
        operator,
      ),
    ).rejects.toThrow();
    expect(
      runPosts(h).filter((p) => (p.body as { adopt_run_id?: string }).adopt_run_id),
    ).toHaveLength(1);
  });

  test("an orphaned run of an item: Recover backs it up, abandons it, and the item's next launch adopts it", async () => {
    const { config, workspaces } = recoveryConfig();
    const h = harness({ config });
    const { itemId, run } = await launched(h);
    run.working_path = linkedWorktree(workspaces).worktree;
    run.owner_observation = "unreachable";
    await h.app.orchestrator.tick();
    const result = await h.app.orchestrator.operatorAction(
      { type: "recover", runId: run.id, confirm: true },
      operator,
    );
    expect(result).toContain("abandoned; its item is released once Archon reports it cancelled");
    expect(recoveryLog(h)[0]).toMatchObject({
      action: "recovery.abandon",
      outcome: "ok",
      detail: { class: "orphaned", verdict: "adopt", reason: "recovery" },
    });
    await h.app.orchestrator.tick();
    expect(runPosts(h).at(-1)?.body).toMatchObject({ adopt_run_id: run.id });
    expect(h.app.queue.item(itemId).state).toBe("active");
  });

  test("an adopting launch Archon refuses is retried on the backup taken after the run ended, not a new one each tick", async () => {
    const { config, workspaces, data } = recoveryConfig();
    const h = harness({ config });
    const { itemId, run } = await launched(h);
    run.working_path = linkedWorktree(workspaces).worktree;
    run.owner_observation = "unreachable";
    await h.app.orchestrator.tick();
    await h.app.orchestrator.operatorAction(
      { type: "recover", runId: run.id, confirm: true },
      operator,
    );
    const path = "/api/workflows/demo/run";
    h.app.archon.launch = () =>
      Promise.reject(new ArchonError(`POST ${path} → 500: refused`, 500, path));
    for (let tick = 0; tick < 3; tick++) {
      h.advance(60_000);
      await h.app.orchestrator.tick();
    }
    expect(h.app.queue.item(itemId).state).toBe("queued");
    const adopts = recoveryLog(h).filter((e) => e.action === "recovery.adopt");
    expect(adopts).toHaveLength(3);
    expect(new Set(adopts.map((e) => e.detail.manifestSha256)).size).toBe(1);
    // The backup before the abandon, and one after the run ended.
    expect(readdirSync(join(data, "recovery", run.id))).toHaveLength(2);
  });

  test("an orphaned run whose checkout Mission Control cannot read needs a manual recovery", async () => {
    const { config } = recoveryConfig();
    const h = harness({ config });
    const { run } = await launched(h);
    run.working_path = "/elsewhere/worktrees/task";
    run.owner_observation = "unreachable";
    await h.app.orchestrator.tick();
    await expect(
      h.app.orchestrator.operatorAction(
        { type: "recover", runId: run.id, confirm: true },
        operator,
      ),
    ).rejects.toThrow(
      `run ${run.id} needs a manual recovery: status running; worktree unreadable; branch unknown; Mission Control cannot read the checkout; inspect it on the Archon host`,
    );
    expect(abandonPosts(h)).toEqual([]);
  });
});
