import { type HostSample, pidLimitLabel, SCOPE_LABELS } from "../../health/reader.ts";
import {
  type InventoryEntry,
  restartInstructions,
  type VerificationCheck,
} from "../../health/runbook.ts";
import { atLeast } from "../auth.ts";
import { Card, Empty, Form, Layout, LineChart, Num, type PageContext, Pill, When } from "./ui.tsx";

export function HealthPage(props: { ctx: PageContext; history: HostSample[] }) {
  const { ctx, history } = props;
  const h = ctx.model.app.health();
  const operator = atLeast(ctx.user, "operator");
  const scope = h ? SCOPE_LABELS[h.sample.tasks.scope] : "";
  const points = (pick: (s: HostSample) => number | null) =>
    history.map((s) => ({ x: Date.parse(s.at), y: pick(s) }));
  return (
    <Layout ctx={ctx} title="Host process health">
      {!h ? (
        <Empty text="no host sample yet" />
      ) : (
        <div class="grid">
          <Card title="Processes and PIDs">
            <dl class="stats">
              <div>
                <dt>tasks ({scope} pids.current)</dt>
                <dd>
                  <Num v={h.sample.tasks.current} />
                </dd>
              </div>
              <div>
                <dt>limit ({pidLimitLabel(h.sample.tasks)})</dt>
                <dd>
                  <Num v={h.sample.tasks.max} />
                </dd>
              </div>
              <div>
                <dt>headroom / required</dt>
                <dd>
                  <Num v={h.headroom} /> / <Num v={h.requiredHeadroom} />
                </dd>
              </div>
              <div>
                <dt>growth</dt>
                <dd>
                  <Num
                    v={h.growthPerMinute === null ? null : Math.round(h.growthPerMinute)}
                    unit="tasks/min"
                  />
                </dd>
              </div>
              <div>
                <dt>host threads / kernel limit</dt>
                <dd>
                  <Num v={h.sample.hostTasks.current} /> / <Num v={h.sample.hostTasks.max} />
                </dd>
              </div>
              <div>
                <dt>processes ({SCOPE_LABELS[h.sample.processes.scope]})</dt>
                <dd>{h.sample.processes.total}</dd>
              </div>
              <div>
                <dt>zombies ({SCOPE_LABELS[h.sample.processes.scope]})</dt>
                <dd>{h.sample.processes.zombies}</dd>
              </div>
            </dl>
            <p>
              PID 1: <code>{h.sample.pid1.comm ?? "unreadable"}</code>{" "}
              {h.sample.pid1.knownInit ? (
                <Pill text="init (reaps orphans)" tone="completed" />
              ) : (
                <Pill text="not an init" tone="failed" />
              )}
            </p>
            <p class="source">
              Source: {h.sample.tasks.source} · sampled <When at={h.sample.at} />
            </p>
            {h.sample.errors.length > 0 && (
              <ul class="alerts">
                {h.sample.errors.map((e) => (
                  <li class="warning">{e}</li>
                ))}
              </ul>
            )}
          </Card>
          <Card title="Alerts">
            {h.alerts.length === 0 ? (
              <Empty text="no alerts" />
            ) : (
              <ul class="alerts">
                {h.alerts.map((a) => (
                  <li class={a.severity}>
                    {a.message}
                    {a.blocksAdmission && " — new starts are refused"}
                  </li>
                ))}
              </ul>
            )}
            <p class="muted">Mission Control never restarts or reconfigures the host.</p>
            {operator && <a href="/health/runbook">Open the recovery runbook</a>}
          </Card>
          <Card title={`Zombies by command (${SCOPE_LABELS[h.sample.processes.scope]})`}>
            {h.sample.processes.zombieGroups.length === 0 ? (
              <Empty text="no zombie processes" />
            ) : (
              <table>
                <thead>
                  <tr>
                    <th scope="col">Command</th>
                    <th scope="col">Count</th>
                    <th scope="col">Oldest</th>
                    <th scope="col">Parents</th>
                  </tr>
                </thead>
                <tbody>
                  {h.sample.processes.zombieGroups.map((g) => (
                    <tr>
                      <td>
                        <code>{g.comm}</code>
                      </td>
                      <td>{g.count}</td>
                      <td>
                        <Num
                          v={
                            g.oldestAgeSeconds === null ? null : Math.round(g.oldestAgeSeconds / 60)
                          }
                          unit="min"
                        />
                      </td>
                      <td>{g.parents.join(", ")}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </Card>
          <Card title="Memory, CPU and disk">
            <dl class="stats small">
              <div>
                <dt>memory used / limit ({SCOPE_LABELS[h.sample.memory.scope]})</dt>
                <dd>
                  <Num v={h.sample.memory.usedMiB} /> /{" "}
                  <Num v={h.sample.memory.limitMiB} unit="MiB" />
                </dd>
              </div>
              <div>
                <dt>available</dt>
                <dd>
                  <Num v={h.sample.memory.availableMiB} unit="MiB" />
                </dd>
              </div>
              <div>
                <dt>load (1 min, host)</dt>
                <dd>
                  <Num v={h.sample.cpu.load1} digits={2} />
                </dd>
              </div>
              <div>
                <dt>cores ({SCOPE_LABELS[h.sample.cpu.coresScope]})</dt>
                <dd>
                  <Num v={h.sample.cpu.cores} />
                </dd>
              </div>
              {h.sample.disks.map((d) => (
                <div>
                  <dt>free on {d.path}</dt>
                  <dd>
                    {d.freeMiB.toLocaleString("en-US")} / {d.totalMiB.toLocaleString("en-US")} MiB
                  </dd>
                </div>
              ))}
            </dl>
            <p class="source">Source: {h.sample.memory.source}</p>
          </Card>
        </div>
      )}
      <Card title={`History (last ${ctx.model.app.config.health.historyHours} h)`} wide>
        <LineChart
          title="Tasks (monitored cgroup pids.current)"
          yLabel="tasks"
          series={[{ label: "tasks", tone: "a", points: points((s) => s.tasks.current) }]}
        />
        <LineChart
          title="Zombie processes"
          yLabel="zombies"
          series={[{ label: "zombies", tone: "b", points: points((s) => s.processes.zombies) }]}
        />
      </Card>
    </Layout>
  );
}

function Commands(props: { lines: string[] }) {
  return (
    <pre>
      <code>{props.lines.join("\n")}</code>
    </pre>
  );
}

export function RunbookPage(props: {
  ctx: PageContext;
  sqlitePath: string | null;
  inventory: InventoryEntry[];
  checks: VerificationCheck[];
  adoptable: Array<{ runId: string; itemId: string }>;
}) {
  const { ctx } = props;
  const restart = restartInstructions();
  return (
    <Layout ctx={ctx} title="Recovery runbook">
      <p class="muted">
        Each step runs only when you confirm it, and every step is written to the audit history.
        Mission Control never restarts anything itself.
      </p>
      <Card title="1. Online backup of Archon's database" wide>
        {props.sqlitePath ? (
          <Form ctx={ctx} action="/actions/runbook/backup" class="inline">
            <p>
              Copies <code>{props.sqlitePath}</code> through a read-only connection (
              <code>VACUUM INTO</code>) and checks the copy with <code>PRAGMA integrity_check</code>
              .
            </p>
            <label>
              <input type="checkbox" name="confirm" value="true" required /> confirm
            </label>
            <button type="submit">Back up now</button>
          </Form>
        ) : (
          <>
            <p>archon.sqlitePath is not configured. On a PostgreSQL installation, back up with:</p>
            <Commands
              lines={['pg_dump --format=custom --file=archon-$(date +%F).dump "$DATABASE_URL"']}
            />
          </>
        )}
      </Card>
      <Card title="2. Checkout inventory and patch backup of uncommitted work" wide>
        {props.inventory.length === 0 ? (
          <Empty text="no unfinished or orphaned runs with a working path" />
        ) : (
          <ul class="decisions">
            {props.inventory.map((e) => (
              <li>
                <h3>
                  {e.runId} <Pill text={e.status} />{" "}
                  {e.ownerObservation === "unreachable" && (
                    <Pill text="owner unreachable" tone="failed" />
                  )}
                </h3>
                <p>
                  <code>{e.workingPath ?? "no working path"}</code>
                </p>
                {e.readablePath ? (
                  <Form ctx={ctx} action="/actions/runbook/patch" class="inline">
                    <input type="hidden" name="runId" value={e.runId} />
                    <label>
                      <input type="checkbox" name="confirm" value="true" required /> confirm
                    </label>
                    <button type="submit">Save patch backup</button>
                  </Form>
                ) : (
                  <>
                    <p class="muted">
                      No read-only worktree mount configured; run on the Archon host:
                    </p>
                    <Commands lines={e.commands} />
                  </>
                )}
              </li>
            ))}
          </ul>
        )}
      </Card>
      <Card title={`3. ${restart.title}`} wide>
        <Commands lines={restart.commands} />
        <ul>
          {restart.notes.map((n) => (
            <li>{n}</li>
          ))}
        </ul>
      </Card>
      <Card title="4. Verification after the restart" wide>
        <Form ctx={ctx} action="/actions/tick" class="inline">
          <button type="submit">Re-check Archon and the host now</button>
        </Form>
        <ul class="checks">
          {props.checks.map((c) => (
            <li>
              <Pill
                text={c.ok === null ? "unknown" : c.ok ? "ok" : "failing"}
                tone={c.ok === null ? "muted" : c.ok ? "completed" : "failed"}
              />{" "}
              {c.name} — <span class="muted">{c.detail}</span>
            </li>
          ))}
        </ul>
        {props.inventory
          .filter((e) => e.ownerObservation === "unreachable")
          .map((e) => (
            <Form ctx={ctx} action="/actions/orchestrator" class="inline">
              <input type="hidden" name="type" value="abandon" />
              <input type="hidden" name="runId" value={e.runId} />
              <label>
                <input type="checkbox" name="confirm" value="true" required /> back up uncommitted
                work of {e.runId}, then abandon (refused without a backup)
              </label>
              <button type="submit" class="danger">
                Abandon {e.runId}
              </button>
            </Form>
          ))}
        {props.adoptable.map((a) => (
          <Form ctx={ctx} action="/actions/orchestrator" class="inline">
            <input type="hidden" name="type" value="requeue" />
            <input type="hidden" name="itemId" value={a.itemId} />
            <button type="submit">
              Requeue {a.itemId} (next launch adopts {a.runId})
            </button>
          </Form>
        ))}
      </Card>
    </Layout>
  );
}
