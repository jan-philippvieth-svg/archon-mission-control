import { atLeast } from "../auth.ts";
import type { RecoveryLogEntry, StoredRun } from "../data.ts";
import type { Classification, ResumeCheck } from "../../orchestrator/recovery.ts";
import { archonBlockers, Card, Empty, Form, Layout, type PageContext, Pill, When } from "./ui.tsx";

const CLASS_TONE: Record<Classification["class"], string> = {
  active: "running",
  waiting: "paused",
  "silent-but-alive": "pending",
  orphaned: "failed",
  unknown: "muted",
  ended: "muted",
};

export function ClassPill(props: { c: Classification }) {
  return (
    <span title={props.c.evidence.join("; ")}>
      <Pill text={props.c.class} tone={CLASS_TONE[props.c.class]} />
    </span>
  );
}

export interface RecoveryCandidate {
  stored: StoredRun;
  class: Classification;
  check: ResumeCheck;
}

export function RecoveryLogTable(props: { entries: RecoveryLogEntry[] }) {
  if (props.entries.length === 0) return <Empty text="no recovery actions yet" />;
  return (
    <div class="scroll">
      <table>
        <thead>
          <tr>
            <th scope="col">When</th>
            <th scope="col">Run</th>
            <th scope="col">Class</th>
            <th scope="col">Action</th>
            <th scope="col">Outcome</th>
            <th scope="col">Backup and manifest SHA-256</th>
            <th scope="col">By</th>
          </tr>
        </thead>
        <tbody>
          {props.entries.map((e) => (
            <tr>
              <td>
                <When at={e.at} />
              </td>
              <td>
                <a href={`/runs/${encodeURIComponent(e.runId)}`}>{e.runId}</a>
              </td>
              <td title={e.classEvidence.join("; ")}>{e.class ?? "—"}</td>
              <td>{e.action}</td>
              <td>
                <Pill text={e.outcome} tone={e.outcome === "ok" ? "completed" : "failed"} />
                {e.reason && <span class="muted"> {e.reason}</span>}
              </td>
              <td>
                {e.backup ? <code>{e.backup}</code> : <span class="muted">none</span>}
                {e.manifestSha256 && (
                  <>
                    <br />
                    <code>{e.manifestSha256}</code>
                  </>
                )}
              </td>
              <td>
                {e.actorKind === "orchestrator" ? "autonomous" : e.actorKind} · {e.actor}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function RecoveryPage(props: {
  ctx: PageContext;
  runs: Array<{ stored: StoredRun; class: Classification }>;
  candidates: RecoveryCandidate[];
}) {
  const { ctx } = props;
  const operator = atLeast(ctx.user, "operator");
  const blocked = archonBlockers(ctx.model).join("; ");
  return (
    <Layout ctx={ctx} title="Recovery">
      <Card title="Unfinished runs by class" wide>
        <p class="muted">
          Waiting runs are never recovered automatically; silent-but-alive runs only warn; runs
          whose owner is unknown are left alone.
        </p>
        {props.runs.length === 0 ? (
          <Empty text="no unfinished runs" />
        ) : (
          <ul class="list">
            {props.runs.map((r) => (
              <li>
                <a href={`/runs/${encodeURIComponent(r.stored.run.id)}`}>{r.stored.run.id}</a>{" "}
                <ClassPill c={r.class} /> <span class="muted">{r.class.evidence.join("; ")}</span>
              </li>
            ))}
          </ul>
        )}
      </Card>
      <Card title="Resume check of orphaned and failed runs" wide>
        {props.candidates.length === 0 ? (
          <Empty text="no orphaned or failed run, and no cancelled run an item waits on" />
        ) : (
          <ul class="decisions">
            {props.candidates.map((c) => (
              <li>
                <h3>
                  {c.stored.run.id} <ClassPill c={c.class} />{" "}
                  <Pill
                    text={c.check.verdict}
                    tone={c.check.verdict === "manual" ? "failed" : "completed"}
                  />
                </h3>
                <ul>
                  {c.check.reasons.map((r) => (
                    <li>{r}</li>
                  ))}
                </ul>
                {operator && c.check.verdict !== "manual" && !blocked && (
                  <Form ctx={ctx} action="/actions/orchestrator" class="inline">
                    <input type="hidden" name="type" value="recover" />
                    <input type="hidden" name="runId" value={c.stored.run.id} />
                    <label>
                      <input type="checkbox" name="confirm" value="true" required /> back up the run
                      completely, then{" "}
                      {c.check.verdict === "resumable"
                        ? "resume it"
                        : c.stored.run.status === "running"
                          ? "abandon it so its item adopts the branch"
                          : "requeue its item to adopt the branch"}
                    </label>
                    <button type="submit">Recover {c.stored.run.id}</button>
                  </Form>
                )}
              </li>
            ))}
          </ul>
        )}
        {operator && blocked && (
          <p class="muted">Mission Control cannot send actions to Archon now: {blocked}.</p>
        )}
      </Card>
      <Card title="Recovery log" wide>
        <RecoveryLogTable entries={ctx.model.recoveryLog(200)} />
      </Card>
    </Layout>
  );
}
