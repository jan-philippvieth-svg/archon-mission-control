import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMockArchon } from "../../mocks/archon.ts";
import { createMockGitHub, fetchInto } from "../../mocks/github.ts";
import { main } from "../../src/cli.ts";
import { parseConfig } from "../../src/config/load.ts";
import { type HostSample, readHostSample } from "../../src/health/reader.ts";
import {
  exitCodeFor,
  formatHuman,
  guardedFetch,
  runValidate,
} from "../../src/validate/validate.ts";
import { SYNTHETIC_PROJECTS, simulatedSample } from "../fixtures/harness.ts";
import { buildHost } from "../fixtures/proc-tree.ts";

const SECRETS = {
  githubReadToken: "synthetic-validate-read-token",
  githubWriteToken: "synthetic-validate-write-token",
  archonAuthValue: "synthetic-validate-archon-identity",
};
const NOW = Date.parse("2026-06-01T10:00:00.000Z");
// A data directory that never exists: validate must not create it.
const DATA_DIR = join(import.meta.dir, "../../.amc-tmp/validate-never-created");

function validate(
  options: {
    version?: string;
    missing?: string[];
    config?: Record<string, unknown>;
    sampleHost?: () => HostSample;
  } = {},
  fetchArchon?: typeof fetch,
) {
  const archon = createMockArchon({ now: () => NOW, ...options });
  const github = createMockGitHub(() => NOW);
  return runValidate({
    config: parseConfig({
      dataDir: DATA_DIR,
      archon: { auth: "header", authHeader: "x-synthetic-user" },
      projects: SYNTHETIC_PROJECTS,
      ...options.config,
    }),
    secrets: SECRETS,
    fetchArchon: fetchArchon ?? fetchInto(archon.app),
    fetchGitHub: fetchInto(github.app),
    sampleHost: options.sampleHost ?? (() => simulatedSample(NOW)),
    now: () => NOW,
  });
}

const statusOf = (report: Awaited<ReturnType<typeof validate>>, id: string) =>
  report.checks.find((c) => c.id === id)?.status;

