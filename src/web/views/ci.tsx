import { FORECAST_FORMULA, isCalendarMonth } from "../../ci/budget.ts";
import { IMPORTED_WORKFLOW_PATH, type LedgerEntry, ledgerTarget } from "../../ci/ledger.ts";
import type { ReplayPlan, ReplayStep } from "../../ci/replay.ts";
import { atLeast } from "../auth.ts";
import type { CiAccount, CiRepo } from "../data.ts";
import {
  Card,
  Empty,
  Ext,
  Form,
  Layout,
  Num,
  type PageContext,
  Pill,
  SourceNote,
  Usd,
  When,
} from "./ui.tsx";

const sha7 = (sha: string) => sha.slice(0, 7);
const workflowLabel = (path: string) =>
  path === IMPORTED_WORKFLOW_PATH ? "imported (no workflow file)" : path;

const STATUS_TONE: Record<LedgerEntry["status"], string> = {
  unverified: "blocked",
  verified: "completed",
  failed: "failed",
  superseded: "muted",
};

const NotSet = (props: { setting: string }) => <span class="muted">not set ({props.setting})</span>;

function Account(props: { a: CiAccount }) {
  const { a } = props;
  const limits = a.limits;
  return (
    <section class="repo" aria-label={`Account ${a.owner}`}>
      <h3>{a.owner}</h3>
      <p class="muted">
        Billing period {a.period.start.slice(0, 10)} → resets {a.period.end.slice(0, 10)} (
        {limits ? `operator-entered reset day ${limits.resetDay}` : "default: the 1st"})
      </p>
      {a.hidden !== null ? (
        <p class="muted">Usage hidden: {a.hidden}.</p>
      ) : (
        <>
          <dl class="stats small">
            <div>
              <dt>Actions minutes this calendar month (GitHub-reported)</dt>
              <dd>
                <Num v={a.summary?.minutes} />
              </dd>
            </div>
            <div>
              <dt>gross / discount / net</dt>
              <dd>
                <Usd v={a.summary?.grossUsd} /> / <Usd v={a.summary?.discountUsd} /> /{" "}
                <Usd v={a.summary?.netUsd} />
              </dd>
            </div>
            <div>
              <dt>forecast to the reset (GitHub-reported minutes extrapolated)</dt>
              <dd>
                {isCalendarMonth(a.period) ? (
                  <Num v={a.figures.forecastMinutes} />
                ) : (
                  <span class="muted">
                    not comparable: GitHub reports calendar months, this period starts on day{" "}
                    {limits?.resetDay}
                  </span>
                )}
              </dd>
            </div>
            <div>
              <dt>included minutes (operator-entered)</dt>
              <dd>
                {limits?.includedMinutes === undefined ? (
                  <NotSet setting={`ci.accounts.${a.owner}.includedMinutes`} />
                ) : (
                  <Num v={limits.includedMinutes} />
                )}
              </dd>
            </div>
            <div>
              <dt>budget (operator-entered)</dt>
              <dd>
                {limits?.budgetUsd === undefined ? (
                  <NotSet setting={`ci.accounts.${a.owner}.budgetUsd`} />
                ) : (
                  <Usd v={limits.budgetUsd} />
                )}
              </dd>
            </div>
          </dl>
          {a.crossings.length > 0 && (
            <ul class="alerts">
              {a.crossings.map((c) => (
                <li class={c.percent >= 100 ? "critical" : "warning"}>
                  {c.percent}% threshold:{" "}
                  {c.kind === "used-usd"
                    ? `$${c.value.toFixed(2)} of $${c.limit}`
                    : `${c.value} of ${c.limit} minutes`}{" "}
                  ({c.kind.replace("-", " ")})
                </li>
              ))}
            </ul>
          )}
          <SourceNote s={a.usage} />
          <p class="muted">
            GitHub budgets:{" "}
            {a.budgets.data
              ? a.budgets.data.length === 0
                ? "none set"
                : a.budgets.data
                    .map(
                      (b) =>
                        `${b.budget_product_sku ?? b.budget_scope ?? "budget"} $${b.budget_amount ?? "?"}${b.prevent_further_usage ? " (stops usage)" : ""}`,
                    )
                    .join(", ")
              : `unavailable: ${a.budgets.error ?? "not read yet"}`}
          </p>
        </>
      )}
    </section>
  );
}

