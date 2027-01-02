import type { Child } from "hono/jsx";
import { REQUIRED_OPERATIONS } from "../../archon/compat.ts";
import type { AttentionItem } from "../../archon/types.ts";
import type { RepoGuardState } from "../../github/guard.ts";
import type { Decision } from "../../orchestrator/decisions.ts";
import { readState } from "../../orchestrator/state.ts";
import { recentAudit } from "../../store/audit.ts";
import { atLeast } from "../auth.ts";
import { activeModeLabel, autonomySummary } from "../data.ts";
import { archonRunUrl } from "./dashboard.tsx";
import {
  archonBlockers,
  Card,
  Empty,
  Ext,
  Form,
  Layout,
  type PageContext,
  Pill,
  SourceNote,
  When,
} from "./ui.tsx";

function ModeForms(props: { ctx: PageContext }) {
  const { ctx } = props;
  const config = ctx.model.app.config;
  const s = readState(ctx.model.app.db);
  const summary = autonomySummary(ctx.model);
  const stop = s.emergencyStop
    ? recentAudit(ctx.model.app.db, 1, { prefix: "emergency-stop.engage" })[0]
    : undefined;
  const allowed = config.autonomy.allowedModes;
  const notOffered = (
    [
      ["timeboxed", "Time-boxed"],
      ["hours", "Operating hours"],
      ["continuous", "Continuous mode"],
    ] as const
  )
    .filter(([mode]) => !allowed.includes(mode))
    .map(([, label]) => label);
  return (
    <>
      <p>
        <Pill text={summary.label} tone={summary.tone} />{" "}
        {s.emergencyStop
          ? stop && (
              <span class="muted">
                set by {stop.actor} <When at={stop.at} />
              </span>
            )
          : s.modeSetBy && (
              <span class="muted">
                set by {s.modeSetBy} <When at={s.modeSetAt} />
              </span>
            )}
      </p>
      {summary.pausedBy && <p class="muted">Paused: {summary.pausedBy}</p>}
      {s.emergencyStop && s.mode !== "disabled" && (
        <p class="muted">
          Mode once the stop is cleared: {activeModeLabel(s, config.autonomy.maxTimeboxHours)}
        </p>
      )}
      {s.mode !== "disabled" && (
        <Form ctx={ctx} action="/actions/mode" class="inline">
          <input type="hidden" name="mode" value="disabled" />
          <button type="submit">Disable autonomy</button>
        </Form>
      )}
      {config.access.readOnly ? (
        <p class="muted">
          Read-only instance: autonomy stays disabled until access.readOnly is turned off in the
          configuration.
        </p>
      ) : (
        <div class="stack">
          {allowed.includes("timeboxed") && (
            <Form ctx={ctx} action="/actions/mode" class="inline">
              <input type="hidden" name="mode" value="timeboxed" />
              <label>
                Time-boxed test for{" "}
                <input
                  type="number"
                  name="hours"
                  min={1}
                  max={config.autonomy.maxTimeboxHours}
                  value="2"
                  required
                />{" "}
                hours
              </label>
              <label>
                <input type="checkbox" name="confirm" value="true" required /> confirm
              </label>
              <button type="submit">Start time-boxed run</button>
            </Form>
          )}
          {allowed.includes("hours") && (
            <Form ctx={ctx} action="/actions/mode" class="inline">
              <input type="hidden" name="mode" value="hours" />
              <label>
                <input type="checkbox" name="confirm" value="true" required /> confirm
              </label>
              <button type="submit" disabled={config.orchestrator.operatingHours.length === 0}>
                Operating hours
              </button>
              {config.orchestrator.operatingHours.length === 0 && (
                <span class="muted"> needs orchestrator.operatingHours in the configuration</span>
              )}
            </Form>
          )}
          {allowed.includes("continuous") && (
            <Form ctx={ctx} action="/actions/mode" class="inline">
              <input type="hidden" name="mode" value="continuous" />
              <label>
                <input type="checkbox" name="confirm" value="true" required /> I explicitly activate
                continuous autonomous mode
              </label>
              <button type="submit" class="danger">
                Continuous mode
              </button>
            </Form>
          )}
          {notOffered.length > 0 && (
            <p class="muted">
              Not offered by this installation's policy (autonomy.allowedModes):{" "}
              {notOffered.join(", ")}.
            </p>
          )}
        </div>
      )}
    </>
  );
}

