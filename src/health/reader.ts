import { existsSync, readdirSync, readFileSync, statfsSync } from "node:fs";
import { join } from "node:path";

/** Linux reports process start times in clock ticks; USER_HZ is 100 on every mainstream architecture. */
const CLOCK_TICKS_PER_SECOND = 100;

const KNOWN_INITS = new Set([
  "tini",
  "docker-init",
  "dumb-init",
  "s6-svscan",
  "systemd",
  "catatonit",
  "init",
  "runit",
  "openrc-init",
]);

export interface ProcStat {
  pid: number;
  comm: string;
  state: string;
  ppid: number;
  startTicks: number;
}

export interface ZombieGroup {
  comm: string;
  count: number;
  oldestAgeSeconds: number | null;
  parents: number[];
}

export interface DiskSample {
  path: string;
  freeMiB: number;
  totalMiB: number;
}

export interface HostSample {
  at: string;
  /** cgroup `pids.current` counts tasks (threads), so it exceeds the process count. */
  tasks: { current: number | null; max: number | null; source: string };
  processes: {
    total: number;
    zombies: number;
    zombieGroups: ZombieGroup[];
    zombieParentIsPid1: number;
  };
  pid1: { comm: string | null; knownInit: boolean };
  memory: {
    usedMiB: number | null;
    limitMiB: number | null;
    availableMiB: number | null;
    source: string;
  };
  cpu: { cores: number | null; load1: number | null };
  disks: DiskSample[];
  errors: string[];
}

export function isKnownInit(comm: string | null): boolean {
  return comm !== null && KNOWN_INITS.has(comm.trim());
}

/** Parses `/proc/<pid>/stat`; the command name may contain spaces and parentheses, so fields start after the last `)`. */
export function parseProcStat(text: string): ProcStat | null {
  const open = text.indexOf("(");
  const close = text.lastIndexOf(")");
  if (open < 0 || close < open) return null;
  const fields = text
    .slice(close + 2)
    .trim()
    .split(/\s+/);
  const pid = Number(text.slice(0, open).trim());
  const state = fields[0];
  const ppid = Number(fields[1]);
  const startTicks = Number(fields[19]);
  if (!Number.isFinite(pid) || state === undefined || !Number.isFinite(ppid)) return null;
  return {
    pid,
    comm: text.slice(open + 1, close),
    state,
    ppid,
    startTicks: Number.isFinite(startTicks) ? startTicks : 0,
  };
}