function Repository(props: { r: CiRepo }) {
  const { r } = props;
  const meta = r.meta.data;
  return (
    <section class="repo" aria-label={`Repository ${r.repo}`}>
      <h3>
        {r.repo}{" "}
        {meta ? (
          <Pill text={meta.private ? "private" : "public"} tone={meta.private ? "blocked" : "ok"} />
        ) : (
          <Pill text="visibility unknown" tone="muted" />
        )}
      </h3>
      {meta && !meta.private && (
        <p class="muted">Standard GitHub-hosted runners are free on public repositories.</p>
      )}
      {r.consumption.length === 0 ? (
        <Empty text="no job measured in this billing period yet" />
      ) : (
        <div class="scroll">
          <p class="source">
            This period, measured from job timestamps. Forecast: {FORECAST_FORMULA}; no OS
            multiplier.
          </p>
          <table>
            <thead>
              <tr>
                <th scope="col">Workflow</th>
                <th scope="col">Billable min</th>
                <th scope="col">Forecast</th>
                <th scope="col">Measured min</th>
                <th scope="col">Runs / jobs</th>
                <th scope="col">Runners</th>
              </tr>
            </thead>
            <tbody>
              {r.consumption.map((w) => (
                <tr>
                  <td>
                    {w.workflowName} <span class="muted">{w.workflowPath}</span>
                  </td>
                  <td>{w.billableMinutes}</td>
                  <td>
                    <Num v={w.forecastBillable} />
                  </td>
                  <td>{w.measuredMinutes}</td>
                  <td>
                    {w.runs} / {w.jobs}
                  </td>
                  <td>{w.runnerClasses.join(", ")}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {r.runs.data && r.runs.data.totalCount > r.runs.data.runs.length && (
        <p class="muted">
          Only the newest {r.runs.data.runs.length} of {r.runs.data.totalCount} runs this period are
          read.
        </p>
      )}
      <SourceNote s={r.meta} />
      <SourceNote s={r.runs} />
    </section>
  );
}

function Evidence(props: { e: LedgerEntry }) {
  const ev = props.e.localEvidence;
  if ("none" in ev) return <span class="muted">{ev.none}</span>;
  return (
    <span>
      item {ev.itemId}, run <a href={`/runs/${encodeURIComponent(ev.runId)}`}>{ev.runId}</a>{" "}
      {ev.outcome} <When at={ev.at} />
      {ev.artifacts?.length ? ` · ${ev.artifacts.join(", ")}` : ""}
    </span>
  );
}

function Ledger(props: { entries: LedgerEntry[] }) {
  if (props.entries.length === 0)
    return <Empty text="no CI run was refused or left without a runner" />;
  return (
    <ul class="decisions">
      {props.entries.map((e) => (
        <li>
          <h3>
            <Pill text={e.status.toUpperCase()} tone={STATUS_TONE[e.status]} />{" "}
            <Pill text={e.reason.replace("_", " ")} tone="muted" /> {ledgerTarget(e)}{" "}
            <code>{sha7(e.headSha)}</code> · {e.workflowName}
          </h3>
          <p>{e.reasonDetail}</p>
          <dl class="kv">
            <dt>first blocked</dt>
            <dd>
              <When at={e.firstBlockedAt} />
            </dd>
            <dt>branch</dt>
            <dd>
              {e.branch ?? "—"}
              {e.baseBranch ? ` → ${e.baseBranch}` : ""}
            </dd>
            <dt>pending</dt>
            <dd>
              {e.event} · {workflowLabel(e.workflowPath)} · jobs {e.pendingJobs.join(", ") || "—"}
              {e.dispatchInputs &&
                ` · inputs ${Object.entries(e.dispatchInputs)
                  .map(([k, v]) => `${k}=${v.default ?? ""}`)
                  .join(", ")}`}
            </dd>
            <dt>local evidence</dt>
            <dd>
              <Evidence e={e} />
            </dd>
            <dt>runs</dt>
            <dd>
              {e.workflowPath === IMPORTED_WORKFLOW_PATH ? (
                "none (imported)"
              ) : (
                <Ext href={e.blockedRunUrl}>blocked run</Ext>
              )}
              {e.verifiedRunUrl && (
                <>
                  {" · "}
                  <Ext href={e.verifiedRunUrl}>
                    {e.status === "verified" ? "passing run" : "failed run"}
                  </Ext>
                </>
              )}
              {e.confirmedBy && ` · replay confirmed by ${e.confirmedBy}`}
            </dd>
          </dl>
        </li>
      ))}
    </ul>
  );
}

function Step(props: { ctx: PageContext; s: ReplayStep }) {
  const { ctx, s } = props;
  const operator = atLeast(ctx.user, "operator");
  return (
    <li>
      <h3>
        {s.order}. {s.repo}
        {s.prNumber !== null ? `#${s.prNumber}` : ""} <code>{sha7(s.sha)}</code> · {s.workflowName}{" "}
        {s.costly && <Pill text="billed" tone="blocked" />}{" "}
        {s.manual && <Pill text="manual" tone="blocked" />}
      </h3>
      <p class="muted">
        {s.why} · jobs {s.pendingJobs.join(", ") || "—"} · <Ext href={s.link}>open on GitHub</Ext>
      </p>
      {s.command ? (
        <pre>
          <code>{s.command}</code>
        </pre>
      ) : s.workflowPath === IMPORTED_WORKFLOW_PATH ? (
        <p class="muted">Nothing to confirm: no run exists to re-run.</p>
      ) : operator ? (
        <Form ctx={ctx} action="/actions/ci/confirm" class="inline">
          <input type="hidden" name="entryId" value={s.entryId} />
          <label>
            <input type="checkbox" name="confirm" value="true" required /> I accept the cost of this
            run
          </label>{" "}
          <button type="submit">Confirm this step</button>
        </Form>
      ) : (
        <p class="muted">Needs operator confirmation before its command is shown.</p>
      )}
    </li>
  );
}

function Replay(props: { ctx: PageContext; plans: ReplayPlan[] }) {
  if (props.plans.length === 0) return <Empty text="nothing waits for a replay" />;
  return (
    <>
      {props.plans.map((p) => (
        <section class="repo" aria-label={`Replay ${p.repo}`}>
          <h3>
            {p.repo}{" "}
            <Pill
              text={`probe: ${p.probe.state}`}
              tone={p.probe.state === "available" ? "ok" : "blocked"}
            />
          </h3>
          <p>{p.advice}.</p>
          <p class="muted">{p.probe.evidence.join("; ")}</p>
          {p.steps.length > 0 && (
            <ol class="decisions">
              {p.steps.map((s) => (
                <Step ctx={props.ctx} s={s} />
              ))}
            </ol>
          )}
          {p.skipped.length > 0 && (
            <ul class="list">
              {p.skipped.map((s) => (
                <li class="muted">
                  skipped <code>{sha7(s.sha)}</code> {workflowLabel(s.workflowPath)}: {s.why}
                </li>
              ))}
            </ul>
          )}
        </section>
      ))}
    </>
  );
}

function Advice(props: { repos: CiRepo[] }) {
  const all = props.repos.flatMap((r) => r.advice.data ?? []);
  return (
    <>
      {all.every((a) => a.recommendations.length === 0 && !a.note) && (
        <Empty text="no recommendation" />
      )}
      {all
        .filter((a) => a.note)
        .map((a) => (
          <p class="muted">
            {a.repo} {a.path}: {a.note}
          </p>
        ))}
      <ul class="decisions">
        {all.flatMap((a) =>
          a.recommendations.map((r) => (
            <li>
              <h3>
                {a.repo} <span class="muted">{a.path}</span> — {r.title}
              </h3>
              <p>{r.evidence}.</p>
              <dl class="kv">
                <dt>saves</dt>
                <dd>{r.saving}</dd>
                <dt>risk</dt>
                <dd>{r.risk}</dd>
                <dt>required checks</dt>
                <dd>{r.keepsChecks}</dd>
              </dl>
            </li>
          )),
        )}
      </ul>
      {props.repos.map((r) => (
        <SourceNote s={r.advice} />
      ))}
    </>
  );
}

export function CiPage(props: { ctx: PageContext }) {
  const { ctx } = props;
  const { model } = ctx;
  const repos = model.ciRepos();
  const rate = model.rateLimit();
  const history = model.ciHistory(30);
  return (
    <Layout ctx={ctx} title="CI & limits">
      <Card title="Budget and usage" wide>
        {model.app.ci === null && (
          <p class="muted">
            CI monitoring is off (no GitHub token, or <code>ci.enabled: false</code>).
          </p>
        )}
        {model.ciAccounts().map((a) => (
          <Account a={a} />
        ))}
        <p class="muted">
          GitHub API rate limit:{" "}
          {rate.data
            ? `${rate.data.remaining ?? "?"} of ${rate.data.limit ?? "?"} left, resets ${rate.data.resetAt?.replace("T", " ").slice(0, 16) ?? "unknown"} UTC`
            : "unavailable"}
        </p>
        <SourceNote s={rate} />
      </Card>
      <Card title="Repositories and workflows" wide>
        {repos.length === 0 ? (
          <Empty text="no repository configured for you" />
        ) : (
          repos.map((r) => <Repository r={r} />)
        )}
      </Card>
      <Card title="Blocked verification queue" wide>
        <p class="muted">
          A commit stays UNVERIFIED until a run of the same workflow passes on that exact SHA.
        </p>
        <Ledger entries={model.ciLedger()} />
      </Card>
      <Card title="Replay plan" wide>
        <p>
          Mission Control never starts, re-runs or cancels GitHub Actions runs; run these yourself.
          It reads the results and verifies each SHA.
        </p>
        <Replay ctx={ctx} plans={model.ciReplay()} />
      </Card>
      <Card title="Efficiency advisor" wide>
        <p class="muted">Read-only recommendations. None removes a job or a required check.</p>
        <Advice repos={repos} />
      </Card>
      <Card title="History" wide>
        {history.length === 0 ? (
          <Empty text="no CI history yet" />
        ) : (
          <ul class="list">
            {history.map((a) => (
              <li>
                <When at={a.at} /> {a.action} {a.target} <span class="muted">{a.actor}</span>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </Layout>
  );
}
