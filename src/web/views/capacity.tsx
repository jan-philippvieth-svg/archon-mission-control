import { strategyModes } from "../../config/schema.ts";
import type { WindowState } from "../../scheduler/capacity.ts";
import { json } from "../../store/db.ts";
import { atLeast } from "../auth.ts";
import { type Capacity, type CapacityItem, HIDDEN_RUN } from "../data.ts";
import { Card, Empty, Form, Layout, Num, type PageContext, Pill, When } from "./ui.tsx";

const MODE_LABEL: Record<(typeof strategyModes)[number], string> = {
  conservative: "Conservative — large reserves, only light items",
  balanced: "Balanced — spread usage evenly until the reset",
  "maximize-included-usage":
    "Maximize included usage — use paid-for capacity before the reset, small items near the end",
};

const STATUS_TONE: Record<WindowState["status"], string> = {
  available: "completed",
  "near-exhaustion": "paused",
  exhausted: "failed",
  unknown: "muted",
};

const VERDICT_TONE: Record<CapacityItem["verdict"], string> = {
  start: "running",
  wait: "paused",
  downsize: "blocked",
};

/** The recorded values of an audit entry, e.g. ` — used 42, resetAt …`. */
function auditValues(detail: string): string {
  const pairs = Object.entries(json<Record<string, unknown>>(detail, {})).filter(
    ([, v]) => v !== null && v !== undefined,
  );
  return pairs.length ? ` — ${pairs.map(([k, v]) => `${k} ${String(v)}`).join(", ")}` : "";
}

function Countdown(props: { at: string | null; now: number }) {
  if (!props.at) return <span class="muted">reset unknown</span>;
  const minutes = Math.max(0, Math.round((Date.parse(props.at) - props.now) / 60_000));
  return (
    <span>
      in {Math.floor(minutes / 60)}h {minutes % 60}m at <When at={props.at} />
    </span>
  );
}

