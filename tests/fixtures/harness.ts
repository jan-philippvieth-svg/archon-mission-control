// Wires Mission Control to the mock Archon and mock GitHub with simulated host metrics.

import { createMockArchon, type MockArchon } from "../../mocks/archon.ts";
import { createMockGitHub, fetchInto } from "../../mocks/github.ts";
import { createApp } from "../../src/app.ts";
import { parseConfig } from "../../src/config/load.ts";
import type { HostSample } from "../../src/health/reader.ts";
import { openMemoryDatabase } from "../../src/store/db.ts";

export function simulatedSample(at: number, overrides: Partial<HostSample> = {}): HostSample {
  return {
    at: new Date(at).toISOString(),
    tasks: {
      current: 300,
      max: 8192,
      source: "simulated",
      scope: "archon-cgroup",
      maxScope: "archon-cgroup",
    },
    hostTasks: { current: 900, max: 4_194_304, source: "simulated" },
    processes: { scope: "host", total: 120, zombies: 0, zombieGroups: [], zombieParentIsPid1: 0 },
    pid1: { comm: "tini", knownInit: true },
    memory: {
      usedMiB: 4096,
      limitMiB: 16384,
      availableMiB: 12288,
      source: "simulated",
      scope: "host",
    },
    cpu: { cores: 8, coresScope: "host", load1: 1 },
    disks: [{ path: "/data", freeMiB: 50_000, totalMiB: 100_000 }],
    errors: [],
    ...overrides,
  };
}

export const SYNTHETIC_PROJECTS = [
  {
    codebaseId: "cb-demo-api",
    name: "demo-api",
    repo: "demo-org/demo-api",
    realm: "private",
    priority: 60,
    workflow: "demo-implement",
  },
  {
    codebaseId: "cb-demo-web",
    name: "demo-web",
    repo: "demo-org/demo-web",
    realm: "business",
    priority: 50,
    workflow: "demo-implement",
  },
  {
    codebaseId: "cb-demo-docs",
    name: "demo-docs",
    repo: "demo-org/demo-docs",
    realm: "private",
    priority: 40,
    workflow: "demo-implement",
  },
];

export interface Harness {
  app: ReturnType<typeof createApp>;
  archon: MockArchon;
  github: ReturnType<typeof createMockGitHub>;
  advance(ms: number): void;
  now: () => number;
  archonPosts: () => MockArchon["actions"];
}

export function harness(
  options: {
    config?: Record<string, unknown>;
    sample?: (at: number) => HostSample;
    archonVersion?: string;
    writeToken?: boolean;
    /** Restart Mission Control on an earlier harness's database, Archon, GitHub and clock. */
    restartOf?: Harness;
  } = {},
): Harness {
  const previous = options.restartOf;
  let now = Date.parse("2026-06-01T10:00:00.000Z");
  const clock = previous?.now ?? (() => now);
  const archon =
    previous?.archon ?? createMockArchon({ now: clock, version: options.archonVersion });
  const github = previous?.github ?? createMockGitHub(clock);
  const config = parseConfig({
    dataDir: "./data",
    access: { readOnly: false },
    projects: SYNTHETIC_PROJECTS,
    ...options.config,
    // Every synthetic project has runs Archon started without Mission Control; holding on them
    // would keep every other test from launching.
    orchestrator: {
      holdForeignLaunches: false,
      ...(options.config?.orchestrator as Record<string, unknown> | undefined),
    },
    // Tests that do not exercise quota leave it unconfigured and still expect autonomous launches.
    quota: {
      holdUntilConfigured: false,
      ...(options.config?.quota as Record<string, unknown> | undefined),
    },
  });
  const app = createApp({
    config,
    secrets: {
      githubReadToken: "synthetic-read-token",
      ...(options.writeToken ? { githubWriteToken: "synthetic-write-token" } : {}),
    },
    db: previous?.app.db ?? openMemoryDatabase(),
    clock,
    fetchArchon: fetchInto(archon.app),
    fetchGitHub: fetchInto(github.app),
    sampleHost: () => (options.sample ?? simulatedSample)(clock()),
    instanceId: "test-instance",
  });
  return {
    app,
    archon,
    github,
    advance:
      previous?.advance ??
      ((ms: number) => {
        now += ms;
      }),
    now: clock,
    archonPosts: () => archon.actions.filter((a) => a.method === "POST"),
  };
}