/** `max` means unlimited and becomes null. */
export function parseLimit(text: string): number | null {
  const value = text.trim();
  if (value === "max" || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

export function parseCpuMax(text: string): number | null {
  const [quota, period] = text.trim().split(/\s+/);
  if (!quota || quota === "max" || !period) return null;
  const q = Number(quota);
  const p = Number(period);
  return q > 0 && p > 0 ? q / p : null;
}

export function parseMeminfo(text: string): { totalKiB?: number; availableKiB?: number } {
  const get = (key: string) => {
    const m = text.match(new RegExp(`^${key}:\\s+(\\d+)`, "m"));
    return m ? Number(m[1]) : undefined;
  };
  return { totalKiB: get("MemTotal"), availableKiB: get("MemAvailable") };
}

function readText(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

/** The cgroup directory of this process (cgroup v2 unified hierarchy), falling back to the root. */
export function resolveCgroupDir(procRoot: string, cgroupRoot: string): string {
  const self = readText(join(procRoot, "self/cgroup"));
  const unified = self
    ?.split("\n")
    .find((l) => l.startsWith("0::"))
    ?.slice(3)
    .trim();
  if (unified && unified !== "/") {
    const dir = join(cgroupRoot, unified);
    if (existsSync(join(dir, "pids.current"))) return dir;
  }
  return cgroupRoot;
}

export interface ReaderOptions {
  procRoot: string;
  cgroupRoot: string;
  diskPaths: string[];
  now?: () => number;
}

export function readHostSample(opts: ReaderOptions): HostSample {
  const now = opts.now?.() ?? Date.now();
  const errors: string[] = [];
  const cgroupDir = resolveCgroupDir(opts.procRoot, opts.cgroupRoot);

  const pidsCurrent = readText(join(cgroupDir, "pids.current"));
  const pidsMax = readText(join(cgroupDir, "pids.max"));
  if (pidsCurrent === null) errors.push(`cgroup pids.current unreadable in ${cgroupDir}`);
  let tasksMax = pidsMax === null ? null : parseLimit(pidsMax);
  let tasksSource = `cgroup ${cgroupDir}`;
  if (tasksMax === null) {
    const kernelMax = readText(join(opts.procRoot, "sys/kernel/pid_max"));
    if (kernelMax !== null) {
      tasksMax = parseLimit(kernelMax);
      tasksSource += " (limit from kernel pid_max)";
    }
  }

  const btimeMatch = readText(join(opts.procRoot, "stat"))?.match(/^btime (\d+)/m);
  const btime = btimeMatch ? Number(btimeMatch[1]) : null;
  const stats: ProcStat[] = [];
  try {
    for (const entry of readdirSync(opts.procRoot)) {
      if (!/^\d+$/.test(entry)) continue;
      const text = readText(join(opts.procRoot, entry, "stat"));
      const parsed = text ? parseProcStat(text) : null;
      if (parsed) stats.push(parsed);
    }
  } catch (err) {
    errors.push(`process table unreadable: ${(err as Error).message}`);
  }
  const groups = new Map<string, ZombieGroup>();
  let zombieParentIsPid1 = 0;
  for (const p of stats.filter((s) => s.state === "Z")) {
    if (p.ppid === 1) zombieParentIsPid1++;
    const age =
      btime === null
        ? null
        : Math.max(0, now / 1000 - (btime + p.startTicks / CLOCK_TICKS_PER_SECOND));
    const group = groups.get(p.comm) ?? {
      comm: p.comm,
      count: 0,
      oldestAgeSeconds: null,
      parents: [],
    };
    group.count++;
    if (age !== null)
      group.oldestAgeSeconds = Math.max(group.oldestAgeSeconds ?? 0, Math.round(age));
    if (!group.parents.includes(p.ppid)) group.parents.push(p.ppid);
    groups.set(p.comm, group);
  }
  const zombieGroups = [...groups.values()].sort((a, b) => b.count - a.count);

  const pid1Comm = readText(join(opts.procRoot, "1/comm"))?.trim() ?? null;
  if (pid1Comm === null) errors.push("PID 1 unreadable");

  const memCurrent = readText(join(cgroupDir, "memory.current"));
  const memMax = readText(join(cgroupDir, "memory.max"));
  const meminfo = parseMeminfo(readText(join(opts.procRoot, "meminfo")) ?? "");
  const memLimitBytes = memMax === null ? null : parseLimit(memMax);
  let memory: HostSample["memory"];
  if (memCurrent !== null && memLimitBytes !== null) {
    const used = Number(memCurrent) / 1048576;
    const limit = memLimitBytes / 1048576;
    memory = {
      usedMiB: used,
      limitMiB: limit,
      availableMiB: limit - used,
      source: "cgroup memory",
    };
  } else if (meminfo.totalKiB !== undefined && meminfo.availableKiB !== undefined) {
    memory = {
      usedMiB: (meminfo.totalKiB - meminfo.availableKiB) / 1024,
      limitMiB: meminfo.totalKiB / 1024,
      availableMiB: meminfo.availableKiB / 1024,
      source: "/proc/meminfo",
    };
  } else {
    memory = { usedMiB: null, limitMiB: null, availableMiB: null, source: "unavailable" };
    errors.push("memory unreadable");
  }

  const cpuLimit = parseCpuMax(readText(join(cgroupDir, "cpu.max")) ?? "");
  const cpuinfo = readText(join(opts.procRoot, "cpuinfo"));
  const onlineCores = cpuinfo ? (cpuinfo.match(/^processor\s*:/gm) ?? []).length : 0;
  const cores = cpuLimit ?? (onlineCores > 0 ? onlineCores : null);
  const load = readText(join(opts.procRoot, "loadavg"));
  const load1 = load ? Number(load.split(/\s+/)[0]) : null;

  const disks: DiskSample[] = [];
  for (const path of opts.diskPaths) {
    try {
      const s = statfsSync(path);
      disks.push({
        path,
        freeMiB: (s.bavail * s.bsize) / 1048576,
        totalMiB: (s.blocks * s.bsize) / 1048576,
      });
    } catch (err) {
      errors.push(`disk ${path} unreadable: ${(err as Error).message}`);
    }
  }

  return {
    at: new Date(now).toISOString(),
    tasks: {
      current: pidsCurrent === null ? null : parseLimit(pidsCurrent),
      max: tasksMax,
      source: tasksSource,
    },
    processes: {
      total: stats.length,
      zombies: zombieGroups.reduce((n, g) => n + g.count, 0),
      zombieGroups,
      zombieParentIsPid1,
    },
    pid1: { comm: pid1Comm, knownInit: isKnownInit(pid1Comm) },
    memory,
    cpu: { cores, load1: load1 !== null && Number.isFinite(load1) ? load1 : null },
    disks,
    errors,
  };
}
