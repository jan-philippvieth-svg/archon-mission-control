import type { ArchonRun, RunDetail } from "../../archon/types.ts";
import { ledgerTarget } from "../../ci/ledger.ts";
import { billedCost } from "../../metrics/metrics.ts";
import type { Decision } from "../../orchestrator/decisions.ts";
import type { CompletionReport } from "../../orchestrator/reports.ts";
import { type OrchestratorState, readState, timeboxEnd } from "../../orchestrator/state.ts";
import type { ReadModel, Sourced, StoredRun } from "../data.ts";
import {
  BarChart,
  Card,
  Empty,
  Ext,
  Layout,
  Num,
  type PageContext,
  Pill,
  SourceNote,
  Usd,
  When,
} from "./ui.tsx";

const DAY = 86_400_000;

export function archonRunUrl(model: ReadModel, runId: string): string {
  const c = model.app.config.archon;
  return `${(c.webUrl ?? c.baseUrl).replace(/\/$/, "")}/workflows/runs/${encodeURIComponent(runId)}`;
}

function githubRepoUrl(model: ReadModel, repo: string): string {
  return `${model.app.config.github.webUrl.replace(/\/$/, "")}/${repo}`;
}

/** Archon reports a run "blocked" in three ways: paused at a gate, waiting for an answer, or orphaned. */
function runBucket(r: ArchonRun): "active" | "blocked" | "completed" | "failed" | "cancelled" {
  if (r.owner_observation === "unreachable" && r.status === "running") return "blocked";
  if (r.status === "paused") return "blocked";
  if (r.status === "running" || r.status === "pending") return "active";
  if (r.status === "completed") return "completed";
  if (r.status === "failed") return "failed";
  return "cancelled";
}

function RunCounts(props: { runs: Sourced<ArchonRun[]> }) {
  const runs = props.runs.data;
  const buckets = ["active", "blocked", "completed", "failed", "cancelled"] as const;
  return (
    <>
      {runs === null ? (
        <Empty text="no run data" />
      ) : (
        <dl class="stats">
          {buckets.map((b) => (
            <div>
              <dt>{b}</dt>
              <dd>{runs.filter((r) => runBucket(r) === b).length}</dd>
            </div>
          ))}
        </dl>
      )}
      <SourceNote s={props.runs} />
    </>
  );
}

function activeModeLabel(s: OrchestratorState, maxTimeboxHours: number): string {
  switch (s.mode) {
    case "disabled":
      return "Autonomy disabled";
    case "timeboxed": {
      const until = timeboxEnd(s, maxTimeboxHours);
      return `Time-boxed until ${until === null ? "?" : new Date(until).toISOString()}`;
    }
    case "hours":
      return "Operating hours";
    case "continuous":
      return `Continuous (confirmed by ${s.modeSetBy ?? "operator"})`;
  }
}

export function autonomySummary(model: ReadModel): {
  label: string;
  tone: string;
  pausedBy?: string;
} {
  const s = readState(model.app.db);
  const config = model.app.config;
  if (s.emergencyStop)
    return { label: `EMERGENCY STOP — ${s.stopReason ?? "engaged"}`, tone: "failed" };
  if (config.access.readOnly)
    return { label: "Read-only instance — autonomy inactive", tone: "muted" };
  if (s.mode === "disabled") return { label: "Autonomy disabled", tone: "muted" };
  const label = activeModeLabel(s, config.autonomy.maxTimeboxHours);
  const paused = config.autonomy.allowedModes.includes(s.mode)
    ? model.app.orchestrator.launchBlockers()[0]
    : `${s.mode} mode is not allowed by autonomy.allowedModes`;
  return paused
    ? { label: `${label} — paused`, tone: "paused", pausedBy: paused }
    : { label, tone: "running" };
}

