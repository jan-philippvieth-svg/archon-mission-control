import { z } from "zod";

const resourceEstimate = z.object({
  cpuCores: z.number().positive(),
  memMiB: z.number().positive(),
  diskMiB: z.number().nonnegative(),
  runtimeMin: z.number().positive(),
  tokens: z.number().nonnegative(),
  /** Processes a run of this class adds; admission checks PID headroom against it only when set. */
  pids: z.number().int().positive().optional(),
});

export const taskClasses = ["light", "medium", "heavy"] as const;
export type TaskClass = (typeof taskClasses)[number];

const octet = "(25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)";
const ipv4Cidr = z
  .string()
  .regex(
    new RegExp(`^${octet}(\\.${octet}){3}(/(3[0-2]|[12]?\\d))?$`),
    "an IPv4 address or CIDR, e.g. 127.0.0.1/32",
  )
  .refine((v) => !v.endsWith("/0"), "/0 would trust every peer");

/** A Host header value exactly as `URL.host` reports it: lowercase, no default port, no path. */
function hostHeader(value: string): boolean {
  try {
    return /^[a-z0-9.:[\]-]+$/.test(value) && new URL(`http://${value}`).host === value;
  } catch {
    return false;
  }
}

const realm = z.string().regex(/^[a-z][a-z0-9-]*$/, "realm names are lower-case slugs");

const projectConfig = z.object({
  /** Archon codebase id this project maps to. */
  codebaseId: z.string().min(1),
  name: z.string().min(1),
  realm: realm.default("private"),
  /** GitHub repository as `owner/name`. */
  repo: z
    .string()
    .regex(/^[\w.-]+\/[\w.-]+$/)
    .optional(),
  /** Operator project priority; higher runs first. */
  priority: z.number().int().min(0).max(100).default(50),
  /** Archon workflow launched for work items of this project. */
  workflow: z.string().min(1),
  baseBranch: z.string().default("main"),
  /** Open GitHub issues carrying this label enter the queue; without it only dashboard requests do. */
  issueLabel: z.string().optional(),
  defaultTaskClass: z.enum(taskClasses).default("medium"),
  /** Keywords that enforce the project's mandate boundaries at launch. */
  mandate: z
    .object({
      /** A work order naming one of these is outside the mandate and never launched. */
      restrictedKeywords: z.array(z.string().trim().min(1)).default([]),
      /** A work order naming one of these launches only after an operator confirms it. */
      confirmKeywords: z.array(z.string().trim().min(1)).default([]),
    })
    .optional(),
  /** Issue that receives a comment per completion report when `actions.statusReports` is on. */
  statusIssue: z.number().int().positive().optional(),
});

const userConfig = z.object({
  name: z.string().min(1),
  role: z.enum(["viewer", "developer", "operator"]),
  /** SHA-256 hex of the login token. Plain tokens never belong in config. */
  tokenSha256: z.string().regex(/^[a-f0-9]{64}$/),
  realms: z.array(realm).min(1),
});

const window = z.object({
  days: z.array(z.number().int().min(0).max(6)).min(1),
  start: z.string().regex(/^\d{2}:\d{2}$/),
  end: z.string().regex(/^\d{2}:\d{2}$/),
});

const classFigures = (light: number, medium: number, heavy: number) =>
  z
    .object({
      light: z.number().nonnegative().default(light),
      medium: z.number().nonnegative().default(medium),
      heavy: z.number().nonnegative().default(heavy),
    })
    .prefault({});

export const quotaUnits = ["percent", "units"] as const;

const quotaWindow = z
  .object({
    id: z.string().regex(/^[a-z][a-z0-9-]*$/, "window ids are lower-case slugs"),
    label: z.string().min(1),
    provider: z.string().min(1),
    unit: z.enum(quotaUnits).default("percent"),
    /** The window's size in units; manual entries may also carry it. */
    limit: z.number().positive().optional(),
    /** Length of the window; the balanced mode paces usage across it. */
    durationHours: z.number().positive(),
    /** Share of the window one item of each class is expected to use, in percent. */
    demandPercent: classFigures(2, 8, 20),
    /** A documented provider source; without it the window is fed by manual entry only. */
    official: z
      .object({
        kind: z.literal("claude-code-statusline"),
        file: z.string().min(1),
        window: z.enum(["five_hour", "seven_day"]),
      })
      .optional(),
  })
  .refine((w) => w.unit === "percent" || w.official === undefined, {
    message: "the Claude Code status line reports percent; an official window needs unit percent",
  });

