// Builds synthetic /proc and cgroup trees so health tests never read the real host.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface SyntheticProcess {
  pid: number;
  comm: string;
  state?: string;
  ppid?: number;
  /** Seconds after boot. */
  startedAfterBoot?: number;
}

export interface SyntheticHost {
  btime?: number;
  processes: SyntheticProcess[];
  pidsCurrent?: number | null;
  pidsMax?: number | "max" | null;
  memoryCurrentMiB?: number;
  memoryMax?: number | "max";
  cpuMax?: string;
  cores?: number;
  load1?: number;
  /** Cgroups below the root, by path relative to it, with their PID counters and optional memory and CPU quota. */
  cgroups?: Record<
    string,
    {
      pidsCurrent: number;
      pidsMax: number | "max";
      memoryCurrentMiB?: number;
      memoryMaxMiB?: number;
      cpuMax?: string;
    }
  >;
  /** This process's PID in each namespace from the /proc's own down; more than one means a host /proc. */
  nsPids?: number[];
}

export function buildHost(host: SyntheticHost): { procRoot: string; cgroupRoot: string } {
  const root = mkdtempSync(join(tmpdir(), "amc-host-"));
  const procRoot = join(root, "proc");
  const cgroupRoot = join(root, "cgroup");
  mkdirSync(join(procRoot, "self"), { recursive: true });
  mkdirSync(cgroupRoot, { recursive: true });
  writeFileSync(join(procRoot, "self/cgroup"), "0::/\n");
  writeFileSync(join(procRoot, "stat"), `cpu  1 2 3\nbtime ${host.btime ?? 1_700_000_000}\n`);
  writeFileSync(
    join(procRoot, "meminfo"),
    "MemTotal:       8388608 kB\nMemFree:         1048576 kB\nMemAvailable:    4194304 kB\n",
  );
  writeFileSync(
    join(procRoot, "cpuinfo"),
    Array.from({ length: host.cores ?? 4 }, (_, i) => `processor\t: ${i}\n`).join("\n"),
  );
  writeFileSync(join(procRoot, "loadavg"), `${host.load1 ?? 0.5} 0.4 0.3 1/100 999\n`);
  for (const p of host.processes) {
    const dir = join(procRoot, String(p.pid));
    mkdirSync(dir, { recursive: true });
    const ticks = Math.round((p.startedAfterBoot ?? 0) * 100);
    const rest = Array.from({ length: 30 }, (_, i) => (i === 17 ? String(ticks) : "0"));
    writeFileSync(
      join(dir, "stat"),
      `${p.pid} (${p.comm}) ${p.state ?? "S"} ${p.ppid ?? 0} ${rest.join(" ")}\n`,
    );
    writeFileSync(join(dir, "comm"), `${p.comm}\n`);
  }
  if (host.pidsCurrent !== null)
    writeFileSync(join(cgroupRoot, "pids.current"), `${host.pidsCurrent ?? 50}\n`);
  if (host.pidsMax !== null)
    writeFileSync(join(cgroupRoot, "pids.max"), `${host.pidsMax ?? 4096}\n`);
  writeFileSync(
    join(cgroupRoot, "memory.current"),
    `${(host.memoryCurrentMiB ?? 1024) * 1048576}\n`,
  );
  writeFileSync(
    join(cgroupRoot, "memory.max"),
    `${host.memoryMax === undefined ? 8192 * 1048576 : host.memoryMax}\n`,
  );
  writeFileSync(join(cgroupRoot, "cpu.max"), `${host.cpuMax ?? "max 100000"}\n`);
  for (const [path, c] of Object.entries(host.cgroups ?? {})) {
    const dir = join(cgroupRoot, path);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "pids.current"), `${c.pidsCurrent}\n`);
    writeFileSync(join(dir, "pids.max"), `${c.pidsMax}\n`);
    if (c.memoryCurrentMiB !== undefined)
      writeFileSync(join(dir, "memory.current"), `${c.memoryCurrentMiB * 1048576}\n`);
    if (c.memoryMaxMiB !== undefined)
      writeFileSync(join(dir, "memory.max"), `${c.memoryMaxMiB * 1048576}\n`);
    if (c.cpuMax !== undefined) writeFileSync(join(dir, "cpu.max"), `${c.cpuMax}\n`);
  }
  writeFileSync(
    join(procRoot, "self/status"),
    `Name:\tbun\nNSpid:\t${(host.nsPids ?? [7]).join("\t")}\n`,
  );
  return { procRoot, cgroupRoot };
}
