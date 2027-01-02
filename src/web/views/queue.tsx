import {
  operatorStartReasons,
  type QueueEntry,
  type QueueView,
  strategyOverridable,
} from "../../orchestrator/planner.ts";
import type { Figure } from "../../scheduler/estimate.ts";
import { texts } from "../../scheduler/reason.ts";
import { atLeast } from "../auth.ts";
import { Card, Empty, Form, Layout, Num, type PageContext, Pill, When } from "./ui.tsx";

function Fig(props: { f: Figure | null; unit: string }) {
  if (!props.f) return <span class="muted">no data</span>;
  return (
    <span title={props.f.basis}>
      {props.f.value.toLocaleString("en-US", { maximumFractionDigits: 2 })} {props.unit}{" "}
      <span class="muted">({props.f.basis})</span>
    </span>
  );
}

const MOVE_HINT =
  "Moves past the neighbour, and past every item that shares its priority: tied items move as a group.";

/** One operator action button; the queue command travels in hidden fields. */
function Act(props: {
  ctx: PageContext;
  label: string;
  fields: Record<string, string>;
  aria?: string;
  title?: string;
  danger?: boolean;
}) {
  return (
    <Form ctx={props.ctx} action="/actions/queue" class="inline">
      {Object.entries(props.fields).map(([k, v]) => (
        <input type="hidden" name={k} value={v} />
      ))}
      <button
        type="submit"
        class={props.danger ? "danger" : undefined}
        aria-label={props.aria}
        title={props.title}
      >
        {props.label}
      </button>
    </Form>
  );
}