function StopForms(props: { ctx: PageContext }) {
  const { ctx } = props;
  const s = readState(ctx.model.app.db);
  return (
    <div class="stack">
      {s.emergencyStop ? (
        <Form ctx={ctx} action="/actions/emergency-stop">
          <input type="hidden" name="stop" value="false" />
          <p>Engaged: {s.stopReason}</p>
          <button type="submit">Clear emergency stop</button>
        </Form>
      ) : (
        <Form ctx={ctx} action="/actions/emergency-stop" class="inline">
          <input type="hidden" name="stop" value="true" />
          <label>
            Reason <input name="reason" required maxlength={200} />
          </label>
          <button type="submit" class="danger">
            Emergency stop
          </button>
        </Form>
      )}
      <p class="muted">
        The emergency stop stops Mission Control starting runs and enforcing Drafts on its own;
        operator answers on Decisions still go through. It does not stop runs already in Archon;
        that is a separate, confirmed step:
      </p>
      <Form ctx={ctx} action="/actions/orchestrator" class="inline">
        <input type="hidden" name="type" value="cancelLaunchedRuns" />
        <label>
          <input type="checkbox" name="confirm" value="true" required /> cancel every running run
          Mission Control launched (worktrees and branches are kept)
        </label>
        <button type="submit" class="danger">
          Cancel launched runs
        </button>
      </Form>
      <Form ctx={ctx} action="/actions/tick" class="inline">
        <button type="submit">Refresh and evaluate now</button>
      </Form>
      <p class="muted">
        Pause single work packages in the <a href="/queue">Backlog</a> and whole projects under
        Project priorities below.
      </p>
    </div>
  );
}

const REPO_STATE_TONE: Record<RepoGuardState, string> = {
  "never read": "muted",
  failing: "failed",
  stale: "blocked",
  ok: "completed",
};

function DraftGuardStatus(props: { ctx: PageContext }) {
  const { status, state, repos } = props.ctx.model.draftGuard();
  if (status === "off")
    return (
      <p>
        <Pill text="off" tone="cancelled" /> The Draft guard reads and writes nothing: there is no
        GitHub token, or both <code>actions.enforceDraft</code> and{" "}
        <code>actions.rewriteClosingKeywords</code> are off.
      </p>
    );
  const failing = state.consecutiveFailures > 0;
  return (
    <>
      <p>
        <Pill
          text={failing ? `${status}, failing` : status}
          tone={failing ? "failed" : status === "active" ? "active" : "paused"}
        />
      </p>
      <ul class="list">
        <li>
          Last run: <When at={state.lastRunAt} />
        </li>
        <li>
          Last success: <When at={state.lastSuccessAt} />
        </li>
        <li>Consecutive failures: {state.consecutiveFailures}</li>
        {state.lastError && <li>Last error: {state.lastError}</li>}
        {state.nextAttemptAt && (
          <li>
            Next attempt: <When at={state.nextAttemptAt} />
          </li>
        )}
        <li>Lease holder: {state.leaseOwner ?? "none"}</li>
      </ul>
      {repos.length === 0 ? (
        <Empty text="no repository configured" />
      ) : (
        <ul class="list">
          {repos.map(({ repo, state: repoState, observed, stale, backoff, pullBackoff }) => (
            <li>
              <Pill text={repoState} tone={REPO_STATE_TONE[repoState]} /> {repo}:{" "}
              {observed ? (
                <>
                  {observed.governedNotDraft} governed pull request(s) not Draft
                  {observed.ambiguousNotDraft > 0 && (
                    <>
                      , {observed.ambiguousNotDraft} with ambiguous provenance (see{" "}
                      <a href="/decisions">Decisions</a>)
                    </>
                  )}{" "}
                  at <When at={observed.readAt} />
                </>
              ) : (
                "never read successfully"
              )}
              {stale && ", not read by the last run"}
              {backoff && (
                <>
                  ; last read failed: {backoff.error}; next read <When at={backoff.nextReadAt} />
                </>
              )}
              {pullBackoff.map((b) => (
                <>
                  ; last write to #{b.number} failed: {b.error}; next attempt{" "}
                  <When at={b.nextAttemptAt} />
                </>
              ))}
            </li>
          ))}
        </ul>
      )}
      <p class="muted">
        Its own loop, independent of the orchestrator and of Archon. It writes only to pull requests
        Mission Control's own runs produced; under the emergency stop or read-only it keeps reading
        and shows what it would restore.
      </p>
    </>
  );
}

