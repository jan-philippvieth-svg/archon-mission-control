import { z } from "zod";

export class GitHubError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
  ) {
    super(message);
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
  head: z.looseObject({ ref: z.string(), sha: z.string() }),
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
] as const;

const CONVERT_TO_DRAFT_MUTATION =
  "mutation($id: ID!) { convertPullRequestToDraft(input: { pullRequestId: $id }) { pullRequest { isDraft } } }";

export interface GitHubClientOptions {
  apiUrl: string;
  readToken?: string;
  writeToken?: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

export class GitHubClient {
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly opts: GitHubClientOptions) {
    this.fetchImpl = opts.fetch ?? fetch;
  }

  get canWrite(): boolean {
    return Boolean(this.opts.writeToken);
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
    if (!res.ok)
      throw new GitHubError(`${method} ${path} → ${res.status}: ${text.slice(0, 300)}`, res.status);
    return text ? JSON.parse(text) : null;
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

  openPulls(repo: string) {
    return this.read(`/repos/${repo}/pulls?state=open&per_page=50`, pullSchema.array());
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

  async convertToDraft(pullNodeId: string): Promise<void> {
    await this.write("POST", "/graphql", {
      query: CONVERT_TO_DRAFT_MUTATION,
      variables: { id: pullNodeId },
    });
  }

  async updatePullBody(repo: string, number: number, body: string): Promise<void> {
    await this.write("PATCH", `/repos/${repo}/pulls/${number}`, { body });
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
