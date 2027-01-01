import { existsSync, readdirSync, readFileSync, readlinkSync, statfsSync } from "node:fs";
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

/** Whose figures a value is: the whole host, Archon's cgroup (`health.cgroupPath`), or Mission Control's own. */
export const sampleScopes = ["host", "archon-cgroup", "mission-control"] as const;
export type SampleScope = (typeof sampleScopes)[number];

export const SCOPE_LABELS: Record<SampleScope, string> = {
  host: "host",
  "archon-cgroup": "Archon cgroup",
  "mission-control": "Mission Control container",
};

/** Names whose `pids.max` a sample's task limit is, as the dashboard and Health page show it. */
export function pidLimitLabel(tasks: HostSample["tasks"]): string {
  return tasks.maxScope === "host"
    ? "host kernel pid_max"
    : `${SCOPE_LABELS[tasks.maxScope]} pids.max`;
}

export interface DiskSample {
  path: string;
  freeMiB: number;
  totalMiB: number;
}

export interface HostSample {
  at: string;
  /** cgroup `pids.current` counts tasks (threads), so it exceeds the process count. */
  /** `maxScope` is `host` when the cgroup sets no limit of its own and the kernel's `pid_max` applies. */
  tasks: {
    current: number | null;
    max: number | null;
    source: string;
    scope: SampleScope;
    maxScope: SampleScope;
  };
  /** Kernel-wide threads against the kernel's limit, whatever cgroup is monitored. */
  hostTasks: { current: number | null; max: number | null; source: string };
  processes: {
    scope: SampleScope;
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
    scope: SampleScope;
  };
  /** The load average is always the host's; cores come from the cgroup's CPU quota when it has one. */
  cpu: { cores: number | null; coresScope: SampleScope; load1: number | null };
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

/** The pid namespace inode the kernel gives its initial (host) namespace, PROC_PID_INIT_INO. */
const INIT_PID_NAMESPACE = "pid:[4026531836]";

/**
 * A process table is the host's when `procRoot` belongs to an ancestor of this process's PID
 * namespace (the host's /proc mounted in), which `NSpid` shows as more than one PID, or when this
 * process runs in the initial namespace itself.
 */
function processTableScope(procRoot: string): SampleScope {
  const nspid = readText(join(procRoot, "self/status"))?.match(/^NSpid:\s*(.+)$/m)?.[1];
  if (nspid && nspid.trim().split(/\s+/).length > 1) return "host";
  try {
    if (readlinkSync(join(procRoot, "self/ns/pid")) === INIT_PID_NAMESPACE) return "host";
  } catch {}
  return "mission-control";
}

interface MonitoredCgroup {
  dir: string;
  scope: SampleScope;
  source: string;
}

/**
 * A `cgroupPath` whose own `pids.max` is unlimited is a parent such as `archon.slice`; the limit
 * that can run out is then on the child with the least PID headroom.
 */
export function monitoredCgroup(
  procRoot: string,
  cgroupRoot: string,
  cgroupPath?: string,
): MonitoredCgroup {
  if (cgroupPath === undefined) {
    const dir = resolveCgroupDir(procRoot, cgroupRoot);
    return { dir, scope: "mission-control", source: `cgroup ${dir}` };
  }
  const dir = join(cgroupRoot, cgroupPath);
  const ownMax = readText(join(dir, "pids.max"));
  if (ownMax === null || parseLimit(ownMax) !== null)
    return { dir, scope: "archon-cgroup", source: `cgroup ${dir}` };
  let tightest: { dir: string; headroom: number } | null = null;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const child = join(dir, entry.name);
    const current = parseLimit(readText(join(child, "pids.current")) ?? "");
    const max = parseLimit(readText(join(child, "pids.max")) ?? "");
    if (current === null || max === null) continue;
    if (tightest === null || max - current < tightest.headroom)
      tightest = { dir: child, headroom: max - current };
  }
  return tightest
    ? {
        dir: tightest.dir,
        scope: "archon-cgroup",
        source: `cgroup ${tightest.dir} (least PID headroom under ${dir})`,
      }
    : { dir, scope: "archon-cgroup", source: `cgroup ${dir}` };
}

/** `loadavg`'s fourth field counts every thread on the host; the kernel refuses new ones at the lower of its two limits. */
function readHostTasks(procRoot: string): HostSample["hostTasks"] {
  const total = readText(join(procRoot, "loadavg"))?.split(/\s+/)[3]?.split("/")[1];
  const limits = ["pid_max", "threads-max"]
    .map((name) => parseLimit(readText(join(procRoot, "sys/kernel", name)) ?? ""))
    .filter((n): n is number => n !== null);
  return {
    current: total === undefined ? null : parseLimit(total),
    max: limits.length > 0 ? Math.min(...limits) : null,
    source: "/proc/loadavg and kernel pid_max, threads-max",
  };
}

export interface ReaderOptions {
  procRoot: string;
  cgroupRoot: string;
  /** Archon's cgroup relative to `cgroupRoot`; unset monitors Mission Control's own cgroup. */
  cgroupPath?: string;
  diskPaths: string[];
  now?: () => number;
}

export function readHostSample(opts: ReaderOptions): HostSample {
  const now = opts.now?.() ?? Date.now();
  const errors: string[] = [];
  const cgroup = monitoredCgroup(opts.procRoot, opts.cgroupRoot, opts.cgroupPath);
  const cgroupDir = cgroup.dir;

  const pidsCurrent = readText(join(cgroupDir, "pids.current"));
  const pidsMax = readText(join(cgroupDir, "pids.max"));
  if (pidsCurrent === null) errors.push(`cgroup pids.current unreadable in ${cgroupDir}`);
  let tasksMax = pidsMax === null ? null : parseLimit(pidsMax);
  let tasksSource = cgroup.source;
  let tasksMaxScope = cgroup.scope;
  if (tasksMax === null) {
    const kernelMax = readText(join(opts.procRoot, "sys/kernel/pid_max"));
    if (kernelMax !== null) {
      tasksMax = parseLimit(kernelMax);
      tasksSource += " (limit from kernel pid_max)";
      tasksMaxScope = "host";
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
      scope: cgroup.scope,
    };
  } else if (meminfo.totalKiB !== undefined && meminfo.availableKiB !== undefined) {
    memory = {
      usedMiB: (meminfo.totalKiB - meminfo.availableKiB) / 1024,
      limitMiB: meminfo.totalKiB / 1024,
      availableMiB: meminfo.availableKiB / 1024,
      source: "/proc/meminfo",
      scope: "host",
    };
  } else {
    memory = {
      usedMiB: null,
      limitMiB: null,
      availableMiB: null,
      source: "unavailable",
      scope: "host",
    };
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
      scope: cgroup.scope,
      maxScope: tasksMaxScope,
    },
    hostTasks: readHostTasks(opts.procRoot),
    processes: {
      scope: processTableScope(opts.procRoot),
      total: stats.length,
      zombies: zombieGroups.reduce((n, g) => n + g.count, 0),
      zombieGroups,
      zombieParentIsPid1,
    },
    pid1: { comm: pid1Comm, knownInit: isKnownInit(pid1Comm) },
    memory,
    cpu: {
      cores,
      coresScope: cpuLimit === null ? "host" : cgroup.scope,
      load1: load1 !== null && Number.isFinite(load1) ? load1 : null,
    },
    disks,
    errors,
  };
}
