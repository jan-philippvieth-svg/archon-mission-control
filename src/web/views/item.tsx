import type { Decision } from "../../orchestrator/decisions.ts";
import type { ItemTrace } from "../data.ts";
import { Card, Empty, Ext, Layout, type PageContext, Pill, When } from "./ui.tsx";

function DecisionList(props: { decisions: Decision[] }) {
  return (
    <ul class="decisions">
      {props.decisions.map((d) => (
        <li>
          <h3>
            <Pill
              text={d.category}
              tone={d.status === "open" && d.kind === "operator" ? "blocked" : "muted"}
            />{" "}
            {d.title}
          </h3>
          <p>{d.why}</p>
          <p class="muted">
            {d.kind === "autonomous" ? "decided by Mission Control" : "for an operator"},{" "}
            <When at={d.at} />
            {d.status === "resolved" && d.kind === "operator" && (
              <>
                {" "}
                · resolved by {d.resolvedBy} <When at={d.resolvedAt} />: {d.resolution}
              </>
            )}
            {d.runId && (
              <>
                {" · "}
                <a href={`/runs/${encodeURIComponent(d.runId)}`}>run {d.runId}</a>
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
        </li>
      ))}
    </ul>
  );
}

export function ItemPage(props: { ctx: PageContext; trace: ItemTrace }) {
  const { ctx, trace } = props;
  const { item } = trace;
  const open = trace.decisions.filter((d) => d.status === "open" && d.kind === "operator");
  return (
    <Layout ctx={ctx} title={`Work item: ${item.title}`}>
      <div class="grid">
        <Card title="Work item">
          <dl class="kv">
            <dt>Id</dt>
            <dd>
              {item.id} (<a href={`/queue#${encodeURIComponent(item.id)}`}>Backlog</a>)
            </dd>
            <dt>Project</dt>
            <dd>{trace.project?.name ?? item.projectId}</dd>
            <dt>State</dt>
            <dd>
              <Pill text={item.state.replaceAll("_", " ")} />
              {item.paused && " · paused"}
              {item.pinned && " · pinned"}
              {item.deferredUntil && ` · deferred until ${item.deferredUntil}`}
            </dd>
            <dt>Class</dt>
            <dd>{item.taskClass}</dd>
            <dt>Current run</dt>
            <dd>
              {item.currentRunId ? (
                <a href={`/runs/${encodeURIComponent(item.currentRunId)}`}>{item.currentRunId}</a>
              ) : (
                "none"
              )}
            </dd>
            {item.issueUrl && (
              <>
                <dt>Issue</dt>
                <dd>
                  <Ext href={item.issueUrl}>{`#${item.issueNumber}`}</Ext>
                </dd>
              </>
            )}
            <dt>Created</dt>
            <dd>
              by {item.createdBy} <When at={item.createdAt} />
            </dd>
          </dl>
        </Card>
        <Card title="Why it does not start now">
          {item.state !== "queued" ? (
            <p class="muted">It is {item.state.replaceAll("_", " ")}, not queued.</p>
          ) : trace.waiting.length === 0 ? (
            <p>Nothing holds it: it starts when it is next and autonomy is active.</p>
          ) : (
            <ul class="list">
              {trace.waiting.map((r) => (
                <li class="waiting">{r}</li>
              ))}
            </ul>
          )}
          {trace.projectDecisions.length > 0 && (
            <>
              <h3>Open decisions about the whole project</h3>
              <DecisionList decisions={trace.projectDecisions} />
            </>
          )}
        </Card>
      </div>
      <Card title="Waiting for an operator" wide>
        {open.length === 0 ? (
          <Empty text="nothing about this item waits for an operator" />
        ) : (
          <>
            <DecisionList decisions={open} />
            <p>
              <a href="/decisions">Act on them in Decisions</a>
            </p>
          </>
        )}
      </Card>
      <div class="grid">
        <Card title="Runs">
          {trace.runs.length === 0 ? (
            <Empty text="no run yet" />
          ) : (
            <ul class="list">
              {trace.runs.map((r) => (
                <li>
                  <a href={`/runs/${encodeURIComponent(r.run.id)}`}>{r.run.id}</a>{" "}
                  <Pill text={r.run.status} /> {r.run.workflow_name}, launched by {r.launchedBy},{" "}
                  <When at={r.run.started_at} />
                </li>
              ))}
            </ul>
          )}
        </Card>
        <Card title="Completion reports">
          {trace.reports.length === 0 ? (
            <Empty text="no completion report yet" />
          ) : (
            <ul class="list">
              {trace.reports.map((r) => (
                <li>
                  <a href={`/reports/${encodeURIComponent(r.id)}`}>{r.id}</a>{" "}
                  <Pill text={r.outcome} /> run {r.runId}, <When at={r.at} />
                </li>
              ))}
            </ul>
          )}
        </Card>
        <Card title="Backups before cancel and abandon">
          {trace.backups.length === 0 ? (
            <Empty text="no backup recorded" />
          ) : (
            <ul class="list">
              {trace.backups.map((b) => (
                <li>
                  <When at={b.at} /> {b.action}
                  {b.runId && ` of run ${b.runId}`}: <code>{b.location}</code>
                </li>
              ))}
            </ul>
          )}
        </Card>
        <Card title="Archon actions (intents)">
          {trace.intents.length === 0 ? (
            <Empty text="nothing sent to Archon for this item" />
          ) : (
            <ul class="list">
              {trace.intents.map((i) => (
                <li>
                  <When at={i.createdAt} /> {i.kind}
                  {i.runId && ` ${i.runId}`} <Pill text={i.outcome} /> by {i.actor} ({i.actorKind})
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>
      <Card title="Decisions" wide>
        {trace.decisions.length === 0 ? (
          <Empty text="no decision about this item yet" />
        ) : (
          <DecisionList decisions={trace.decisions} />
        )}
      </Card>
      <Card title="Trace (oldest first)" wide>
        <ol class="feed">
          {trace.entries.map((e) => (
            <li data-kind={e.kind}>
              <When at={e.at} /> <Pill text={e.kind} tone="muted" />{" "}
              {e.href ? <a href={e.href}>{e.text}</a> : e.text}{" "}
              <span class="muted">by {e.actor}</span>
              {e.detail && <div class="muted">{e.detail}</div>}
            </li>
          ))}
        </ol>
      </Card>
    </Layout>
  );
}