function Capacity(props: { view: QueueView; ctx: PageContext }) {
  const { view, ctx } = props;
  const h = ctx.model.app.health();
  const reserve = ctx.model.app.config.resources.reserve;
  return (
    <>
      <table>
        <caption>Slots (dynamic admission; a heavy task excludes medium ones)</caption>
        <thead>
          <tr>
            <th scope="col">Class</th>
            <th scope="col">Used</th>
            <th scope="col">Cap</th>
          </tr>
        </thead>
        <tbody>
          {(["heavy", "medium", "light"] as const).map((c) => (
            <tr>
              <td>{c}</td>
              <td>{view.admission.slots[c].used}</td>
              <td>{view.admission.slots[c].cap}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {h ? (
        <dl class="stats small">
          <div>
            <dt>memory available</dt>
            <dd>
              <Num v={h.sample.memory.availableMiB} unit="MiB" />
            </dd>
          </div>
          <div>
            <dt>reserved for OS/services</dt>
            <dd>{reserve.memMiB} MiB</dd>
          </div>
          <div>
            <dt>load (1 min) / cores</dt>
            <dd>
              <Num v={h.sample.cpu.load1} digits={2} /> / <Num v={h.sample.cpu.cores} />
            </dd>
          </div>
          <div>
            <dt>PID headroom</dt>
            <dd>
              <Num v={h.headroom} /> <span class="muted">(needs {h.requiredHeadroom ?? "?"})</span>
            </dd>
          </div>
        </dl>
      ) : (
        <Empty text="no host measurement yet" />
      )}
      {view.globalBlockers.length > 0 && (
        <ul class="alerts">
          {view.globalBlockers.map((b) => (
            <li class="warning">{b}</li>
          ))}
        </ul>
      )}
      <h3>Running work</h3>
      {view.running.length === 0 ? (
        <Empty text="nothing running" />
      ) : (
        <ul class="list">
          {view.running.map((w) => (
            <li>
              {w.label} <Pill text={w.taskClass} tone="muted" />
              {w.phase && <Pill text={w.phase.replaceAll("_", " ")} tone="running" />}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

function Priority(props: { e: QueueEntry }) {
  const p = props.e.priority;
  return (
    <div class="priority">
      <p>
        <strong>{p.effective}</strong> effective —{" "}
        <span class={`winner ${p.winner}`}>{p.explanation}</span>
      </p>
      <details>
        <summary>
          Recommended {p.recommended} (Mission Control, from Archon + GitHub data) · manual{" "}
          {p.manual ?? "none"} · aging +{p.aging}
        </summary>
        <ul>
          {p.components.map((c) => (
            <li>
              {c.label}: {c.value > 0 ? `+${c.value}` : c.value}{" "}
              <span class="muted">({c.source})</span>
            </li>
          ))}
        </ul>
      </details>
    </div>
  );
}

function ItemRow(props: {
  ctx: PageContext;
  e: QueueEntry;
  index: number;
  operator: boolean;
  others: QueueEntry[];
}) {
  const { ctx, e, operator } = props;
  const item = e.item;
  const reasons = e.admission?.reasons ?? e.blockers;
  const startReasons = operatorStartReasons(e);
  const heldByStrategyOnly = strategyOverridable(e);
  const strategy = e.admission?.strategy;
  return (
    <li
      id={item.id}
      class={e.isNext ? "item next" : "item"}
      data-item-id={item.id}
      tabindex={operator ? 0 : undefined}
      aria-label={`${props.index + 1}. ${item.title}`}
    >
      <div class="item-head">
        <span class="rank">{props.index + 1}</span>
        <div>
          <h3>
            {item.title}{" "}
            {item.issueUrl && (
              <a href={item.issueUrl} rel="noreferrer noopener" target="_blank">
                #{item.issueNumber}
              </a>
            )}
          </h3>
          <p class="muted">
            <a href={`/items/${encodeURIComponent(item.id)}`}>{item.id}</a> ·{" "}
            {e.project?.name ?? item.projectId} · {item.taskClass}
            {item.pinned && " · pinned"}
            {item.paused && " · paused"}
            {item.deferredUntil && ` · deferred until ${item.deferredUntil.slice(0, 16)}`}
            {item.dependsOn.length > 0 && ` · depends on ${item.dependsOn.join(", ")}`}
          </p>
        </div>
        {e.isNext && <Pill text="next to start" tone="running" />}
      </div>
      <Priority e={e} />
      {reasons.length > 0 ? (
        <p class="waiting">
          {heldByStrategyOnly && strategy?.verdict === "downsize"
            ? "Downsize suggested"
            : "Waiting"}
          : {texts(reasons).join("; ")}
          {strategy?.until && (
            <>
              {" "}
              (until <When at={strategy.until} />)
            </>
          )}
        </p>
      ) : (
        <p class="muted">startable when autonomy allows</p>
      )}
      <details>
        <summary>Forecast</summary>
        <ul>
          <li>
            runtime <Fig f={e.estimate.runtimeMin} unit="min" />
          </li>
          <li>
            tokens <Fig f={e.estimate.tokens} unit="" />
          </li>
          <li>
            reported cost <Fig f={e.estimate.costUsd} unit="USD" />
          </li>
          <li>
            CPU <Fig f={e.estimate.cpuCores} unit="cores" /> · memory{" "}
            <Fig f={e.estimate.memMiB} unit="MiB" /> · disk{" "}
            <Fig f={e.estimate.diskMiB} unit="MiB" />
          </li>
        </ul>
      </details>
      {operator && (
        <div class="actions">
          <Act
            ctx={ctx}
            label="↑"
            aria={`Move ${item.title} up`}
            title={MOVE_HINT}
            fields={{ type: "move", itemId: item.id, direction: "up" }}
          />
          <Act
            ctx={ctx}
            label="↓"
            aria={`Move ${item.title} down`}
            title={MOVE_HINT}
            fields={{ type: "move", itemId: item.id, direction: "down" }}
          />
          <Act
            ctx={ctx}
            label={item.pinned ? "Unpin" : "Pin"}
            fields={{ type: "pin", itemId: item.id, pinned: String(!item.pinned) }}
          />
          <Act
            ctx={ctx}
            label={item.paused ? "Resume" : "Pause"}
            fields={{ type: "pause", itemId: item.id, paused: String(!item.paused) }}
          />
          {item.manualScore !== null && (
            <Act
              ctx={ctx}
              label="Clear override"
              fields={{ type: "clearOverride", itemId: item.id }}
            />
          )}
          <Form ctx={ctx} action="/actions/queue" class="inline">
            <input type="hidden" name="type" value="defer" />
            <input type="hidden" name="itemId" value={item.id} />
            <label>
              Defer until (UTC) <input type="datetime-local" name="until" />
            </label>
            <button type="submit">Defer</button>
          </Form>
          {item.deferredUntil && (
            <Act ctx={ctx} label="Undefer" fields={{ type: "defer", itemId: item.id, until: "" }} />
          )}
          {props.others.length > 0 && (
            <Form ctx={ctx} action="/actions/queue" class="inline">
              <input type="hidden" name="type" value="addDependency" />
              <input type="hidden" name="itemId" value={item.id} />
              <label>
                Depends on{" "}
                <select name="dependsOn">
                  {props.others.map((o) => (
                    <option value={o.item.id}>{o.item.title}</option>
                  ))}
                </select>
              </label>
              <button type="submit">Add</button>
            </Form>
          )}
          {item.dependsOn.map((d) => (
            <Act
              ctx={ctx}
              label={`Remove dependency ${d}`}
              fields={{ type: "removeDependency", itemId: item.id, dependsOn: d }}
            />
          ))}
          <Form ctx={ctx} action="/actions/orchestrator" class="inline">
            <input type="hidden" name="type" value="start" />
            <input type="hidden" name="itemId" value={item.id} />
            {heldByStrategyOnly ? (
              <>
                <input type="hidden" name="overrideStrategy" value="true" />
                <button type="submit">Start (override strategy)</button>
              </>
            ) : (
              <button type="submit" disabled={startReasons.length > 0}>
                Start now
              </button>
            )}
            {strategy?.paid && (
              <span class="muted">
                {" "}
                no override: this start could spend paid GitHub Actions minutes
              </span>
            )}
          </Form>
          <Form ctx={ctx} action="/actions/queue" class="inline">
            <input type="hidden" name="type" value="drop" />
            <input type="hidden" name="itemId" value={item.id} />
            <label>
              <input type="checkbox" required /> drop "{item.title}" from the backlog (the dashboard
              offers no undo)
            </label>
            <button type="submit" class="danger">
              Drop
            </button>
          </Form>
        </div>
      )}
    </li>
  );
}

function ActiveItems(props: { ctx: PageContext; view: QueueView; operator: boolean }) {
  const { ctx, view } = props;
  if (view.active.length === 0) return <Empty text="no active work packages" />;
  return (
    <ul class="list">
      {view.active.map((e) => (
        <li>
          <a href={`/items/${encodeURIComponent(e.item.id)}`}>
            <strong>{e.item.title}</strong>
          </a>{" "}
          <Pill text={e.item.state.replaceAll("_", " ")} />{" "}
          {e.item.phase && <Pill text={e.item.phase.replaceAll("_", " ")} tone="muted" />}{" "}
          {e.item.currentRunId && (
            <a href={`/runs/${encodeURIComponent(e.item.currentRunId)}`}>
              run {e.item.currentRunId}
            </a>
          )}
          {props.operator && e.item.state === "active" && (
            <Form ctx={ctx} action="/actions/orchestrator" class="inline">
              <input type="hidden" name="type" value="pauseRunning" />
              <input type="hidden" name="itemId" value={e.item.id} />
              <label>
                <input type="checkbox" name="confirm" value="true" /> I understand this cancels the
                Archon run; its worktree and branch stay and the next launch adopts them
              </label>
              <button type="submit">Pause running item</button>
            </Form>
          )}
          {props.operator && e.item.state === "needs_decision" && (
            <Form ctx={ctx} action="/actions/orchestrator" class="inline">
              <input type="hidden" name="type" value="requeue" />
              <input type="hidden" name="itemId" value={e.item.id} />
              <button type="submit">Requeue</button>
            </Form>
          )}
        </li>
      ))}
    </ul>
  );
}

function CreateRequest(props: { ctx: PageContext; issuesAllowed: boolean }) {
  const { ctx } = props;
  const projects = ctx.model.projects();
  if (projects.length === 0) return <Empty text="no project you may add work to" />;
  return (
    <Form ctx={ctx} action="/actions/request" class="stack" id="create-request">
      <label>
        Project
        <select name="projectId" required>
          {projects.map((p) => (
            <option value={p.id}>{p.name}</option>
          ))}
        </select>
      </label>
      <label>
        Title
        <input name="title" required maxlength={200} />
      </label>
      <label>
        Description
        <textarea name="body" rows={4} maxlength={10000} />
      </label>
      <label>
        Size
        <select name="taskClass">
          <option value="">project default</option>
          <option value="light">light</option>
          <option value="medium">medium</option>
          <option value="heavy">heavy</option>
        </select>
      </label>
      {props.issuesAllowed ? (
        <label>
          <input type="checkbox" name="createIssue" value="true" /> Also open a GitHub issue
        </label>
      ) : (
        <p class="muted">
          GitHub issues are not created: that needs actions.createIssues and a write token.
        </p>
      )}
      <button type="submit">Add to backlog</button>
    </Form>
  );
}

export function QueuePage(props: { ctx: PageContext; issuesAllowed: boolean }) {
  const { ctx } = props;
  const view = ctx.model.queueView();
  const operator = atLeast(ctx.user, "operator");
  const history = ctx.model.queueHistory(40);
  return (
    <Layout ctx={ctx} title="Backlog and priorities">
      <div class="grid">
        <Card title="Capacity and slots">
          <Capacity view={view} ctx={ctx} />
        </Card>
        <Card title="Active work packages">
          <ActiveItems ctx={ctx} view={view} operator={operator} />
        </Card>
        {operator && (
          <Card title="New request">
            <CreateRequest ctx={ctx} issuesAllowed={props.issuesAllowed} />
          </Card>
        )}
      </div>
      <Card title="Queue (the orchestrator starts from the top)" wide>
        {operator && (
          <p class="muted" id="dnd-help">
            Reorder with ↑/↓, or focus an item and press Space to pick it up, arrow keys to move,
            Space to drop, Escape to cancel. Reordering never interrupts running work.
          </p>
        )}
        {view.entries.length === 0 ? (
          <Empty text="the queue is empty" />
        ) : (
          <ol
            class="queue"
            id="backlog"
            data-dnd={operator ? "on" : undefined}
            aria-describedby="dnd-help"
          >
            {view.entries.map((e, i) => (
              <ItemRow
                ctx={ctx}
                e={e}
                index={i}
                operator={operator}
                others={view.entries.filter(
                  (o) => o.item.id !== e.item.id && !e.item.dependsOn.includes(o.item.id),
                )}
              />
            ))}
          </ol>
        )}
        {operator && view.entries.length > 0 && (
          <Form ctx={ctx} action="/actions/queue" id="dnd-form" class="hidden">
            <input type="hidden" name="type" value="moveBefore" />
            <input type="hidden" name="itemId" value="" />
            <input type="hidden" name="beforeItemId" value="" />
          </Form>
        )}
      </Card>
      <Card title="Change history (append-only)" wide>
        {history.length === 0 ? (
          <Empty text="no changes yet" />
        ) : (
          <ol class="feed">
            {history.map((h) => (
              <li>
                <When at={h.at} /> {h.command}{" "}
                {h.item_id ? (
                  <a href={`/items/${encodeURIComponent(h.item_id)}`}>{h.item_id}</a>
                ) : (
                  h.project_id
                )}{" "}
                {h.item_title && `"${h.item_title}" `}
                <span class="muted">
                  by {h.actor} ({h.actor_kind})
                </span>
              </li>
            ))}
          </ol>
        )}
      </Card>
    </Layout>
  );
}