function Windows(props: { c: Capacity; now: number }) {
  if (props.c.windows.length === 0)
    return (
      <Empty
        text={`No quota windows configured (quota.windows); AI subscription usage is not tracked${props.c.unconfiguredHold ? ", so autonomous launches wait until it is configured." : " and does not hold work."}`}
      />
    );
  return (
    <div class="scroll">
      <table>
        <thead>
          <tr>
            <th scope="col">Window</th>
            <th scope="col">Status</th>
            <th scope="col">Used</th>
            <th scope="col">Source</th>
            <th scope="col">Observed</th>
            <th scope="col">Resets</th>
          </tr>
        </thead>
        <tbody>
          {props.c.windows.map((w) => (
            <tr>
              <td>
                {w.label} <span class="muted">({w.provider})</span>
              </td>
              <td>
                <Pill text={w.status} tone={STATUS_TONE[w.status]} />
                {w.limitReached && (
                  <span class="muted">
                    {" "}
                    {w.limitReached.runId === HIDDEN_RUN
                      ? "An Archon run in another realm"
                      : `Archon run ${w.limitReached.runId}`}{" "}
                    hit a usage limit
                    {!w.limitReached.resetAt &&
                      "; held until Archon no longer lists the report, a reading does not lift it"}
                  </span>
                )}
              </td>
              <td>
                <Num v={w.usedPercent} unit="%" />
                {w.reading?.limit != null && (
                  <span class="muted">
                    {" "}
                    ({w.reading.used} of {w.reading.limit})
                  </span>
                )}
              </td>
              <td>{w.source}</td>
              <td>
                {w.reading ? (
                  <>
                    <When at={w.reading.observedAt} /> · {w.ageMinutes} min ago · {w.freshness}
                    {w.reading.source === "manual" && ` · by ${w.reading.recordedBy}`}
                  </>
                ) : (
                  <span class="muted">no reading</span>
                )}
              </td>
              <td>
                <Countdown at={w.resetAt} now={props.now} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Forecast(props: { c: Capacity }) {
  if (props.c.forecast.length === 0) return <Empty text="Nothing to forecast." />;
  const status = new Map(props.c.windows.map((w) => [w.id, w.status]));
  const exhaustedNow = (f: Capacity["forecast"][number]) => status.get(f.windowId) === "exhausted";
  return (
    <>
      <div class="scroll">
        <table>
          <thead>
            <tr>
              <th scope="col">Window</th>
              <th scope="col">Used now</th>
              <th scope="col">Burn rate</th>
              <th scope="col">Projected at reset</th>
              <th scope="col">Exhausts at</th>
              <th scope="col">Reserved for running work</th>
              <th scope="col">Queued demand</th>
              <th scope="col">Queued items that fit</th>
            </tr>
          </thead>
          <tbody>
            {props.c.forecast.map((f) => (
              <tr>
                <td>{f.windowId}</td>
                <td>
                  <Num v={f.usedPercent} unit="%" />
                </td>
                <td>
                  {f.burnPerHour === null ? (
                    <span class="muted">{f.burnBasis}</span>
                  ) : (
                    <>
                      <Num v={f.burnPerHour} unit="%/h" />{" "}
                      <span class="muted">({f.burnBasis})</span>
                    </>
                  )}
                </td>
                <td>
                  {exhaustedNow(f) ? (
                    "exhausted now"
                  ) : f.projectedAtReset === null ? (
                    <span class="muted">insufficient data</span>
                  ) : f.exhaustsAt ? (
                    "reaches 100 % before the reset"
                  ) : (
                    <Num v={f.projectedAtReset} unit="%" />
                  )}
                </td>
                <td>
                  {exhaustedNow(f) ? (
                    "exhausted now"
                  ) : f.exhaustsAt ? (
                    <When at={f.exhaustsAt} />
                  ) : (
                    <span class="muted">
                      {f.projectedAtReset === null ? "insufficient data" : "not before the reset"}
                    </span>
                  )}
                </td>
                <td>{f.reservedPercent}%</td>
                <td>{f.queuedPercent}%</td>
                <td>
                  {f.fitBeforeReset !== null ? (
                    f.fitBeforeReset
                  ) : (
                    <span class="muted">
                      {f.usedPercent === null ? "usage unknown" : "reset unknown"}
                    </span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p class="muted">
        Queued items that fit: how many fit in the remaining quota after the mode's reserve; this
        count ignores pacing and class rules.
      </p>
    </>
  );
}

function Items(props: { c: Capacity }) {
  if (props.c.items.length === 0) return <Empty text="Nothing queued." />;
  return (
    <div class="scroll">
      <table>
        <thead>
          <tr>
            <th scope="col">Item</th>
            <th scope="col">Verdict</th>
            <th scope="col">Why</th>
            <th scope="col">Until</th>
            <th scope="col">Demand (estimate basis)</th>
          </tr>
        </thead>
        <tbody>
          {props.c.items.map((i) => (
            <tr>
              <td>
                <a href={`/queue#${i.itemId}`}>{i.itemId}</a> {i.title}{" "}
                <span class="muted">({i.taskClass})</span>
              </td>
              <td>
                <Pill text={i.isNext ? "next" : i.verdict} tone={VERDICT_TONE[i.verdict]} />
                {i.limit && <div class="muted">{i.limit}</div>}
              </td>
              <td>
                {i.reasons.length ? (
                  <ul>
                    {i.reasons.map((r) => (
                      <li>{r}</li>
                    ))}
                  </ul>
                ) : (
                  "admitted"
                )}
              </td>
              <td>{i.until ? <When at={i.until} /> : <span class="muted">—</span>}</td>
              <td>
                <ul class="small">
                  {i.demand.ai.map((d) => (
                    <li>
                      {d.windowId}: {d.value}% ({d.basis})
                    </li>
                  ))}
                  <li>
                    CI:{" "}
                    {i.demand.ciMinutes
                      ? `${i.demand.ciMinutes.value} min (${i.demand.ciMinutes.basis})`
                      : "no repository"}
                  </li>
                  <li>
                    CPU {i.demand.cpuCores.value} cores, memory {i.demand.memMiB.value} MiB (
                    {i.demand.memMiB.basis})
                  </li>
                  <li>
                    PIDs:{" "}
                    {i.demand.pids
                      ? `${i.demand.pids.value} (${i.demand.pids.basis})`
                      : "not estimated"}
                  </li>
                  <li>
                    runtime {i.demand.runtimeMin.value} min ({i.demand.runtimeMin.basis})
                  </li>
                </ul>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Controls(props: { ctx: PageContext; c: Capacity }) {
  const { ctx, c } = props;
  const windows = ctx.model.app.config.quota.windows;
  return (
    <>
      <Form ctx={ctx} action="/actions/strategy" class="stack">
        <fieldset class="choices">
          <legend>Strategy mode</legend>
          {strategyModes.map((m) => (
            <label>
              <input type="radio" name="mode" value={m} checked={c.strategy.mode === m} />{" "}
              {MODE_LABEL[m]}
            </label>
          ))}
        </fieldset>
        <button type="submit">Set strategy</button>
      </Form>
      {windows.length > 0 && (
        <Form ctx={ctx} action="/actions/quota" class="stack">
          <fieldset class="stack">
            <legend>Manual quota entry</legend>
            <label>
              Window{" "}
              <select name="windowId" required>
                {windows.map((w) => (
                  <option value={w.id}>
                    {w.label} ({w.unit})
                  </option>
                ))}
              </select>
            </label>
            <label>
              Used (percent, or units for a units window){" "}
              <input type="number" name="used" min={0} step="any" required />
            </label>
            <label>
              Limit (units windows only; defaults to the configured limit){" "}
              <input type="number" name="limit" min={0} step="any" />
            </label>
            <label>
              Resets at (UTC, optional) <input type="datetime-local" name="resetAt" />
            </label>
            <label>
              Note <input type="text" name="note" maxLength={200} />
            </label>
          </fieldset>
          <button type="submit">Record reading</button>
        </Form>
      )}
    </>
  );
}

export function CapacityPage(props: { ctx: PageContext }) {
  const { ctx } = props;
  const { model } = ctx;
  const c = model.capacity();
  const decisions = model
    .decisions({ limit: 200 })
    .filter((d) => d.category === "capacity")
    .slice(0, 20);
  const log = [
    ...decisions.map((d) => ({
      at: d.at,
      text: `${d.title} — ${d.status}${d.resolution ? `: ${d.resolution}` : ""}`,
    })),
    ...[...model.audit(30, { prefix: "strategy." }), ...model.audit(30, { prefix: "quota." })].map(
      (e) => ({
        at: e.at,
        text: `${e.actor} ${e.action} ${e.target ?? ""} (${e.outcome})${auditValues(e.detail)}`,
      }),
    ),
  ]
    .sort((a, b) => b.at.localeCompare(a.at))
    .slice(0, 30);
  return (
    <Layout ctx={ctx} title="Capacity & strategy">
      <Card title="Strategy" wide>
        <p>
          <Pill text={c.strategy.mode} tone="running" />{" "}
          {c.strategy.setBy ? (
            <span class="muted">
              set by {c.strategy.setBy} <When at={c.strategy.setAt} />
            </span>
          ) : (
            <span class="muted">default</span>
          )}
        </p>
        <p class="muted">
          The strategy only holds work back; security, quality gates, Draft rules, operator
          decisions and host limits always come first. After a reset, launches resume only while
          autonomy runs: {c.autonomy.label}
          {c.autonomy.pausedBy ? ` (${c.autonomy.pausedBy})` : ""}.
        </p>
        {c.unconfiguredHold ? (
          <p class="muted">
            Included usage is not fully configured, so every autonomous launch waits (no paid
            overage); an operator can still start an item from Backlog. See the admission list for
            what is missing.
          </p>
        ) : (
          c.windows.length === 0 && (
            <p class="muted">
              No quota windows are configured, so the mode holds no AI work; only enforced GitHub
              Actions minutes and host limits apply.
            </p>
          )
        )}
        {atLeast(ctx.user, "operator") && <Controls ctx={ctx} c={c} />}
      </Card>
      <Card title="AI subscription windows" wide>
        <Windows c={c} now={model.now} />
      </Card>
      <Card title="Forecast per window" wide>
        <Forecast c={c} />
      </Card>
      <Card title="Admission explanations" wide>
        <Items c={c} />
      </Card>
      <Card title="GitHub Actions minutes">
        {c.actions.length === 0 ? (
          <Empty text="No configured repository." />
        ) : (
          <ul>
            {c.actions.map((a) => (
              <li>
                {a.owner}:{" "}
                {a.hidden !== null ? (
                  <span class="muted">hidden ({a.hidden})</span>
                ) : (
                  <>
                    <Num v={a.figures.reportedMinutes} unit="min" /> of{" "}
                    <Num v={a.limits?.includedMinutes} unit="included" />, resets{" "}
                    {a.period.end.slice(0, 10)}
                  </>
                )}{" "}
                <span class="muted">
                  {!a.enforced
                    ? "not enforced"
                    : a.usageGap
                      ? `holds work: ${a.usageGap}`
                      : "enforced"}
                </span>
              </li>
            ))}
          </ul>
        )}
      </Card>
      <Card title="Host">
        {c.host ? (
          <ul>
            <li>
              memory available <Num v={c.host.sample.memory.availableMiB} unit="MiB" />
            </li>
            <li>
              load <Num v={c.host.sample.cpu.load1} digits={2} /> on{" "}
              <Num v={c.host.sample.cpu.cores} unit="cores" />
            </li>
            <li>
              PID headroom <Num v={c.host.headroom} /> (required <Num v={c.host.requiredHeadroom} />
              )
            </li>
            {c.host.alerts
              .filter((a) => a.blocksAdmission)
              .map((a) => (
                <li>blocks new starts: {a.message}</li>
              ))}
          </ul>
        ) : (
          <Empty text="No host measurement yet." />
        )}
      </Card>
      <Card title="Decisions log" wide>
        {log.length === 0 ? (
          <Empty text="No capacity decisions, mode changes or manual entries yet." />
        ) : (
          <ul>
            {log.map((e) => (
              <li>
                <When at={e.at} /> {e.text}
              </li>
            ))}
          </ul>
        )}
      </Card>
    </Layout>
  );
}