function HealthSummary(props: { model: ReadModel }) {
  const h = props.model.app.health();
  if (!h) return <Empty text="no host sample yet" />;
  const t = h.sample.tasks;
  return (
    <>
      <dl class="stats">
        <div>
          <dt>tasks (cgroup pids.current)</dt>
          <dd>
            <Num v={t.current} /> / <Num v={t.max} />
          </dd>
        </div>
        <div>
          <dt>PID headroom</dt>
          <dd>
            <Num v={h.headroom} />
          </dd>
        </div>
        <div>
          <dt>zombies</dt>
          <dd>{h.sample.processes.zombies}</dd>
        </div>
        <div>
          <dt>PID 1</dt>
          <dd>
            {h.sample.pid1.comm ?? "unreadable"}
            {h.sample.pid1.comm && !h.sample.pid1.knownInit ? " (not an init)" : ""}
          </dd>
        </div>
      </dl>
      {h.alerts.length > 0 && (
        <ul class="alerts">
          {h.alerts.map((a) => (
            <li class={a.severity}>{a.message}</li>
          ))}
        </ul>
      )}
      <p class="source">
        Source: {t.source} · sampled <When at={h.sample.at} />
      </p>
    </>
  );
}

function DecisionList(props: { decisions: Decision[]; empty: string }) {
  if (props.decisions.length === 0) return <Empty text={props.empty} />;
  return (
    <ul class="list">
      {props.decisions.map((d) => (
        <li>
          <Pill text={d.category} tone="blocked" /> <a href="/decisions">{d.title}</a>{" "}
          <span class="muted">
            · waiting since <When at={d.at} />
          </span>
        </li>
      ))}
    </ul>
  );
}

function ActivityList(props: { model: ReadModel; limit: number }) {
  const entries = props.model.activity(props.limit);
  if (entries.length === 0) return <Empty text="no recorded activity yet" />;
  return (
    <ol class="feed">
      {entries.map((e) => (
        <li>
          <When at={e.at} /> <Pill text={e.kind} tone="muted" />{" "}
          {e.href ? <a href={e.href}>{e.text}</a> : e.text} <span class="muted">— {e.actor}</span>
        </li>
      ))}
    </ol>
  );
}

