import { z } from "zod";

/** GitHub's `x-ratelimit-*` and `retry-after` headers of one response. */
export interface RateLimit {
  limit: number | null;
  remaining: number | null;
  resetAt: string | null;
  resource: string | null;
  retryAfterSeconds: number | null;
}

function rateLimitOf(headers: Headers): RateLimit | null {
  const num = (name: string) => {
    const v = headers.get(name);
    return v === null || v.trim() === "" || !Number.isFinite(Number(v)) ? null : Number(v);
  };
  const reset = num("x-ratelimit-reset");
  const limit: RateLimit = {
    limit: num("x-ratelimit-limit"),
    remaining: num("x-ratelimit-remaining"),
    resetAt: reset === null ? null : new Date(reset * 1000).toISOString(),
    resource: headers.get("x-ratelimit-resource"),
    retryAfterSeconds: num("retry-after"),
  };
  return Object.values(limit).every((v) => v === null) ? null : limit;
}

/**
 * GitHub's primary ("API rate limit exceeded") and secondary ("exceeded a secondary rate limit")
 * rate-limit wording, in its answers and in the errors of tools that relay them.
 */
export const GITHUB_RATE_LIMIT_WORDING = /API rate limit exceeded|secondary rate limit/i;

export class GitHubError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
    readonly rateLimit: RateLimit | null = null,
    /** Not sent: the client holds every request after a rate limit (see {@link GitHubClient.holdUntil}). */
    readonly held = false,
  ) {
    super(message);
  }

  /**
   * GitHub answers a primary or secondary rate limit with 429, or with 403 plus these headers or
   * its {@link GITHUB_RATE_LIMIT_WORDING}.
   */
  get rateLimited(): boolean {
    if (this.held || this.status === 429) return true;
    if (this.status !== 403) return false;
    if (GITHUB_RATE_LIMIT_WORDING.test(this.message)) return true;
    return this.rateLimit?.remaining === 0 || (this.rateLimit?.retryAfterSeconds ?? null) !== null;
  }
}

const pullSchema = z.looseObject({
  number: z.number(),
  node_id: z.string(),
  title: z.string(),
  html_url: z.string(),
  draft: z.boolean().default(false),
  state: z.string(),
  body: z.string().nullable(),
  updated_at: z.string(),
  head: z.looseObject({
    ref: z.string(),
    sha: z.string(),
    /** Null when the head's fork was deleted. */
    repo: z.looseObject({ full_name: z.string() }).nullable().optional(),
  }),
  base: z.looseObject({ ref: z.string() }),
  user: z.looseObject({ login: z.string() }).nullable(),
});
export type PullRequest = z.infer<typeof pullSchema>;

const commitSchema = z.looseObject({
  sha: z.string(),
  html_url: z.string(),
  commit: z.looseObject({
    message: z.string(),
    author: z.looseObject({ name: z.string().optional(), date: z.string().optional() }).nullable(),
  }),
});
export type Commit = z.infer<typeof commitSchema>;

const issueSchema = z.looseObject({
  number: z.number(),
  title: z.string(),
  html_url: z.string(),
  state: z.string(),
  body: z.string().nullable().optional(),
  labels: z
    .array(z.union([z.string(), z.looseObject({ name: z.string().optional() })]))
    .default([]),
  milestone: z.looseObject({ title: z.string() }).nullable().optional(),
  pull_request: z.unknown().optional(),
  created_at: z.string(),
});
export type Issue = z.infer<typeof issueSchema>;

const checkRunsSchema = z.looseObject({
  check_runs: z.array(
    z.looseObject({
      name: z.string(),
      status: z.string(),
      conclusion: z.string().nullable(),
      html_url: z.string().nullable().optional(),
      started_at: z.string().nullable().optional(),
    }),
  ),
});
export type CheckRun = z.infer<typeof checkRunsSchema>["check_runs"][number];

const milestoneSchema = z.looseObject({
  title: z.string(),
  html_url: z.string(),
  open_issues: z.number(),
  closed_issues: z.number(),
  due_on: z.string().nullable(),
});
export type Milestone = z.infer<typeof milestoneSchema>;

const repositorySchema = z.looseObject({
  private: z.boolean(),
  visibility: z.string().optional(),
  default_branch: z.string(),
  html_url: z.string(),
  owner: z.looseObject({ login: z.string(), type: z.string() }),
});
export type Repository = z.infer<typeof repositorySchema>;