describe("validate", () => {
  test("a tested Archon passes and its inventory, extensions included, is listed", async () => {
    const report = await validate();
    expect(report.checks.filter((c) => c.status !== "pass")).toEqual([
      expect.objectContaining({ id: "mission-control.state", status: "warn" }),
    ]);
    expect(report.status).toBe("warn");
    expect(exitCodeFor(report)).toBe(0);
    expect(report.archon.version).toBe("0.13.2");
    expect(report.archon.codebases.map((c) => c.id)).toContain("cb-demo-api");
    expect(report.archon.workflows.installed).toEqual(["demo-extension-workflow"]);
    expect(report.archon.workflows.project).toEqual(["demo-implement"]);
    expect(report.archon.providers).toContainEqual({
      id: "demo-extension-provider",
      builtIn: false,
    });
    expect(report.archon.runCounts?.failed).toBeGreaterThan(0);
    expect(formatHuman(report)).toContain("[PASS] archon.version: Archon 0.13.2 is tested");
    expect(existsSync(DATA_DIR)).toBe(false);
  });

  test("the Archon cgroup is reported stable as a slice, fragile as a container scope, failing when gone", async () => {
    const tree = buildHost({
      processes: [{ pid: 1, comm: "systemd" }],
      cgroups: {
        "archon.slice": { pidsCurrent: 900, pidsMax: "max" },
        "archon.slice/docker-a1.scope": { pidsCurrent: 900, pidsMax: 4096 },
        "system.slice/docker-b2.scope": { pidsCurrent: 300, pidsMax: 2048 },
      },
    });
    const cgroupCheck = async (cgroupPath?: string) =>
      (await validate({ config: { health: { ...tree, cgroupPath } } })).checks.find(
        (c) => c.id === "host.cgroup",
      );

    const unset = await cgroupCheck();
    expect(unset?.status).toBe("pass");
    expect(unset?.summary).toContain("Mission Control's own");

    const slice = await cgroupCheck("archon.slice");
    expect(slice?.status).toBe("pass");
    expect(slice?.summary).toContain("is a slice and keeps its path");
    expect(slice?.summary).toContain("archon.slice/docker-a1.scope");

    const scope = await cgroupCheck("system.slice/docker-b2.scope");
    expect(scope?.status).toBe("warn");
    expect(scope?.summary).toContain("is fragile");
    expect(scope?.details.join()).toContain("cgroup_parent: archon.slice");

    const gone = await validate({
      config: { health: { ...tree, cgroupPath: "system.slice/docker-gone.scope" } },
    });
    expect(statusOf(gone, "host.cgroup")).toBe("fail");
    expect(exitCodeFor(gone)).toBe(1);
  });

  test("host health names whose limit the task count is measured against", async () => {
    const healthSummary = async (pidsMax: number | "max") => {
      const tree = buildHost({
        processes: [{ pid: 1, comm: "tini" }],
        cgroups: { "archon.slice": { pidsCurrent: 300, pidsMax } },
      });
      mkdirSync(join(tree.procRoot, "sys/kernel"), { recursive: true });
      writeFileSync(join(tree.procRoot, "sys/kernel/pid_max"), "4194304\n");
      const health = { ...tree, cgroupPath: "archon.slice" };
      const report = await validate({
        config: { health },
        sampleHost: () => readHostSample({ ...health, diskPaths: [], now: () => NOW }),
      });
      return report.checks.find((c) => c.id === "host.health")?.summary;
    };
    expect(await healthSummary(4096)).toContain(
      "tasks 300 (Archon cgroup pids.current) / 4096 (Archon cgroup pids.max)",
    );
    expect(await healthSummary("max")).toContain(
      "tasks 300 (Archon cgroup pids.current) / 4194304 (host kernel pid_max)",
    );
  });

  test("included usage that autonomy could exceed, or a missing official source, is a warning", async () => {
    const window = {
      id: "five-hour",
      label: "5-hour window",
      provider: "claude",
      durationHours: 5,
    };
    const checkOf = async (id: string, config: Record<string, unknown>) =>
      (await validate({ config })).checks.find((c) => c.id === id);
    expect((await checkOf("config", {}))?.details.join()).not.toContain("included usage");
    const gaps = await checkOf("config", { access: { readOnly: false } });
    expect(gaps?.status).toBe("warn");
    expect(gaps?.details).toContain(
      "quota: autonomous launches hold until included usage is configured: quota.windows is empty, so no AI subscription window is measured; quota.githubActions.enforce is off, so GitHub Actions minutes are not checked",
    );
    expect(await checkOf("quota.official", {})).toMatchObject({ status: "pass" });
    const official = {
      ...window,
      official: {
        kind: "claude-code-statusline",
        file: "/nonexistent/status.json",
        window: "five_hour",
      },
    };
    expect(await checkOf("quota.official", { quota: { windows: [official] } })).toMatchObject({
      status: "warn",
      summary: "an official quota source is missing",
      details: [expect.stringContaining("/nonexistent/status.json does not exist")],
    });
  });

  test("an untested version is reported read-only; a missing action is named", async () => {
    const untested = await validate({ version: "0.99.0" });
    const version = untested.checks.find((c) => c.id === "archon.version");
    expect(version?.status).toBe("warn");
    expect(version?.summary).toContain("runs read-only until an operator acknowledges it");

    const missing = await validate({ missing: ["launch"] });
    const ops = missing.checks.find((c) => c.id === "archon.operations");
    expect(ops?.status).toBe("warn");
    expect(ops?.details.join()).toContain(
      "launch (POST /api/workflows/{name}/run): action disabled",
    );
  });

  test("the contract check parses every read and names a select gate whose options read as none", async () => {
    const passing = await validate();
    expect(passing.checks.find((c) => c.id === "archon.contract")).toEqual({
      id: "archon.contract",
      status: "pass",
      summary:
        "parsed health, openapi, codebases, workflows, providers, dashboardRuns, runDetail, artifacts, attention",
      details: [],
    });

    const gate = {
      kind: "attention",
      runId: "run-synthetic-gate",
      workflow: "demo-implement",
      occurrence: "occ-synthetic",
      form: "select",
      options: [{ label: "an option without an id" }],
    };
    const archon = createMockArchon({ now: () => NOW });
    const inner = fetchInto(archon.app);
    const withGate = (async (input: RequestInfo | URL, init?: RequestInit) =>
      String(input).includes("/api/runs/attention")
        ? Response.json({ runs: [], items: [gate] })
        : inner(input, init)) as typeof fetch;
    const failing = await validate({}, withGate);
    const contract = failing.checks.find((c) => c.id === "archon.contract");
    expect(contract?.status).toBe("fail");
    expect(contract?.details).toEqual([
      "attention: run run-synthetic-gate waits at a select gate (occurrence occ-synthetic) whose options read as none, so Mission Control offers no choices and never answers it",
    ]);
    expect(exitCodeFor(failing)).toBe(1);

    const missing = await validate({ missing: ["answer"] });
    expect(missing.checks.find((c) => c.id === "archon.contract")).toMatchObject({
      status: "warn",
      details: ["POST /api/workflows/runs/{runId}/answer: missing from Archon's OpenAPI document"],
    });
  });

  test("an unreachable Archon fails with exit code 1", async () => {
    const report = await validate({}, (async () => {
      throw new Error("connection refused");
    }) as unknown as typeof fetch);
    expect(statusOf(report, "archon.reachable")).toBe("fail");
    expect(report.status).toBe("fail");
    expect(exitCodeFor(report)).toBe(1);
  });

  test("without projects, the warning points at the list only when there is one", async () => {
    const summary = async (fetchArchon?: typeof fetch) =>
      (await validate({ config: { projects: [] } }, fetchArchon)).checks.find(
        (c) => c.id === "projects",
      )?.summary;
    expect(await summary()).toContain("see 'Archon codebases not configured yet' below");
    expect(
      await summary((async () => {
        throw new Error("connection refused");
      }) as unknown as typeof fetch),
    ).toBe("no projects configured; once Archon can be read, validate lists its codebases to add");
  });

  test("a project Archon does not know fails", async () => {
    const report = await validate({
      config: {
        projects: [{ ...SYNTHETIC_PROJECTS[0], codebaseId: "cb-unknown", workflow: "nope" }],
      },
    });
    const projects = report.checks.find((c) => c.id === "projects");
    expect(projects?.status).toBe("fail");
    expect(projects?.details).toEqual([
      "demo-api: Archon has no codebase cb-unknown",
      "demo-api: Archon has no workflow nope",
    ]);
    expect(report.suggestedProjects.map((p) => p.codebaseId)).toContain("cb-demo-api");
  });

  test("a classic token with write scopes is flagged", async () => {
    const github = createMockGitHub(() => NOW);
    const inner = fetchInto(github.app);
    const report = await runValidate({
      config: parseConfig({ dataDir: DATA_DIR }),
      secrets: { githubReadToken: SECRETS.githubReadToken },
      fetchArchon: fetchInto(createMockArchon({ now: () => NOW }).app),
      fetchGitHub: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const res = await inner(input, init);
        const headers = new Headers(res.headers);
        headers.set("x-oauth-scopes", "read:org, repo");
        return new Response(res.body, { status: res.status, headers });
      }) as typeof fetch,
      sampleHost: () => simulatedSample(NOW),
      now: () => NOW,
    });
    const token = report.checks.find((c) => c.id === "github.token");
    expect(token?.status).toBe("warn");
    expect(token?.summary).toContain("write scopes (repo)");
  });

  test("the guarded fetch refuses writes before they reach the network", async () => {
    let called = false;
    const guarded = guardedFetch((async () => {
      called = true;
      return new Response("{}");
    }) as unknown as typeof fetch);
    await expect(
      guarded("http://user:pass@archon.invalid/api/conversations", { method: "POST" }),
    ).rejects.toThrow(
      "validate is read-only: refused POST http://archon.invalid/api/conversations",
    );
    expect(called).toBe(false);
  });

  test("no credential appears in the report", async () => {
    const report = await validate();
    const text = `${JSON.stringify(report)}\n${formatHuman(report)}`;
    for (const secret of Object.values(SECRETS)) expect(text).not.toContain(secret);
    expect(report.github).toMatchObject({ readToken: "set", writeToken: "set" });
  });

  test("the CLI writes only the --out file and prints JSON", async () => {
    const dir = mkdtempSync(join(tmpdir(), "amc-validate-"));
    const configFile = join(dir, "config.json");
    writeFileSync(configFile, JSON.stringify({ dataDir: DATA_DIR }));
    const out = join(dir, "report.json");
    let printed = "";
    const code = await main(["validate", "--json", "--out", out], {
      env: { AMC_CONFIG: configFile },
      stdout: (text) => {
        printed += String(text);
        return undefined;
      },
      stderr: () => {},
      stdin: async () => new Uint8Array(),
      validate: {
        fetchArchon: fetchInto(createMockArchon({ now: () => NOW }).app),
        sampleHost: () => simulatedSample(NOW),
        now: () => NOW,
      },
    });
    expect(code).toBe(0);
    expect(JSON.parse(printed).status).toBe("warn");
    expect(readdirSync(dir).sort()).toEqual(["config.json", "report.json"]);
    expect(existsSync(DATA_DIR)).toBe(false);
  });

  test("an invalid configuration exits 2 with the reason", async () => {
    const dir = mkdtempSync(join(tmpdir(), "amc-validate-"));
    const configFile = join(dir, "config.json");
    writeFileSync(configFile, JSON.stringify({ orchestrator: { timezone: "Mars/Olympus" } }));
    let errors = "";
    const code = await main(["validate"], {
      env: { AMC_CONFIG: configFile },
      stdout: () => undefined,
      stderr: (text) => {
        errors += text;
      },
      stdin: async () => new Uint8Array(),
    });
    expect(code).toBe(2);
    expect(errors).toContain("orchestrator.timezone");
  });
});