function ProjectCards(props: { model: ReadModel }) {
  const { model } = props;
  const repos = new Map(model.repoData().map((r) => [r.project.id, r]));
  const items = model.app.queue.items().filter((i) => model.canSee(i.projectId));
  const runs = model.runsSnapshot().data ?? [];
  const projects = model.projects();
  if (projects.length === 0) return <Empty text="no projects configured for you" />;
  return (
    <div class="grid projects">
      {projects.map((p) => {
        const repo = repos.get(p.id);
        const mine = items.filter((i) => i.projectId === p.id);
        const pulls = repo?.pulls.data ?? null;
        const failing =
          pulls?.filter(
            (pr) => pr.checks && checkCounts(pr.checks, model.blockedChecks(p, pr)).failed > 0,
          ).length ?? null;
        return (
          <article class="project" aria-label={p.name}>
            <h3>
              {p.name} <Pill text={p.realm} tone="muted" />
              {p.paused && <Pill text="paused" tone="blocked" />}
            </h3>
            <dl class="stats small">
              <div>
                <dt>queued</dt>
                <dd>{mine.filter((i) => i.state === "queued").length}</dd>
              </div>
              <div>
                <dt>active</dt>
                <dd>{mine.filter((i) => i.state === "active").length}</dd>
              </div>
              <div>
                <dt>needs decision</dt>
                <dd>{mine.filter((i) => i.state === "needs_decision").length}</dd>
              </div>
              <div>
                <dt>done</dt>
                <dd>{mine.filter((i) => i.state === "done").length}</dd>
              </div>
              <div>
                <dt>Archon runs active</dt>
                <dd>
                  {runs.filter((r) => r.codebase_id === p.id && runBucket(r) === "active").length}
                </dd>
              </div>
              <div>
                <dt>open PRs</dt>
                <dd>
                  <Num v={pulls?.length ?? null} />
                </dd>
              </div>
              <div>
                <dt>PRs with failing CI</dt>
                <dd>
                  <Num v={failing} />
                </dd>
              </div>
            </dl>
            {repo?.milestones.data && repo.milestones.data.length > 0 && (
              <div class="roadmap">
                <h4>Roadmap (GitHub milestones)</h4>
                <ul>
                  {repo.milestones.data.map((m) => (
                    <li>
                      <Ext href={m.html_url}>{m.title}</Ext>{" "}
                      <span class="muted">
                        {m.closed_issues} closed / {m.open_issues} open
                        {m.due_on ? ` · due ${m.due_on.slice(0, 10)}` : ""}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
            <p class="links">
              {p.repo && <Ext href={githubRepoUrl(model, p.repo)}>GitHub {p.repo}</Ext>}
            </p>
            {repo && <SourceNote s={repo.pulls} />}
          </article>
        );
      })}
    </div>
  );
}

export function OverviewPage(props: { ctx: PageContext }) {
  const { model } = props.ctx;
  const compat = model.compat();
  const autonomy = autonomySummary(model);
  const archonUrl = model.app.config.archon.webUrl ?? model.app.config.archon.baseUrl;
  return (
    <Layout ctx={props.ctx} title="Overview">
      <div class="grid">
        <Card title="Autonomy">
          <p>
            <Pill text={autonomy.label} tone={autonomy.tone} />
          </p>
          {autonomy.pausedBy && <p class="muted">Paused: {autonomy.pausedBy}</p>}
          {!model.app.config.access.readOnly && readState(model.app.db).mode === "disabled" && (
            <p class="muted">Autonomy is off unless an operator enables it.</p>
          )}
        </Card>
        <Card title="Archon">
          {compat.data ? (
            <p>
              {compat.data.reachable ? "Reachable" : "Unreachable"} · version{" "}
              {compat.data.version ?? "not reported"}{" "}
              {compat.data.versionTested ? (
                <Pill text="tested" tone="completed" />
              ) : (
                <Pill text="untested" tone="blocked" />
              )}
            </p>
          ) : (
            <Empty text="not probed yet" />
          )}
          <p>
            <Ext href={archonUrl}>Open Archon</Ext>
          </p>
          <SourceNote s={compat} />
        </Card>
        <Card title="Workflow runs">
          <RunCounts runs={model.runsSnapshot()} />
        </Card>
        <Card title="Host health">
          <HealthSummary model={model} />
        </Card>
        <Card title="Open operator decisions">
          <DecisionList
            decisions={model.decisions({ status: "open", kind: "operator", limit: 5 })}
            empty="nothing waits for an operator"
          />
        </Card>
      </div>
      <Card title="Projects and roadmaps" wide>
        <ProjectCards model={model} />
      </Card>
      <Card title="Recent activity" wide>
        <ActivityList model={model} limit={12} />
      </Card>
    </Layout>
  );
}

function MetricsTable(props: { model: ReadModel; since: string }) {
  const metrics = props.model.metrics(props.since);
  return (
    <table>
      <caption>
        Since {props.since.slice(0, 10)} — each figure shows its formula and sample size
      </caption>
      <thead>
        <tr>
          <th scope="col">Metric</th>
          <th scope="col">Value</th>
          <th scope="col">n</th>
          <th scope="col">How it is measured</th>
        </tr>
      </thead>
      <tbody>
        {metrics.map((m) => (
          <tr>
            <td>{m.label}</td>
            <td>
              <Num v={m.value} unit={m.unit} />
            </td>
            <td>{m.n}</td>
            <td class="muted">{m.formula}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function ReportTable(props: { reports: CompletionReport[]; empty: string }) {
  if (props.reports.length === 0) return <Empty text={props.empty} />;
  return (
    <table>
      <thead>
        <tr>
          <th scope="col">Work package</th>
          <th scope="col">Project</th>
          <th scope="col">Outcome</th>
          <th scope="col">Finished</th>
          <th scope="col">Runtime</th>
          <th scope="col">Reported cost</th>
        </tr>
      </thead>
      <tbody>
        {props.reports.map((r) => (
          <tr>
            <td>
              <a href={`/reports/${encodeURIComponent(r.id)}`}>{r.itemTitle}</a>
            </td>
            <td>{r.projectId}</td>
            <td>
              <Pill text={r.outcome} />
            </td>
            <td>
              <When at={r.completedAt ?? r.at} />
            </td>
            <td>
              <Num v={r.runtimeMinutes} unit="min" />
            </td>
            <td>
              <Usd v={r.reportedCostUsd} />
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function Risks(props: { model: ReadModel }) {
  const { model } = props;
  const risks: string[] = [];
  for (const a of model.app.health()?.alerts ?? []) risks.push(`Host: ${a.message}`);
  for (const b of model.app.orchestrator.launchBlockers()) risks.push(`Launches blocked: ${b}`);
  const since = new Date(model.now - 7 * DAY).toISOString();
  const failed = model
    .storedRuns()
    .filter((r) => r.run.status === "failed" && r.run.started_at >= since);
  if (failed.length) risks.push(`${failed.length} failed Archon run(s) in the last 7 days`);
  const ownerless = model
    .storedRuns()
    .filter((r) => r.run.status === "running" && r.run.owner_observation === "unreachable");
  for (const r of ownerless)
    risks.push(`Archon run ${r.run.id} (${r.run.workflow_name}) has no live owner`);
  const governed = model.app.config.github.governedBranchPrefix;
  for (const { project, pulls } of model.repoData()) {
    for (const pr of pulls.data ?? []) {
      const target = `${project.repo}#${pr.number}`;
      const counts = pr.checks && checkCounts(pr.checks, model.blockedChecks(project, pr));
      if (counts?.failed) risks.push(`CI failing on ${target}`);
      if (counts?.notRun) risks.push(`CI did not run ${counts.notRun} check(s) on ${target}`);
      if (!pr.draft && pr.head.ref.startsWith(governed))
        risks.push(`Governed pull request ${target} is not Draft`);
    }
  }
  for (const e of model.ciLedger(["unverified"]))
    risks.push(
      `CI unverified on ${ledgerTarget(e)} (${e.headSha.slice(0, 7)}): ${e.reason} since ${e.firstBlockedAt.slice(0, 16).replace("T", " ")}`,
    );
  const stale = [
    model.compat(),
    model.runsSnapshot(),
    ...model.repoData().map((r) => r.pulls),
  ].filter((s) => s.freshness !== "fresh");
  for (const s of stale)
    risks.push(`${s.freshness === "stale" ? "Stale" : "Unavailable"} data: ${s.source}`);
  if (risks.length === 0) return <Empty text="no risks recorded" />;
  return (
    <ul class="alerts">
      {risks.map((r) => (
        <li class="warning">{r}</li>
      ))}
    </ul>
  );
}

function Quality(props: { model: ReadModel }) {
  const repos = props.model.repoData();
  const rows = repos.flatMap((r) =>
    (r.pulls.data ?? []).map((pr) => ({ repo: r.project.repo, project: r.project, pr })),
  );
  if (rows.length === 0)
    return (
      <>
        <Empty text="no open pull requests" />
        {repos.map((r) => (
          <SourceNote s={r.pulls} />
        ))}
      </>
    );
  return (
    <>
      <table>
        <thead>
          <tr>
            <th scope="col">Pull request</th>
            <th scope="col">Draft</th>
            <th scope="col">CI</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(({ repo, project, pr }) => (
            <tr>
              <td>
                <Ext href={pr.html_url}>{`${repo}#${pr.number}`}</Ext> {pr.title}
              </td>
              <td>{pr.draft ? "draft" : <Pill text="ready" tone="blocked" />}</td>
              <td>
                <ChecksSummary
                  checks={pr.checks}
                  error={pr.checksError}
                  blocked={props.model.blockedChecks(project, pr)}
                />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {repos.map((r) => (
        <SourceNote s={r.pulls} />
      ))}
    </>
  );
}

export interface CheckCounts {
  passed: number;
  failed: number;
  /** Completed without running: cancelled, startup failure, waiting for approval, stale. */
  notRun: number;
  /** Named by an unverified ledger entry: GitHub did not run them. */
  blocked: number;
  skipped: number;
  pending: number;
}

/** Only `success` counts as passed; nothing GitHub did not run ever does. */
export function checkCounts(
  checks: ReadonlyArray<{ name?: string; status: string; conclusion: string | null }>,
  blocked: readonly string[],
): CheckCounts {
  const counts: CheckCounts = {
    passed: 0,
    failed: 0,
    notRun: 0,
    blocked: 0,
    skipped: 0,
    pending: 0,
  };
  for (const c of checks) {
    if (c.status !== "completed") counts.pending++;
    else if (c.conclusion === "success") counts.passed++;
    else if (c.name !== undefined && blocked.includes(c.name)) counts.blocked++;
    else if (c.conclusion === "failure" || c.conclusion === "timed_out") counts.failed++;
    else if (c.conclusion === "skipped" || c.conclusion === "neutral") counts.skipped++;
    else counts.notRun++;
  }
  return counts;
}

export function ChecksSummary(props: {
  checks: Array<{ name: string; status: string; conclusion: string | null }> | null;
  error: string | null;
  blocked: readonly string[];
}) {
  if (props.checks === null)
    return <span class="muted">unavailable: {props.error ?? "not fetched"}</span>;
  if (props.checks.length === 0) return <span class="muted">no checks</span>;
  const n = checkCounts(props.checks, props.blocked);
  return (
    <span>
      {n.failed > 0 && <Pill text={`${n.failed} failed`} tone="failed" />}{" "}
      {n.blocked > 0 && <Pill text={`${n.blocked} blocked`} tone="blocked" />}{" "}
      {n.notRun > 0 && <Pill text={`${n.notRun} not run`} tone="blocked" />}{" "}
      {n.pending > 0 && <Pill text={`${n.pending} pending`} tone="running" />}{" "}
      {n.skipped > 0 && <Pill text={`${n.skipped} skipped`} tone="muted" />}{" "}
      {n.passed > 0 && <Pill text={`${n.passed} passed`} tone="completed" />}
    </span>
  );
}

export function ManagementPage(props: { ctx: PageContext }) {
  const { model } = props.ctx;
  const since30 = new Date(model.now - 30 * DAY).toISOString();
  const trend = model.costTrend(since30);
  const billed = billedCost(model.app.config);
  const items = model.app.queue.items().filter((i) => model.canSee(i.projectId));
  return (
    <Layout ctx={props.ctx} title="Management">
      <div class="grid">
        <Card title="Status by project">
          <table>
            <thead>
              <tr>
                <th scope="col">Project</th>
                <th scope="col">Queued</th>
                <th scope="col">Active</th>
                <th scope="col">Needs decision</th>
                <th scope="col">Delivered</th>
              </tr>
            </thead>
            <tbody>
              {model.projects().map((p) => {
                const mine = items.filter((i) => i.projectId === p.id);
                const n = (s: string) => mine.filter((i) => i.state === s).length;
                return (
                  <tr>
                    <td>{p.name}</td>
                    <td>{n("queued")}</td>
                    <td>{n("active")}</td>
                    <td>{n("needs_decision")}</td>
                    <td>{n("done")}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </Card>
        <Card title="Risks">
          <Risks model={model} />
        </Card>
        <Card title="Open decisions">
          <DecisionList
            decisions={model.decisions({ status: "open", kind: "operator", limit: 10 })}
            empty="nothing waits for an operator"
          />
        </Card>
      </div>
      <Card title="Cost trend (last 30 days)" wide>
        <BarChart
          title="Provider-reported cost per day"
          unit="USD"
          bars={trend.map((p) => ({ label: p.day, value: p.reportedUsd }))}
        />
        <p class="source">
          Reported cost: Archon run metadata <code>total_cost_usd</code> — the provider's
          API-equivalent figure, not what you are billed under a subscription.
        </p>
        <p>
          Billed cost:{" "}
          {billed ? (
            <>
              ${billed.monthlyUsd.toFixed(2)} per month <span class="muted">({billed.label})</span>
            </>
          ) : (
            <span class="muted">not configured (billing.monthlyUsd)</span>
          )}
        </p>
      </Card>
      <Card title="Delivered work packages" wide>
        <ReportTable
          reports={model.reports(20).filter((r) => r.outcome === "succeeded")}
          empty="no work package has been delivered yet"
        />
      </Card>
      <Card title="Quality and acceptance" wide>
        <Quality model={model} />
      </Card>
      <Card title="Evidence-based metrics" wide>
        <MetricsTable model={model} since={since30} />
      </Card>
    </Layout>
  );
}

function RunTable(props: { model: ReadModel; runs: StoredRun[] }) {
  if (props.runs.length === 0) return <Empty text="no runs recorded yet" />;
  return (
    <div class="scroll">
      <table>
        <thead>
          <tr>
            <th scope="col">Run</th>
            <th scope="col">Project</th>
            <th scope="col">Workflow</th>
            <th scope="col">Status</th>
            <th scope="col">Current step</th>
            <th scope="col">Last activity</th>
            <th scope="col">Reported cost</th>
            <th scope="col">Tokens in/out</th>
            <th scope="col">Started by</th>
          </tr>
        </thead>
        <tbody>
          {props.runs.map(({ run, costUsd, tokensIn, tokensOut, launchedBy, itemId }) => (
            <tr>
              <td>
                <a href={`/runs/${encodeURIComponent(run.id)}`}>{run.id}</a>
              </td>
              <td>{run.codebase_name ?? run.codebase_id ?? "—"}</td>
              <td>{run.workflow_name}</td>
              <td>
                <Pill text={run.status} />
                {run.owner_observation === "unreachable" && (
                  <Pill text="owner unreachable" tone="failed" />
                )}
              </td>
              <td>
                {run.current_step_name ?? <span class="muted">—</span>}
                {run.total_steps ? <span class="muted"> · {run.total_steps} steps</span> : null}
              </td>
              <td>
                <When at={run.last_activity_at} />
              </td>
              <td>
                <Usd v={costUsd} />
              </td>
              <td>
                <Num v={tokensIn} /> / <Num v={tokensOut} />
              </td>
              <td>
                {launchedBy === "external" ? "outside Mission Control" : launchedBy}
                {itemId ? <span class="muted"> · {itemId}</span> : null}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function RecoveryHistory(props: { model: ReadModel }) {
  const { model } = props;
  const rows = model.app.db
    .query<
      {
        id: string;
        kind: string;
        item_id: string | null;
        run_id: string | null;
        actor: string;
        created_at: string;
        outcome: string;
        params: string;
      },
      []
    >(
      "SELECT id, kind, item_id, run_id, actor, created_at, outcome, params FROM action_intents WHERE kind IN ('resume', 'abandon', 'cancel-for-pause') OR (kind = 'launch' AND json_extract(params, '$.adoptRunId') IS NOT NULL) ORDER BY created_at DESC LIMIT 50",
    )
    .all()
    .filter(
      (r) =>
        (r.run_id ? model.storedRun(r.run_id) !== null : true) &&
        (!r.item_id || model.canSee(safeProject(model, r.item_id))),
    );
  if (rows.length === 0) return <Empty text="no recovery actions yet" />;
  return (
    <table>
      <thead>
        <tr>
          <th scope="col">When</th>
          <th scope="col">Action</th>
          <th scope="col">Run / item</th>
          <th scope="col">By</th>
          <th scope="col">Outcome</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr>
            <td>
              <When at={r.created_at} />
            </td>
            <td>{r.kind === "launch" ? "adopt (launch with adopt_run_id)" : r.kind}</td>
            <td>
              {r.run_id ? <a href={`/runs/${encodeURIComponent(r.run_id)}`}>{r.run_id}</a> : "—"}
              {r.item_id ? <span class="muted"> · {r.item_id}</span> : null}
            </td>
            <td>{r.actor}</td>
            <td>
              <Pill text={r.outcome} />
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function safeProject(model: ReadModel, itemId: string): string | null {
  try {
    return model.app.queue.item(itemId).projectId;
  } catch {
    return null;
  }
}

export function DeveloperPage(props: { ctx: PageContext }) {
  const { model } = props.ctx;
  const runs = model.storedRuns(60);
  const failures = model
    .decisions({ kind: "operator", limit: 30 })
    .filter(
      (d) => d.category === "failure" || d.category === "owner-died" || d.category === "runtime",
    );
  return (
    <Layout ctx={props.ctx} title="Developer">
      <Card title="Workflow runs" wide>
        <RunTable model={model} runs={runs} />
        <SourceNote s={model.runsSnapshot()} />
      </Card>
      <Card title="Errors and failures" wide>
        {failures.length === 0 ? (
          <Empty text="no failures recorded" />
        ) : (
          <ul class="list">
            {failures.map((d) => (
              <li>
                <Pill text={d.status} tone={d.status === "open" ? "failed" : "muted"} />{" "}
                <strong>{d.title}</strong> — {d.why}{" "}
                {d.runId && <a href={`/runs/${encodeURIComponent(d.runId)}`}>run {d.runId}</a>}
              </li>
            ))}
          </ul>
        )}
      </Card>
      <Card title="Pull requests, CI and commits" wide>
        {model.repoData().map((r) => (
          <section class="repo" aria-label={r.project.repo ?? r.project.name}>
            <h3>{r.project.repo}</h3>
            {r.pulls.data && r.pulls.data.length > 0 ? (
              <ul class="list">
                {r.pulls.data.map((pr) => (
                  <li>
                    <Ext href={pr.html_url}>#{pr.number}</Ext> {pr.title}{" "}
                    <span class="muted">
                      {pr.head.ref} → {pr.base.ref} {pr.draft ? "· draft" : "· ready"}
                    </span>{" "}
                    <ChecksSummary
                      checks={pr.checks}
                      error={pr.checksError}
                      blocked={model.blockedChecks(r.project, pr)}
                    />
                  </li>
                ))}
              </ul>
            ) : (
              <Empty text={r.pulls.data ? "no open pull requests" : "pull requests unavailable"} />
            )}
            <SourceNote s={r.pulls} />
            {r.commits.data && r.commits.data.length > 0 ? (
              <ul class="list commits">
                {r.commits.data.slice(0, 5).map((c) => (
                  <li>
                    <Ext href={c.html_url}>
                      <code>{c.sha.slice(0, 7)}</code>
                    </Ext>{" "}
                    {c.commit.message.split("\n")[0]}
                  </li>
                ))}
              </ul>
            ) : null}
            <SourceNote s={r.commits} />
          </section>
        ))}
      </Card>
      <Card title="Completion reports, test reports and artifacts" wide>
        <ReportTable reports={model.reports(20)} empty="no completion reports yet" />
      </Card>
      <Card title="Recovery history" wide>
        <RecoveryHistory model={model} />
      </Card>
    </Layout>
  );
}

export function ActivityPage(props: { ctx: PageContext }) {
  return (
    <Layout ctx={props.ctx} title="Activity">
      <Card title="Chronological activity" wide>
        <ActivityList model={props.ctx.model} limit={200} />
      </Card>
    </Layout>
  );
}

export function RunPage(props: {
  ctx: PageContext;
  stored: StoredRun;
  detail: { data: RunDetail } | { error: string; at: string };
  artifacts: { files: string[] } | { error: string };
}) {
  const { ctx, stored, detail, artifacts } = props;
  const { model } = ctx;
  const run = stored.run;
  const nodes = "data" in detail ? detail.data.run.nodes : null;
  const done = nodes?.filter((n) => n.state === "completed").length ?? null;
  const decisions = model.decisions({ limit: 200 }).filter((d) => d.runId === run.id);
  return (
    <Layout ctx={ctx} title={`Run ${run.id}`}>
      <div class="grid">
        <Card title="Run">
          <dl class="kv">
            <dt>Status</dt>
            <dd>
              <Pill text={run.status} /> {run.outcome ? `outcome ${run.outcome}` : ""}
            </dd>
            <dt>Workflow</dt>
            <dd>{run.workflow_name}</dd>
            <dt>Project</dt>
            <dd>{run.codebase_name ?? run.codebase_id}</dd>
            <dt>Current step</dt>
            <dd>{run.current_step_name ?? "—"}</dd>
            <dt>Progress</dt>
            <dd>
              {nodes && run.total_steps ? (
                <>
                  <progress max={run.total_steps} value={done ?? 0} /> {done} of {run.total_steps}{" "}
                  steps completed
                </>
              ) : (
                <span class="muted">no step data</span>
              )}
            </dd>
            <dt>Started</dt>
            <dd>
              <When at={run.started_at} />
            </dd>
            <dt>Last activity</dt>
            <dd>
              <When at={run.last_activity_at} />
            </dd>
            <dt>Owner</dt>
            <dd>{run.owner_observation ?? "not reported"}</dd>
            <dt>Reported cost</dt>
            <dd>
              <Usd v={stored.costUsd} />
            </dd>
            <dt>Work item</dt>
            <dd>{stored.itemId ?? "—"}</dd>
          </dl>
          <p>
            <Ext href={archonRunUrl(model, run.id)}>Open in Archon</Ext>
          </p>
          <p class="source">
            Source: Archon /api/dashboard/runs · seen <When at={stored.seenAt} />
          </p>
        </Card>
        <Card title="Steps">
          {"error" in detail ? (
            <p class="source unavailable">
              Unavailable — Archon /api/workflows/runs/{run.id} at <When at={detail.at} />:{" "}
              {detail.error}
            </p>
          ) : nodes && nodes.length > 0 ? (
            <ol class="list">
              {nodes.map((n) => (
                <li>
                  <Pill text={n.state} /> {n.node_id}{" "}
                  {n.error ? <span class="error-text">— {n.error}</span> : null}
                </li>
              ))}
            </ol>
          ) : (
            <Empty text="no steps reported" />
          )}
        </Card>
        <Card title="Artifacts">
          {"error" in artifacts ? (
            <p class="source unavailable">Unavailable — Archon artifacts: {artifacts.error}</p>
          ) : artifacts.files.length === 0 ? (
            <Empty text="no artifacts" />
          ) : (
            <ul class="list">
              {artifacts.files.map((f) => (
                <li>
                  <code>{f}</code>
                </li>
              ))}
            </ul>
          )}
        </Card>
        <Card title="Decisions about this run">
          <DecisionList decisions={decisions} empty="none" />
        </Card>
      </div>
      {"data" in detail && detail.data.events.length > 0 && (
        <Card title="Recent events" wide>
          <ol class="feed">
            {detail.data.events.slice(-30).map((e) => (
              <li>
                <When at={e.created_at} /> {e.event_type ?? "event"}
              </li>
            ))}
          </ol>
        </Card>
      )}
    </Layout>
  );
}

export function ReportPage(props: { ctx: PageContext; report: CompletionReport }) {
  const r = props.report;
  return (
    <Layout ctx={props.ctx} title={`Completion report: ${r.itemTitle}`}>
      <div class="grid">
        <Card title="Outcome">
          <dl class="kv">
            <dt>Outcome</dt>
            <dd>
              <Pill text={r.outcome} />
            </dd>
            <dt>Work item</dt>
            <dd>{r.itemId}</dd>
            <dt>Project</dt>
            <dd>{r.projectId}</dd>
            <dt>Run</dt>
            <dd>
              <a href={`/runs/${encodeURIComponent(r.runId)}`}>{r.runId}</a> ({r.workflow})
            </dd>
            <dt>Started / finished</dt>
            <dd>
              <When at={r.startedAt} /> → <When at={r.completedAt} />
            </dd>
            <dt>Runtime</dt>
            <dd>
              <Num v={r.runtimeMinutes} unit="min" />
            </dd>
            <dt>Reported cost</dt>
            <dd>
              <Usd v={r.reportedCostUsd} />
            </dd>
            <dt>Tokens in / out</dt>
            <dd>
              {r.tokensUnknown ? (
                <span class="muted">not reported by the provider</span>
              ) : (
                <>
                  <Num v={r.tokensIn} /> / <Num v={r.tokensOut} />
                </>
              )}
            </dd>
            <dt>Attempts</dt>
            <dd>{r.attempts}</dd>
            <dt>Operator interventions</dt>
            <dd>{r.operatorInterventions}</dd>
          </dl>
          {r.error && (
            <p class="error-text">
              Failed at {r.failingNode ?? "unknown step"}: {r.error}
            </p>
          )}
        </Card>
        <Card title="Steps">
          {r.nodes.length === 0 ? (
            <Empty text="no steps reported" />
          ) : (
            <ol class="list">
              {r.nodes.map((n) => (
                <li>
                  <Pill text={n.state} /> {n.node_id}
                </li>
              ))}
            </ol>
          )}
        </Card>
        <Card title="Artifacts">
          {r.artifacts === null ? (
            <p class="source unavailable">Unavailable: {r.artifactsError}</p>
          ) : r.artifacts.length === 0 ? (
            <Empty text="no artifacts" />
          ) : (
            <ul class="list">
              {r.artifacts.map((f) => (
                <li>
                  <code>{f}</code>
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>
      <Card title="Decisions Mission Control made on its own" wide>
        {r.autonomousDecisions.length === 0 ? (
          <Empty text="none" />
        ) : (
          <ul class="list">
            {r.autonomousDecisions.map((d) => (
              <li>
                <strong>{d.title}</strong> — {d.why}{" "}
                {d.evidence.map((e) => (
                  <Ext href={e.url}>{`[${e.label}]`}</Ext>
                ))}{" "}
                <span class="muted">
                  <When at={d.at} />
                </span>
              </li>
            ))}
          </ul>
        )}
      </Card>
      <p class="source">
        Report written <When at={r.at} />
      </p>
    </Layout>
  );
}