const workflowsSchema = z.looseObject({
  workflows: z.array(
    z.looseObject({ id: z.number(), name: z.string(), path: z.string(), state: z.string() }),
  ),
});
export type Workflow = z.infer<typeof workflowsSchema>["workflows"][number];

const workflowRunSchema = z.looseObject({
  id: z.number(),
  name: z.string().nullable().optional(),
  workflow_id: z.number(),
  path: z.string(),
  head_sha: z.string(),
  head_branch: z.string().nullable(),
  event: z.string(),
  status: z.string().nullable(),
  conclusion: z.string().nullable(),
  run_attempt: z.number().default(1),
  created_at: z.string(),
  updated_at: z.string(),
  run_started_at: z.string().nullable().optional(),
  html_url: z.string(),
});
export type WorkflowRun = z.infer<typeof workflowRunSchema>;

const workflowRunsSchema = z.looseObject({
  total_count: z.number(),
  workflow_runs: z.array(workflowRunSchema),
});

const jobsSchema = z.looseObject({
  jobs: z.array(
    z.looseObject({
      id: z.number(),
      run_id: z.number(),
      name: z.string(),
      status: z.string(),
      conclusion: z.string().nullable(),
      started_at: z.string().nullable(),
      completed_at: z.string().nullable(),
      labels: z.array(z.string()).default([]),
      /** Empty for a job no runner ever picked up. */
      steps: z.array(z.looseObject({ name: z.string(), status: z.string() })).default([]),
      html_url: z.string().nullable(),
    }),
  ),
});
export type Job = z.infer<typeof jobsSchema>["jobs"][number];

const annotationSchema = z.looseObject({
  message: z.string(),
  title: z.string().nullable().optional(),
  annotation_level: z.string().nullable().optional(),
});
export type Annotation = z.infer<typeof annotationSchema>;

const contentSchema = z.looseObject({ content: z.string(), encoding: z.literal("base64") });

/** Field names from GitHub's enhanced billing platform usage report. */
const billingUsageSchema = z.looseObject({
  usageItems: z.array(
    z.looseObject({
      date: z.string(),
      product: z.string(),
      sku: z.string(),
      quantity: z.number(),
      unitType: z.string(),
      grossAmount: z.number(),
      discountAmount: z.number(),
      netAmount: z.number(),
      repositoryName: z.string().nullable().optional(),
    }),
  ),
});
export type BillingUsageItem = z.infer<typeof billingUsageSchema>["usageItems"][number];

const budgetsSchema = z.looseObject({
  budgets: z.array(
    z.looseObject({
      budget_amount: z.number().optional(),
      budget_scope: z.string().optional(),
      budget_product_sku: z.string().optional(),
      prevent_further_usage: z.boolean().optional(),
    }),
  ),
});
export type Budget = z.infer<typeof budgetsSchema>["budgets"][number];

const branchSchema = z.looseObject({ commit: z.looseObject({ sha: z.string() }) });

const compareSchema = z.looseObject({
  status: z.enum(["ahead", "behind", "identical", "diverged"]),
  ahead_by: z.number(),
  behind_by: z.number(),
  total_commits: z.number(),
  merge_base_commit: z.looseObject({ sha: z.string() }),
  commits: z.array(z.looseObject({ sha: z.string() })),
});

/** How a head relates to a base tip; `commits` are the head's commits not in the base, possibly truncated. */
export interface Ancestry {
  status: "ahead" | "behind" | "identical" | "diverged";
  aheadBy: number;
  behindBy: number;
  mergeBase: string;
  totalCommits: number;
  commits: string[];
}

const rateLimitSchema = z.looseObject({
  resources: z.looseObject({
    core: z.looseObject({ limit: z.number(), remaining: z.number(), reset: z.number() }),
  }),
});

export const OPEN_PULLS_PAGE = 50;
export const OPEN_PULLS_MAX_PAGES = 20;

/**
 * Every write Mission Control can perform. Merge, ready-for-review, releases,
 * deployments and workflow dispatch are deliberately absent.
 */
export const WRITE_ALLOWLIST = [
  { method: "PATCH", path: /^\/repos\/[\w.-]+\/[\w.-]+\/pulls\/\d+$/, bodyKeys: ["body"] },
  {
    method: "POST",
    path: /^\/repos\/[\w.-]+\/[\w.-]+\/issues$/,
    bodyKeys: ["title", "body", "labels"],
  },
  { method: "POST", path: /^\/graphql$/, bodyKeys: ["query", "variables"] },
  {
    method: "POST",
    path: /^\/repos\/[\w.-]+\/[\w.-]+\/issues\/\d+\/comments$/,
    bodyKeys: ["body"],
  },
] as const;