function Compatibility(props: { ctx: PageContext }) {
  const { ctx } = props;
  const compat = ctx.model.compat();
  const r = compat.data;
  return (
    <>
      {r ? (
        <>
          <p>
            Archon {r.version ?? "(version not reported)"}{" "}
            {r.versionTested ? (
              <Pill text="tested" tone="completed" />
            ) : r.versionAcknowledged ? (
              <Pill text="acknowledged by operator" tone="running" />
            ) : (
              <Pill text="untested: actions disabled" tone="blocked" />
            )}
          </p>
          {r.reachable && !r.versionTested && !r.versionAcknowledged && r.version && (
            <Form ctx={ctx} action="/actions/acknowledge-version" class="inline">
              <input type="hidden" name="version" value={r.version} />
              <label>
                <input type="checkbox" name="confirm" value="true" required /> I reviewed the
                compatibility notes for this version
              </label>
              <button type="submit">Enable actions on {r.version}</button>
            </Form>
          )}
          <details>
            <summary>Interfaces used ({REQUIRED_OPERATIONS.length})</summary>
            <table>
              <tbody>
                {REQUIRED_OPERATIONS.map((op) => (
                  <tr>
                    <td>
                      <code>
                        {op.method} {op.path}
                      </code>
                    </td>
                    <td>{op.kind}</td>
                    <td>
                      {r.available[op.id] ? "available" : <Pill text="missing" tone="failed" />}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </details>
        </>
      ) : (
        <Empty text="not probed yet" />
      )}
      <SourceNote s={compat} />
    </>
  );
}

function Limits(props: { ctx: PageContext }) {
  const c = props.ctx.model.app.config;
  const b = c.orchestrator.budgets;
  return (
    <>
      <table>
        <caption>Enforced by Mission Control at launch (configuration)</caption>
        <tbody>
          <tr>
            <th scope="row">Slots heavy / medium / light</th>
            <td>
              {c.resources.slots.heavy} / {c.resources.slots.medium} / {c.resources.slots.light}
            </td>
          </tr>
          <tr>
            <th scope="row">Reserve for OS and services</th>
            <td>
              {c.resources.reserve.memMiB} MiB memory, {c.resources.reserve.cpuCores} cores,{" "}
              {c.resources.reserve.diskMiB} MiB disk
            </td>
          </tr>
          <tr>
            <th scope="row">Max load ratio</th>
            <td>{c.resources.maxLoadRatio}</td>
          </tr>
          <tr>
            <th scope="row">PID headroom</th>
            <td>
              ≥ {Math.round(c.health.minPidHeadroomRatio * 100)}% and ≥{" "}
              {c.health.minPidHeadroomAbsolute} tasks
            </td>
          </tr>
          <tr>
            <th scope="row">Max zombies</th>
            <td>{c.health.maxZombies}</td>
          </tr>
          <tr>
            <th scope="row">Budgets</th>
            <td>
              {b.perDayMaxLaunches} launches/day · {b.perItemMaxRuntimeMin} min/item
              {b.perItemMaxCostUsd !== undefined && ` · $${b.perItemMaxCostUsd}/item`}
              {b.perDayMaxCostUsd !== undefined && ` · $${b.perDayMaxCostUsd}/day`} (reported cost)
            </td>
          </tr>
        </tbody>
      </table>
      <p class="muted">
        Advisory only: resource use of runs already inside Archon. Mission Control never stops
        running work to free capacity; it refuses new starts instead.
      </p>
    </>
  );
}

function ProjectPriorities(props: { ctx: PageContext }) {
  const { ctx } = props;
  const projects = ctx.model.projects();
  if (projects.length === 0) return <Empty text="no projects configured" />;
  const act = (projectId: string, fields: Record<string, string>, label: string, aria: string) => (
    <Form ctx={ctx} action="/actions/queue" class="inline">
      <input type="hidden" name="projectId" value={projectId} />
      {Object.entries(fields).map(([k, v]) => (
        <input type="hidden" name={k} value={v} />
      ))}
      <button type="submit" aria-label={aria}>
        {label}
      </button>
    </Form>
  );
  return (
    <table>
      <thead>
        <tr>
          <th scope="col">Project</th>
          <th scope="col">Realm</th>
          <th scope="col">Priority</th>
          <th scope="col">Actions</th>
        </tr>
      </thead>
      <tbody>
        {projects.map((p) => (
          <tr>
            <td>
              {p.name} {p.paused && <Pill text="paused" tone="blocked" />}
            </td>
            <td>{p.realm}</td>
            <td>
              {p.priority}
              {p.priority !== p.configuredPriority && (
                <span class="muted"> (configured {p.configuredPriority})</span>
              )}
            </td>
            <td class="actions">
              {act(p.id, { type: "moveProject", direction: "up" }, "↑", `Move ${p.name} up`)}
              {act(p.id, { type: "moveProject", direction: "down" }, "↓", `Move ${p.name} down`)}
              {act(
                p.id,
                { type: "pauseProject", paused: String(!p.paused) },
                p.paused ? "Resume" : "Pause",
                `${p.paused ? "Resume" : "Pause"} ${p.name}`,
              )}
              <Form ctx={ctx} action="/actions/queue" class="inline">
                <input type="hidden" name="type" value="setProjectPriority" />
                <input type="hidden" name="projectId" value={p.id} />
                <input
                  type="number"
                  name="priority"
                  min={0}
                  max={100}
                  value={String(p.priority)}
                  aria-label={`Priority of ${p.name}`}
                />
                <button type="submit">Set</button>
              </Form>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function Permissions(props: { ctx: PageContext; githubRead: boolean; githubWrite: boolean }) {
  const c = props.ctx.model.app.config;
  return (
    <>
      <p>
        Sign-in mode: <strong>{c.auth.mode}</strong>
        {c.auth.mode === "local" && " (single local operator, loopback only)"}
      </p>
      {c.auth.mode === "token" && (
        <table>
          <thead>
            <tr>
              <th scope="col">User</th>
              <th scope="col">Role</th>
              <th scope="col">Realms</th>
            </tr>
          </thead>
          <tbody>
            {c.auth.users.map((u) => (
              <tr>
                <td>{u.name}</td>
                <td>{u.role}</td>
                <td>{u.realms.join(", ")}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <ul class="list">
        <li>GitHub read token: {props.githubRead ? "configured" : "not configured"}</li>
        <li>
          GitHub write token: {props.githubWrite ? "configured" : "not configured (read-only)"}
        </li>
        <li>Restore Draft on governed PRs: {c.actions.enforceDraft ? "on" : "off"}</li>
        <li>
          Rewrite closing keywords to “Refs”: {c.actions.rewriteClosingKeywords ? "on" : "off"}
        </li>
        <li>Create GitHub issues from requests: {c.actions.createIssues ? "on" : "off"}</li>
        <li>Merge, mark ready, release, deploy: never (not implemented)</li>
      </ul>
    </>
  );
}

export function OperatorPage(props: {
  ctx: PageContext;
  githubRead: boolean;
  githubWrite: boolean;
}) {
  const { ctx } = props;
  const audit = ctx.model.audit(40);
  return (
    <Layout ctx={ctx} title="Operator">
      <div class="grid">
        <Card title="Autonomy mode">
          <ModeForms ctx={ctx} />
        </Card>
        <Card title="Stop and emergency stop">
          <StopForms ctx={ctx} />
        </Card>
        <Card title="Draft guard">
          <DraftGuardStatus ctx={ctx} />
        </Card>
        <Card title="Archon compatibility">
          <Compatibility ctx={ctx} />
        </Card>
        <Card title="Resource limits">
          <Limits ctx={ctx} />
        </Card>
        <Card title="Permissions">
          <Permissions ctx={ctx} githubRead={props.githubRead} githubWrite={props.githubWrite} />
        </Card>
      </div>
      <Card title="Project priorities" wide>
        <ProjectPriorities ctx={ctx} />
      </Card>
      <Card title="Audit history" wide>
        {audit.length === 0 ? (
          <Empty text="no audited actions yet" />
        ) : (
          <ol class="feed">
            {audit.map((a) => (
              <li>
                <When at={a.at} /> <Pill text={a.outcome} /> {a.action} {a.target ?? ""}{" "}
                <span class="muted">
                  by {a.actor} ({a.actor_kind})
                </span>
              </li>
            ))}
          </ol>
        )}
      </Card>
    </Layout>
  );
}

function DecisionActions(props: { ctx: PageContext; d: Decision; gate: AttentionItem | null }) {
  const { ctx, d } = props;
  const run = (type: string, extra: Record<string, string> = {}) => ({
    type,
    runId: d.runId ?? "",
    ...extra,
  });
  const form = (fields: Record<string, string>, body: Child, label: string, danger = false) => (
    <Form ctx={ctx} action="/actions/orchestrator" class="inline">
      {Object.entries(fields).map(([k, v]) => (
        <input type="hidden" name={k} value={v} />
      ))}
      <input type="hidden" name="decisionId" value={d.id} />
      {body}
      <button type="submit" class={danger ? "danger" : undefined}>
        {label}
      </button>
    </Form>
  );
  const blocked = d.runId ? archonBlockers(ctx.model)[0] : undefined;
  return (
    <div class="actions">
      {blocked && (
        <p class="muted">
          Act on this run in Archon — Mission Control cannot send it there now: {blocked}.
        </p>
      )}
      {!blocked && d.category === "gate" && d.runId && (
        <>
          {form(
            run("approve"),
            <input name="comment" placeholder="comment (optional)" />,
            "Approve",
          )}
          {form(run("reject"), <input name="reason" placeholder="reason (optional)" />, "Reject")}
          {props.gate?.occurrence &&
            form(
              run("answer", { occurrence: props.gate.occurrence }),
              props.gate.options?.length ? (
                <>
                  <fieldset class="choices">
                    <legend>Archon's options</legend>
                    {props.gate.options.map((o) => (
                      <label>
                        <input type="radio" name="choose" value={o.id} required /> {o.label}
                        {o.does && <span class="muted"> — {o.does}</span>}
                      </label>
                    ))}
                  </fieldset>
                  <input name="text" placeholder="note (optional)" />
                </>
              ) : (
                <input name="text" required placeholder="answer" />
              ),
              "Answer",
            )}
        </>
      )}
      {!blocked &&
        (d.category === "failure" || d.category === "auto-resume") &&
        d.runId &&
        form(run("resume"), null, "Resume run")}
      {!blocked &&
        (d.category === "owner-died" || d.category === "runtime" || d.category === "recovery") &&
        d.runId &&
        form(
          run("abandon"),
          <label>
            <input type="checkbox" name="confirm" value="true" required /> back up the run
            completely, then abandon (refused without a backup)
          </label>,
          "Abandon run",
          true,
        )}
      {!blocked &&
        (d.category === "owner-died" || d.category === "failure") &&
        d.runId &&
        d.itemId &&
        form(
          run("recover"),
          <label>
            <input type="checkbox" name="confirm" value="true" required /> read Archon again, back
            up the run completely, then resume or adopt it as its resume check decides
          </label>,
          "Recover run",
        )}
      {d.itemId &&
        d.category !== "launch-unconfirmed" &&
        form({ type: "requeue", itemId: d.itemId }, null, "Requeue item (adopts the run's work)")}
      {d.category === "gate" ? (
        <p class="muted">Closes on its own once Archon no longer waits for an answer.</p>
      ) : d.category === "launch-unconfirmed" ? (
        <p class="muted">
          Closes once Archon's search answers; the item stays reserved until then.
        </p>
      ) : d.category === "ci-blocked" ? (
        <p class="muted">
          Closes on its own once no blocked entry with this reason remains (
          <a href="/ci">{"CI & limits"}</a>).
        </p>
      ) : (
        form(
          { type: "dismissDecision", decisionId: d.id },
          <input name="note" required placeholder="resolution note" />,
          "Resolve",
        )
      )}
    </div>
  );
}

export function DecisionsPage(props: { ctx: PageContext }) {
  const { ctx } = props;
  const { model } = ctx;
  const operator = atLeast(ctx.user, "operator");
  const open = model.decisions({ status: "open", kind: "operator" });
  const auto = model.decisions({ kind: "autonomous", limit: 100 });
  const resolved = model.decisions({ status: "resolved", kind: "operator", limit: 30 });
  const attention = model.attention().data ?? [];
  return (
    <Layout ctx={ctx} title="Decisions">
      <Card title="Waiting for an operator" wide>
        {open.length === 0 ? (
          <Empty text="nothing waits for an operator" />
        ) : (
          <ul class="decisions">
            {open.map((d) => (
              <li>
                <h3>
                  <Pill text={d.category} tone="blocked" /> {d.title}
                </h3>
                <p>{d.why}</p>
                <p class="muted">
                  raised <When at={d.at} />
                  {d.itemId && (
                    <>
                      {" · "}
                      <a href={`/items/${encodeURIComponent(d.itemId)}`}>item {d.itemId}</a>
                    </>
                  )}
                  {d.runId && (
                    <>
                      {" · "}
                      <a href={`/runs/${encodeURIComponent(d.runId)}`}>run {d.runId}</a> ·{" "}
                      <Ext href={archonRunUrl(model, d.runId)}>Archon</Ext>
                    </>
                  )}
                </p>
                {d.evidence.length > 0 && (
                  <p>
                    Evidence:{" "}
                    {d.evidence.map((e) => (
                      <>
                        <Ext href={e.url}>{e.label}</Ext>
                        {e.detail ? ` (${e.detail})` : ""}{" "}
                      </>
                    ))}
                  </p>
                )}
                {operator && (
                  <DecisionActions
                    ctx={ctx}
                    d={d}
                    gate={attention.find((a) => a.runId === d.runId) ?? null}
                  />
                )}
              </li>
            ))}
          </ul>
        )}
      </Card>
      <Card title="Decided autonomously (what, why, evidence)" wide>
        {auto.length === 0 ? (
          <Empty text="Mission Control has not decided anything on its own yet" />
        ) : (
          <ul class="decisions">
            {auto.map((d) => (
              <li>
                <h3>
                  <Pill text={d.category} tone="muted" /> {d.title}
                </h3>
                <p>{d.why}</p>
                <p class="muted">
                  <When at={d.at} />{" "}
                  {d.itemId && (
                    <>
                      <a href={`/items/${encodeURIComponent(d.itemId)}`}>item {d.itemId}</a>{" "}
                    </>
                  )}
                  {d.evidence.map((e) => (
                    <>
                      <Ext href={e.url}>{`[${e.label}]`}</Ext>
                      {e.detail ? ` ${e.detail}` : ""}{" "}
                    </>
                  ))}
                </p>
              </li>
            ))}
          </ul>
        )}
      </Card>
      <Card title="Recently resolved" wide>
        {resolved.length === 0 ? (
          <Empty text="none" />
        ) : (
          <ul class="list">
            {resolved.map((d) => (
              <li>
                {d.title} — {d.resolution}{" "}
                <span class="muted">
                  by {d.resolvedBy} <When at={d.resolvedAt} />
                </span>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </Layout>
  );
}