export const strategyModes = ["conservative", "balanced", "maximize-included-usage"] as const;
export type StrategyMode = (typeof strategyModes)[number];

export const autonomyModes = ["timeboxed", "hours", "continuous"] as const;
export type AutonomyMode = (typeof autonomyModes)[number];

export const configSchema = z.object({
  /** Writes to Archon and GitHub happen only after this is turned off in a reviewed configuration change. */
  access: z.object({ readOnly: z.boolean().default(true) }).prefault({}),
  autonomy: z
    .object({
      /** Modes an operator may switch on; `disabled` is always available. */
      allowedModes: z.array(z.enum(autonomyModes)).default([...autonomyModes]),
      maxTimeboxHours: z.number().int().min(1).max(24).default(24),
    })
    .prefault({}),
  server: z
    .object({
      host: z.string().default("127.0.0.1"),
      port: z.number().int().min(1).max(65535).default(4310),
      /** Shown on every page when the instance runs on synthetic data. */
      demoBanner: z.boolean().default(false),
      /** Peers whose `X-Forwarded-Proto` is believed; it decides only the session cookie's `Secure` flag and name. */
      trustedProxies: z.array(ipv4Cidr).default([]),
    })
    .prefault({}),
  dataDir: z.string().default("./data"),
  auth: z
    .object({
      mode: z.enum(["local", "token", "proxy"]).default("local"),
      users: z.array(userConfig).default([]),
      proxy: z
        .object({
          userHeader: z.string().default("x-forwarded-user"),
          roleHeader: z.string().default("x-forwarded-role"),
          realmsHeader: z.string().default("x-forwarded-realms"),
          trustedCidrs: z.array(z.string()).default(["127.0.0.1/32"]),
        })
        .prefault({}),
      sessionHours: z.number().positive().default(12),
    })
    .prefault({}),
  archon: z
    .object({
      baseUrl: z.string().url().default("http://localhost:3090"),
      /** Link target for humans; defaults to baseUrl. */
      webUrl: z.string().url().optional(),
      auth: z.enum(["none", "header", "cookie"]).default("none"),
      /** Header name Archon reads (its ARCHON_WEB_AUTH_HEADER). Value comes from AMC_ARCHON_AUTH_VALUE[_FILE]. */
      authHeader: z.string().optional(),
      timeoutMs: z.number().int().positive().default(10_000),
      /** Read-only path to Archon's SQLite file, used only by the operator-confirmed backup step. */
      sqlitePath: z.string().optional(),
      /** Read-only mount of Archon's workspaces, used only for recovery backups; must equal worktreesPrefix. */
      worktreesMount: z.string().optional(),
      /** The Archon path of the mounted directory; `working_path` values below it are read through the mount. */
      worktreesPrefix: z.string().optional(),
    })
    .prefault({}),
  github: z
    .object({
      apiUrl: z.string().url().default("https://api.github.com"),
      webUrl: z.string().url().default("https://github.com"),
      /**
       * Head-branch prefixes that hint at automation. A prefix alone never makes a PR governed:
       * without provenance evidence such a PR is ambiguous and only escalates.
       */
      governedBranchPrefix: z.union([z.string(), z.array(z.string())]).default("archon/"),
      /** Launches wait while fewer core REST requests than this remain until GitHub's reset. */
      apiReserve: z.number().int().min(0).default(500),
      priorityLabels: z.record(z.string(), z.number().int()).default({
        "priority:critical": 40,
        "priority:high": 20,
        "priority:low": -10,
      }),
    })
    .prefault({}),
  actions: z
    .object({
      /** Restore Draft on governed PRs that were marked ready. Needs the write token. */
      enforceDraft: z.boolean().default(false),
      /** Rewrite closing keywords (`Fixes #1`) to `Refs #1` in governed PR bodies. */
      rewriteClosingKeywords: z.boolean().default(false),
      /** Allow the dashboard to create GitHub issues for new requests. */
      createIssues: z.boolean().default(false),
      /** Comment each completion report on its project's `statusIssue`. Needs the write token. */
      statusReports: z.boolean().default(false),
      /** The Draft guard's own loop, independent of the orchestrator tick. */
      draftGuard: z
        .object({
          intervalSeconds: z.number().int().min(15).default(60),
          /** No successful guard run for this long raises a decision. */
          staleAfterMinutes: z.number().int().min(1).default(10),
        })
        .prefault({}),
    })
    .prefault({}),
  projects: z.array(projectConfig).default([]),
  orchestrator: z
    .object({
      /** Each tick refreshes Archon and GitHub data, then acts if autonomy allows it. */
      tickSeconds: z.number().int().min(5).default(30),
      staleRunAfterMinutes: z.number().int().positive().default(60),
      timezone: z.string().default("UTC"),
      operatingHours: z.array(window).default([]),
      failurePolicy: z
        .object({
          publishNodePatterns: z.array(z.string()).default(["publish", "push", "pr", "create-pr"]),
          maxAutoResumes: z.number().int().min(0).default(1),
        })
        .prefault({}),
      budgets: z
        .object({
          perItemMaxRuntimeMin: z.number().positive().default(240),
          perItemMaxCostUsd: z.number().positive().optional(),
          perDayMaxCostUsd: z.number().positive().optional(),
          perDayMaxLaunches: z.number().int().positive().default(20),
        })
        .prefault({}),
      /** Archon workflows that launch work themselves; a run of one holds every start in its project. */
      competingWorkflows: z.array(z.string().min(1)).default(["archon-build-queue"]),
      /** Archon workflows that merge; their runs are only reported, never triggered. */
      mergeWorkflows: z.array(z.string().min(1)).default(["archon-merge-queue"]),
      /** How long a finished run of another launcher still counts as active. */
      competingLookbackHours: z.number().positive().default(24),
      /** Any other run without a Mission Control marker holds autonomous starts in its project. */
      holdForeignLaunches: z.boolean().default(true),
      recovery: z
        .object({
          /** Back up, abandon and release an autonomous item whose run lost its owner, so the next launch adopts it. */
          autoAdopt: z.boolean().default(false),
          /** How long the owner-died decision stays open before automatic recovery acts. */
          ownerDeadMinutes: z.number().int().positive().default(15),
        })
        .prefault({}),
    })
    .prefault({}),
  resources: z
    .object({
      classes: z
        .object({
          light: resourceEstimate,
          medium: resourceEstimate,
          heavy: resourceEstimate,
        })
        .default({
          light: { cpuCores: 0.25, memMiB: 256, diskMiB: 100, runtimeMin: 15, tokens: 50_000 },
          medium: { cpuCores: 1, memMiB: 1536, diskMiB: 1024, runtimeMin: 60, tokens: 400_000 },
          heavy: { cpuCores: 3, memMiB: 4096, diskMiB: 4096, runtimeMin: 120, tokens: 1_000_000 },
        }),
      slots: z
        .object({
          heavy: z.number().int().min(0).default(1),
          medium: z.number().int().min(0).default(2),
          light: z.number().int().min(0).default(2),
        })
        .prefault({}),
      reserve: z
        .object({
          memMiB: z.number().nonnegative().default(1024),
          cpuCores: z.number().nonnegative().default(1),
          diskMiB: z.number().nonnegative().default(2048),
        })
        .prefault({}),
      maxLoadRatio: z.number().positive().default(0.85),
      agingPerHour: z.number().nonnegative().default(2),
      agingMax: z.number().nonnegative().default(30),
      diskPaths: z.array(z.string()).default(["."]),
    })
    .prefault({}),
  health: z
    .object({
      procRoot: z.string().default("/proc"),
      cgroupRoot: z.string().default("/sys/fs/cgroup"),
      cgroupPath: z.string().min(1).optional(),
      intervalSeconds: z.number().int().min(1).default(15),
      minPidHeadroomRatio: z.number().min(0).max(1).default(0.2),
      minPidHeadroomAbsolute: z.number().int().min(0).default(500),
      maxZombies: z.number().int().min(0).default(20),
      maxGrowthPerMinute: z.number().nonnegative().default(200),
      historyHours: z.number().positive().default(48),
    })
    .prefault({}),
  quota: z
    .object({
      /** AI subscription windows; an empty list leaves admission as it is without quota. */
      windows: z
        .array(quotaWindow)
        .default([])
        .refine(
          (ws) => new Set(ws.map((w) => w.id)).size === ws.length,
          "window ids must be unique",
        ),
      manualMaxAgeMinutes: z.number().int().positive().default(120),
      officialMaxAgeMinutes: z.number().int().positive().default(30),
      historyDays: z.number().int().positive().default(14),
      strategy: z
        .object({
          conservativeReservePercent: z.number().min(0).max(100).default(40),
          balancedSlackPercent: z.number().min(0).max(100).default(10),
          maximizeReservePercent: z.number().min(0).max(100).default(5),
          nearExhaustionPercent: z.number().min(0).max(100).default(15),
        })
        .prefault({}),
      /** CI minutes one item is expected to use when its repository has no measured history. */
      ciMinutesPerItem: classFigures(5, 15, 30),
      githubActions: z
        .object({
          /** Hold work that would push an owner past `ci.accounts.<owner>.includedMinutes`. */
          enforce: z.boolean().default(false),
        })
        .prefault({}),
      /**
       * Autonomous launches hold while a window or an owner's included Actions minutes is not
       * configured, so Mission Control never guesses whether a start is paid.
       */
      holdUntilConfigured: z.boolean().default(true),
    })
    .prefault({}),
  billing: z
    .object({
      /** Operator-entered billed cost, e.g. a subscription; shown separately from reported cost. */
      monthlyUsd: z.number().nonnegative().optional(),
      label: z.string().optional(),
    })
    .prefault({}),
  ci: z
    .object({
      /** Read-only GitHub Actions monitoring; needs a GitHub token. */
      enabled: z.boolean().default(true),
      /** Usage, run history, workflow files and advice are read at most this often. */
      refreshMinutes: z.number().int().min(1).default(15),
      /** A job queued longer than this counts as blocked by an outage. */
      queuedOutageMinutes: z.number().int().min(1).default(60),
      alertPercent: z.array(z.number().int().min(1).max(1000)).default([75, 90, 100]),
      /** Operator-entered limits per GitHub owner; shown labelled as such. */
      accounts: z
        .record(
          z.string(),
          z.object({
            includedMinutes: z.number().nonnegative().optional(),
            budgetUsd: z.number().nonnegative().optional(),
            resetDay: z.number().int().min(1).max(28).default(1),
          }),
        )
        .default({}),
    })
    .prefault({}),
  ai: z
    .object({
      http: z
        .object({
          /**
           * `internal` also answers bearer tokens at `/mcp` and `/api/read/v1` on `internalHosts`;
           * `external` accepts the `publicUrl` host as well as loopback. Only a reviewed
           * configuration change sets either.
           */
          exposure: z.enum(["loopback", "internal", "external"]).default("loopback"),
          /** Exact Host header values served while exposure is `internal`, e.g. `mission-control:4310`. */
          internalHosts: z
            .array(
              z
                .string()
                .refine(
                  hostHeader,
                  "internal hosts are lowercase Host header values such as mission-control:4310",
                ),
            )
            .default([]),
          /** Address assistants reach the server at; enables OAuth for remote connections. */
          publicUrl: z.string().url().optional(),
          /** Browser origins allowed to call the AI endpoints; requests with any other Origin are refused. */
          allowedOrigins: z.array(z.string().url()).default([]),
        })
        .prefault({}),
      maxConnectionDays: z.number().int().min(1).max(365).default(90),
      /** Tool calls per connection and minute. */
      rateLimitPerMinute: z.number().int().min(1).max(600).default(60),
    })
    .prefault({}),
});

export type Config = z.infer<typeof configSchema>;
export type ProjectConfig = z.infer<typeof projectConfig>;
export type UserConfig = z.infer<typeof userConfig>;
export type ResourceEstimate = z.infer<typeof resourceEstimate>;
export type OperatingWindow = z.infer<typeof window>;
export type QuotaWindowConfig = z.infer<typeof quotaWindow>;