/** GitHub asks to wait at least a minute after a secondary rate limit that names no time. */
const RATE_LIMIT_BACKOFF_MS = 60_000;
const RATE_LIMIT_BACKOFF_MAX_MS = 15 * 60_000;

const CONVERT_TO_DRAFT_MUTATION =
  "mutation($id: ID!) { convertPullRequestToDraft(input: { pullRequestId: $id }) { pullRequest { isDraft } } }";

/** GitHub answers a refused GraphQL mutation with HTTP 200, `errors` and a null result. */
const convertToDraftAnswerSchema = z.looseObject({
  errors: z
    .array(z.looseObject({ type: z.string().optional(), message: z.string().optional() }))
    .optional(),
  data: z
    .looseObject({
      convertPullRequestToDraft: z
        .looseObject({
          pullRequest: z.looseObject({ isDraft: z.boolean().optional() }).nullable().optional(),
        })
        .nullable()
        .optional(),
    })
    .nullable()
    .optional(),
});

const GRAPHQL_ERROR_CHARS = 200;

export interface GitHubClientOptions {
  apiUrl: string;
  readToken?: string;
  writeToken?: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
  clock?: () => number;
}

/**
 * The one GitHub client of a Mission Control process: the poller, the CI monitor, the Draft guard
 * and the orchestrator share it, so they share GitHub's request budget and its rate-limit hold.
 */
export class GitHubClient {
  private readonly fetchImpl: typeof fetch;
  private readonly clock: () => number;
  /** Rate-limit headers of the latest response that carried any. */
  lastRateLimit: RateLimit | null = null;
  /**
   * After a rate-limited answer no request is sent before this time (epoch ms): the reset or
   * `retry-after` GitHub named, else a backoff doubling from one minute up to 15.
   */
  holdUntil: number | null = null;
  private consecutiveLimits = 0;

  constructor(private readonly opts: GitHubClientOptions) {
    this.fetchImpl = opts.fetch ?? fetch;
    this.clock = opts.clock ?? Date.now;
  }

  get canWrite(): boolean {
    return Boolean(this.opts.writeToken);
  }

  /** The end of the current rate-limit hold, or null when requests are sent. */
  rateLimitHold(): string | null {
    return this.holdUntil !== null && this.clock() < this.holdUntil
      ? new Date(this.holdUntil).toISOString()
      : null;
  }

  private startHold(rateLimit: RateLimit | null): void {
    const now = this.clock();
    this.consecutiveLimits++;
    const reset = rateLimit?.resetAt ? Date.parse(rateLimit.resetAt) : Number.NaN;
    const until =
      rateLimit?.retryAfterSeconds != null
        ? now + rateLimit.retryAfterSeconds * 1000
        : rateLimit?.remaining === 0 && reset > now
          ? reset
          : now +
            Math.min(
              RATE_LIMIT_BACKOFF_MS * 2 ** (this.consecutiveLimits - 1),
              RATE_LIMIT_BACKOFF_MAX_MS,
            );
    this.holdUntil = Math.max(this.holdUntil ?? 0, until);
  }

  private async call(
    method: string,
    path: string,
    token: string | undefined,
    body?: unknown,
  ): Promise<unknown> {
    const headers: Record<string, string> = {
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      "user-agent": "archon-mission-control",
    };
    const hold = this.rateLimitHold();
    if (hold)
      throw new GitHubError(
        `GitHub rate-limit hold until ${hold}: ${method} ${path} not sent`,
        null,
        this.lastRateLimit,
        true,
      );
    if (token) headers.authorization = `Bearer ${token}`;
    if (body !== undefined) headers["content-type"] = "application/json";
    const base = this.opts.apiUrl.replace(/\/$/, "");
    let res: Response;
    try {
      res = await this.fetchImpl(`${base}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(this.opts.timeoutMs ?? 10_000),
      });
    } catch (err) {
      throw new GitHubError(`GitHub unreachable: ${(err as Error).message}`, null);
    }
    const text = await res.text();
    const rateLimit = rateLimitOf(res.headers);
    if (rateLimit) this.lastRateLimit = rateLimit;
    if (!res.ok) {
      const err = new GitHubError(
        `${method} ${path} → ${res.status}: ${text.slice(0, 300)}`,
        res.status,
        rateLimit,
      );
      if (err.rateLimited) this.startHold(rateLimit);
      throw err;
    }
    this.consecutiveLimits = 0;
    try {
      return text ? JSON.parse(text) : null;
    } catch {
      throw new GitHubError(`${method} ${path} → ${res.status}: answer is not JSON`, res.status);
    }
  }

  private async read<T>(path: string, schema: z.ZodType<T>): Promise<T> {
    const parsed = schema.safeParse(await this.call("GET", path, this.opts.readToken));
    if (!parsed.success) throw new GitHubError(`GET ${path}: unexpected response shape`, null);
    return parsed.data;
  }

  private async write(
    method: "PATCH" | "POST",
    path: string,
    body: Record<string, unknown>,
  ): Promise<unknown> {
    if (!this.opts.writeToken) throw new GitHubError("no GitHub write token configured", null);
    const rule = WRITE_ALLOWLIST.find((r) => r.method === method && r.path.test(path));
    if (!rule) throw new GitHubError(`write ${method} ${path} is not allowlisted`, null);
    const extra = Object.keys(body).filter(
      (k) => !(rule.bodyKeys as readonly string[]).includes(k),
    );
    if (extra.length > 0)
      throw new GitHubError(`write ${method} ${path} may not set ${extra.join(", ")}`, null);
    if (path === "/graphql" && body.query !== CONVERT_TO_DRAFT_MUTATION) {
      throw new GitHubError("only the convertPullRequestToDraft mutation is allowlisted", null);
    }
    return this.call(method, path, this.opts.writeToken, body);
  }

  /** The newest open pull requests, one page: a full page may leave older ones out. */
  openPulls(repo: string) {
    return this.read(
      `/repos/${repo}/pulls?state=open&per_page=${OPEN_PULLS_PAGE}`,
      pullSchema.array(),
    );
  }

  /** Every open pull request, page by page; throws when {@link OPEN_PULLS_MAX_PAGES} pages may not hold them all. */
  async openPullsAll(repo: string): Promise<PullRequest[]> {
    const all: PullRequest[] = [];
    for (let page = 1; page <= OPEN_PULLS_MAX_PAGES; page++) {
      const pulls = await this.read(
        `/repos/${repo}/pulls?state=open&per_page=${OPEN_PULLS_PAGE}&page=${page}`,
        pullSchema.array(),
      );
      all.push(...pulls);
      if (pulls.length < OPEN_PULLS_PAGE) return all;
    }
    throw new GitHubError(
      `${repo} has ${OPEN_PULLS_PAGE * OPEN_PULLS_MAX_PAGES} or more open pull requests; any beyond them were not read`,
      null,
    );
  }

  pull(repo: string, number: number) {
    return this.read(`/repos/${repo}/pulls/${number}`, pullSchema);
  }

  recentCommits(repo: string, branch?: string) {
    const sha = branch ? `&sha=${encodeURIComponent(branch)}` : "";
    return this.read(`/repos/${repo}/commits?per_page=20${sha}`, commitSchema.array());
  }

  async openIssues(repo: string): Promise<Issue[]> {
    const items = await this.read(
      `/repos/${repo}/issues?state=open&per_page=100`,
      issueSchema.array(),
    );
    return items.filter((i) => i.pull_request === undefined);
  }

  async checkRuns(repo: string, sha: string): Promise<CheckRun[]> {
    return (
      await this.read(`/repos/${repo}/commits/${sha}/check-runs?per_page=100`, checkRunsSchema)
    ).check_runs;
  }

  milestones(repo: string) {
    return this.read(`/repos/${repo}/milestones?state=open`, milestoneSchema.array());
  }

  repository(repo: string) {
    return this.read(`/repos/${repo}`, repositorySchema);
  }

  async branchHead(repo: string, branch: string): Promise<string> {
    const path = branch.split("/").map(encodeURIComponent).join("/");
    return (await this.read(`/repos/${repo}/branches/${path}`, branchSchema)).commit.sha;
  }

  async compare(repo: string, base: string, head: string): Promise<Ancestry> {
    const c = await this.read(
      `/repos/${repo}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}`,
      compareSchema,
    );
    return {
      status: c.status,
      aheadBy: c.ahead_by,
      behindBy: c.behind_by,
      mergeBase: c.merge_base_commit.sha,
      totalCommits: c.total_commits,
      commits: c.commits.map((x) => x.sha),
    };
  }

  async workflows(repo: string): Promise<Workflow[]> {
    return (await this.read(`/repos/${repo}/actions/workflows?per_page=100`, workflowsSchema))
      .workflows;
  }

  workflowRuns(repo: string, query: { headSha?: string; createdSince?: string; perPage?: number }) {
    const params = new URLSearchParams({ per_page: String(query.perPage ?? 50) });
    if (query.headSha) params.set("head_sha", query.headSha);
    if (query.createdSince) params.set("created", `>=${query.createdSince}`);
    return this.read(`/repos/${repo}/actions/runs?${params}`, workflowRunsSchema);
  }

  async runJobs(repo: string, runId: number): Promise<Job[]> {
    return (await this.read(`/repos/${repo}/actions/runs/${runId}/jobs?per_page=100`, jobsSchema))
      .jobs;
  }

  /** An Actions job's id is also its check run's id. */
  checkRunAnnotations(repo: string, checkRunId: number) {
    return this.read(
      `/repos/${repo}/check-runs/${checkRunId}/annotations?per_page=50`,
      annotationSchema.array(),
    );
  }

  async workflowFile(repo: string, path: string, ref: string): Promise<string> {
    const file = await this.read(
      `/repos/${repo}/contents/${path.split("/").map(encodeURIComponent).join("/")}?ref=${encodeURIComponent(ref)}`,
      contentSchema,
    );
    return Buffer.from(file.content, "base64").toString("utf8");
  }

  async billingUsage(
    owner: string,
    ownerType: string,
    year: number,
    month: number,
  ): Promise<BillingUsageItem[]> {
    const scope = ownerType === "Organization" ? "organizations" : "users";
    return (
      await this.read(
        `/${scope}/${encodeURIComponent(owner)}/settings/billing/usage?year=${year}&month=${month}`,
        billingUsageSchema,
      )
    ).usageItems;
  }

  async orgBudgets(org: string): Promise<Budget[]> {
    return (
      await this.read(
        `/organizations/${encodeURIComponent(org)}/settings/billing/budgets`,
        budgetsSchema,
      )
    ).budgets;
  }

  /** Free of charge against the rate limit itself. */
  async rateLimit(): Promise<RateLimit> {
    const core = (await this.read("/rate_limit", rateLimitSchema)).resources.core;
    return {
      limit: core.limit,
      remaining: core.remaining,
      resetAt: new Date(core.reset * 1000).toISOString(),
      resource: "core",
      retryAfterSeconds: null,
    };
  }

  /** Throws unless GitHub's answer confirms the pull request is Draft. */
  async convertToDraft(pullNodeId: string): Promise<{ isDraft: true }> {
    const answer = convertToDraftAnswerSchema.safeParse(
      await this.write("POST", "/graphql", {
        query: CONVERT_TO_DRAFT_MUTATION,
        variables: { id: pullNodeId },
      }),
    );
    const mutation = "convertPullRequestToDraft";
    if (!answer.success) throw new GitHubError(`${mutation}: unexpected answer shape`, null);
    const errors = answer.data.errors ?? [];
    if (errors.length > 0) {
      const text = errors.map((e) =>
        `${e.type ?? "ERROR"}: ${e.message ?? "(no message)"}`.slice(0, GRAPHQL_ERROR_CHARS),
      );
      throw new GitHubError(`${mutation} refused: ${text.join("; ")}`, null);
    }
    const isDraft = answer.data.data?.convertPullRequestToDraft?.pullRequest?.isDraft;
    if (isDraft !== true)
      throw new GitHubError(
        `${mutation} answered ${isDraft === false ? "isDraft false" : "without the pull request"}`,
        null,
      );
    return { isDraft };
  }

  async updatePullBody(repo: string, number: number, body: string): Promise<void> {
    await this.write("PATCH", `/repos/${repo}/pulls/${number}`, { body });
  }

  async commentOnIssue(repo: string, number: number, body: string): Promise<void> {
    await this.write("POST", `/repos/${repo}/issues/${number}/comments`, { body });
  }

  async createIssue(
    repo: string,
    title: string,
    body: string,
    labels: string[],
  ): Promise<{ number: number; html_url: string }> {
    const created = await this.write("POST", `/repos/${repo}/issues`, { title, body, labels });
    return z.looseObject({ number: z.number(), html_url: z.string() }).parse(created);
  }
}
