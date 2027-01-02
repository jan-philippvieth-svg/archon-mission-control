import {
  CLIENT_TYPES,
  type Connection,
  type ConnectionSecret,
  type ConnectionState,
} from "../../ai/connections.ts";
import { connectionInstructions, type Instruction } from "../../ai/instructions.ts";
import { issuer, resourceUrl } from "../../ai/oauth.ts";
import type { AuditEntry } from "../../store/audit.ts";
import { json } from "../../store/db.ts";
import { Card, Empty, Form, Layout, type PageContext, Pill, When } from "./ui.tsx";

export interface ConnectionRow {
  connection: Connection;
  state: ConnectionState;
  lastCall: string | null;
}

const STATE_TONE: Record<ConnectionState, string> = {
  active: "running",
  expired: "muted",
  revoked: "failed",
  "out-of-scope": "paused",
  "creator-removed": "paused",
};

function Exposure(props: { ctx: PageContext }) {
  const config = props.ctx.model.app.config;
  const base = issuer(config);
  const { exposure, allowedOrigins, internalHosts } = config.ai.http;
  const reach: Record<typeof exposure, string> = {
    loopback: "answers loopback hosts only",
    internal: `also answers ${internalHosts.join(", ")} at /mcp and /api/read/v1, token connections only`,
    external: `also answers ${base ?? "(no publicUrl)"}`,
  };
  return (
    <div class="scroll">
      <table>
        <tbody>
          <tr>
            <th scope="row">Exposure (ai.http.exposure)</th>
            <td>
              <Pill text={exposure} tone={exposure === "loopback" ? "running" : "paused"} />{" "}
              {reach[exposure]}
            </td>
          </tr>
          <tr>
            <th scope="row">MCP endpoint</th>
            <td>
              <code>
                {base && exposure !== "internal"
                  ? resourceUrl(base)
                  : `http://127.0.0.1:${config.server.port}/mcp`}
              </code>
              , stdio: <code>amc mcp</code>
            </td>
          </tr>
          <tr>
            <th scope="row">OAuth</th>
            <td>{base ? "available" : "unavailable — ai.http.publicUrl is not set"}</td>
          </tr>
          <tr>
            <th scope="row">Allowed browser origins</th>
            <td>
              {allowedOrigins.length ? allowedOrigins.join(", ") : "none besides this server"}
            </td>
          </tr>
          <tr>
            <th scope="row">Rate limit</th>
            <td>{config.ai.rateLimitPerMinute} calls per minute and connection</td>
          </tr>
        </tbody>
      </table>
    </div>
  );
}

/** What the operator submitted, shown again when creating the connection failed. */
export interface CreateValues {
  name: string;
  clientType: string;
  transport: string;
  auth: string;
  scopes: string[];
  expiresInDays: string;
  redirectUris: string;
}

function CreateForm(props: { ctx: PageContext; error?: string; values?: CreateValues }) {
  const { ctx, values } = props;
  const config = ctx.model.app.config;
  return (
    <Form ctx={ctx} action="/ai/connections" class="stack narrow" id="create-connection">
      {props.error && (
        <p class="flash error" role="alert">
          {props.error}
        </p>
      )}
      <label>
        Name
        <input name="name" required maxlength={80} value={values?.name} />
      </label>
      <label>
        Client
        <select name="clientType" required>
          {CLIENT_TYPES.map((t) => (
            <option value={t} selected={values?.clientType === t}>
              {t}
            </option>
          ))}
        </select>
      </label>
      <label>
        Transport
        <select name="transport" required>
          <option value="stdio" selected={values?.transport === "stdio"}>
            stdio (local, docker compose exec)
          </option>
          <option value="http" selected={values?.transport === "http"}>
            Streamable HTTP
          </option>
        </select>
      </label>
      <label>
        Sign-in
        <select name="auth" required>
          <option value="token" selected={values?.auth === "token"}>
            bearer token
          </option>
          <option value="oauth" selected={values?.auth === "oauth"}>
            OAuth 2.1 (needs ai.http.publicUrl)
          </option>
        </select>
      </label>
      <fieldset class="choices">
        <legend>Projects this connection may read</legend>
        {ctx.model.projects().map((p) => (
          <label>
            <input
              type="checkbox"
              name="scopes"
              value={p.id}
              checked={values?.scopes.includes(p.id)}
            />{" "}
            {p.name} <span class="muted">({p.realm})</span>
          </label>
        ))}
      </fieldset>
      <label>
        Expires after (days, at most {config.ai.maxConnectionDays})
        <input
          type="number"
          name="expiresInDays"
          min={1}
          max={config.ai.maxConnectionDays}
          value={values?.expiresInDays ?? String(Math.min(30, config.ai.maxConnectionDays))}
          required
        />
      </label>
      <label>
        OAuth redirect URIs (one per line; OAuth only)
        <textarea
          name="redirectUris"
          rows={2}
          placeholder="https://claude.ai/api/mcp/auth_callback"
        >
          {values?.redirectUris}
        </textarea>
      </label>
      <button type="submit">Create connection</button>
    </Form>
  );
}

function ConnectionsTable(props: { ctx: PageContext; rows: ConnectionRow[]; hidden: number }) {
  if (props.rows.length === 0 && props.hidden === 0) return <Empty text="no connections yet" />;
  return (
    <>
      <div class="scroll">
        <table>
          <thead>
            <tr>
              <th scope="col">Name</th>
              <th scope="col">State</th>
              <th scope="col">Client</th>
              <th scope="col">Transport</th>
              <th scope="col">Projects</th>
              <th scope="col">Created</th>
              <th scope="col">Expires</th>
              <th scope="col">Last call</th>
            </tr>
          </thead>
          <tbody>
            {props.rows.map(({ connection: c, state, lastCall }) => (
              <tr>
                <td>
                  <a href={`/ai/connections/${encodeURIComponent(c.id)}`}>{c.name}</a>
                </td>
                <td>
                  <Pill text={state} tone={STATE_TONE[state]} />
                </td>
                <td>{c.clientType}</td>
                <td>
                  {c.transport} · {c.auth}
                </td>
                <td>{c.scopes.join(", ")}</td>
                <td>
                  {c.createdBy} <When at={c.createdAt} />
                </td>
                <td>
                  <When at={c.expiresAt} />
                </td>
                <td>
                  <When at={lastCall} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {props.hidden > 0 && (
        <p class="muted">
          {props.hidden} connection(s) include projects in realms you cannot see and are not listed.
        </p>
      )}
    </>
  );
}

function detailOf(e: AuditEntry): Record<string, unknown> {
  return json<Record<string, unknown>>(e.detail, {});
}

function ConnectionLink(props: { id: string; name: string }) {
  return <a href={`/ai/connections/${encodeURIComponent(props.id)}`}>{props.name}</a>;
}

/** Assistant calls are audited as `ai:<connection id>`; operators know connections by name, which need not be unique. */
function Who(props: { e: AuditEntry; names: Map<string, string> }) {
  const { actor } = props.e;
  const id = actor.startsWith("ai:") ? actor.slice(3) : undefined;
  const name = id === undefined ? undefined : props.names.get(id);
  if (id === undefined || name === undefined) return <>{actor}</>;
  return <ConnectionLink id={id} name={name} />;
}

/** Connection actions target the connection itself; show it the way the connection list does. */
function Target(props: { e: AuditEntry; names: Map<string, string> }) {
  const { target, action } = props.e;
  if (target === null) return <></>;
  const name = action.startsWith("ai.connection.") ? props.names.get(target) : undefined;
  if (name === undefined) return <>{target}</>;
  return <ConnectionLink id={target} name={name} />;
}

function RecentCalls(props: { calls: AuditEntry[]; names: Map<string, string> }) {
  if (props.calls.length === 0) return <Empty text="no calls recorded yet" />;
  return (
    <div class="scroll">
      <table>
        <thead>
          <tr>
            <th scope="col">When</th>
            <th scope="col">Who</th>
            <th scope="col">Action</th>
            <th scope="col">Project / run</th>
            <th scope="col">Outcome</th>
            <th scope="col">Via</th>
            <th scope="col">Bytes</th>
          </tr>
        </thead>
        <tbody>
          {props.calls.map((e) => {
            const d = detailOf(e);
            return (
              <tr>
                <td>
                  <When at={e.at} />
                </td>
                <td>
                  <Who e={e} names={props.names} />
                </td>
                <td>
                  <code>{e.action}</code>
                </td>
                <td>
                  <Target e={e} names={props.names} />
                </td>
                <td>
                  <Pill text={e.outcome} tone={e.outcome === "ok" ? "running" : "failed"} />
                  {typeof d.error === "string" ? ` ${d.error}` : ""}
                  {typeof d.requested === "string" ? ` (requested ${d.requested})` : ""}
                </td>
                <td>{typeof d.via === "string" ? d.via : ""}</td>
                <td>
                  {typeof d.resultBytes === "number" ? d.resultBytes.toLocaleString("en-US") : ""}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

export function AiPage(props: {
  ctx: PageContext;
  rows: ConnectionRow[];
  hidden: number;
  calls: AuditEntry[];
  error?: string;
  values?: CreateValues;
}) {
  const { ctx } = props;
  return (
    <Layout ctx={ctx} title="AI integrations">
      <Card title="Read-only access for AI assistants" wide>
        <p>
          ChatGPT, Claude and any other MCP client can read project state through these connections.
          Every tool is read-only, every call is audited, and returned repository, run and report
          text is marked as untrusted data. See docs/ai-integrations.md.
        </p>
        <Exposure ctx={ctx} />
      </Card>
      <Card title="Connections" wide>
        <ConnectionsTable ctx={ctx} rows={props.rows} hidden={props.hidden} />
      </Card>
      <Card title="New connection" wide>
        <CreateForm ctx={ctx} error={props.error} values={props.values} />
      </Card>
      <Card title="Recent calls and changes" wide>
        <RecentCalls
          calls={props.calls}
          names={new Map(props.rows.map((r) => [r.connection.id, r.connection.name]))}
        />
      </Card>
    </Layout>
  );
}

function Instructions(props: { items: Instruction[] }) {
  return (
    <>
      {props.items.map((i) => (
        <section>
          <h3>{i.title}</h3>
          <ul>
            {i.steps.map((s) => (
              <li>{s}</li>
            ))}
          </ul>
          {i.snippet && <pre>{i.snippet}</pre>}
        </section>
      ))}
    </>
  );
}

export function ConnectionPage(props: {
  ctx: PageContext;
  row: ConnectionRow;
  calls: AuditEntry[];
}) {
  const { ctx } = props;
  const { connection: c, state } = props.row;
  const config = ctx.model.app.config;
  const ended = state === "revoked" || state === "expired";
  return (
    <Layout ctx={ctx} title={`AI connection ${c.name}`}>
      <Card title="Connection" wide>
        <dl class="stats">
          <div>
            <dt>state</dt>
            <dd>
              <Pill text={state} tone={STATE_TONE[state]} />
            </dd>
          </div>
          <div>
            <dt>client · transport · sign-in</dt>
            <dd>
              {c.clientType} · {c.transport} · {c.auth}
            </dd>
          </div>
          <div>
            <dt>projects</dt>
            <dd>{c.scopes.join(", ")}</dd>
          </div>
          <div>
            <dt>expires</dt>
            <dd>
              <When at={c.expiresAt} />
            </dd>
          </div>
          <div>
            <dt>created</dt>
            <dd>
              {c.createdBy} <When at={c.createdAt} />
            </dd>
          </div>
          {c.revokedAt && (
            <div>
              <dt>revoked</dt>
              <dd>
                {c.revokedBy} <When at={c.revokedAt} />
              </dd>
            </div>
          )}
        </dl>
        {!ended && (
          <Form ctx={ctx} action="/actions/ai/test" class="inline">
            <input type="hidden" name="id" value={c.id} />
            <button type="submit">Test connection</button>
          </Form>
        )}
        {!c.revokedAt && (
          <Form ctx={ctx} action="/actions/ai/revoke" class="inline">
            <input type="hidden" name="id" value={c.id} />
            <label>
              <input type="checkbox" name="confirm" value="true" required /> revoke now; the next
              call fails
            </label>
            <button type="submit">Revoke</button>
          </Form>
        )}
      </Card>
      <Card title="How to connect" wide>
        {ended ? (
          <Empty text={`this connection is ${state}; create a new one to connect again`} />
        ) : (
          <Instructions items={connectionInstructions(c, config)} />
        )}
      </Card>
      <Card title="Recent calls" wide>
        <RecentCalls calls={props.calls} names={new Map([[c.id, c.name]])} />
      </Card>
    </Layout>
  );
}

export function CreatedPage(props: {
  ctx: PageContext;
  connection: Connection;
  secret: ConnectionSecret;
}) {
  const { ctx, connection: c, secret } = props;
  return (
    <Layout ctx={ctx} title="Connection created">
      <Card title="Copy the credential now — it is shown once" wide>
        <p>
          Mission Control stores only a hash. If the credential is lost, revoke this connection and
          create a new one.
        </p>
        {secret.kind === "token" ? (
          <dl class="stats">
            <div>
              <dt>connection token</dt>
              <dd>
                <code class="secret">{secret.token}</code>
              </dd>
            </div>
          </dl>
        ) : (
          <dl class="stats">
            <div>
              <dt>client ID</dt>
              <dd>
                <code>{secret.clientId}</code>
              </dd>
            </div>
            <div>
              <dt>client secret</dt>
              <dd>
                <code class="secret">{secret.clientSecret}</code>
              </dd>
            </div>
          </dl>
        )}
        <p>
          <a href={`/ai/connections/${encodeURIComponent(c.id)}`}>Continue to {c.name}</a>
        </p>
      </Card>
      <Card title="How to connect" wide>
        <Instructions items={connectionInstructions(c, ctx.model.app.config)} />
      </Card>
    </Layout>
  );
}

export function ConsentPage(props: {
  ctx: PageContext;
  connection: Connection;
  params: Record<string, string>;
}) {
  const { ctx, connection: c } = props;
  return (
    <Layout ctx={ctx} title="Allow read-only access?">
      <Card title={`${c.name} (${c.clientType}) asks to read Mission Control`} wide>
        <p>
          It may read, never change, these projects until <When at={c.expiresAt} />:{" "}
          <strong>{c.scopes.join(", ")}</strong>. The access token is valid for one hour and is
          refreshed until the connection expires or is revoked.
        </p>
        <p class="muted">Redirects to {props.params.redirect_uri}</p>
        <Form ctx={ctx} action="/oauth/authorize" class="inline">
          {Object.entries(props.params).map(([k, v]) => (
            <input type="hidden" name={k} value={v} />
          ))}
          <button type="submit" name="decision" value="approve">
            Allow
          </button>
          <button type="submit" name="decision" value="deny">
            Deny
          </button>
        </Form>
      </Card>
    </Layout>
  );
}

export function OAuthErrorPage(props: { ctx: PageContext; message: string }) {
  return (
    <Layout ctx={props.ctx} title="Authorization refused">
      <Card title="This authorization request cannot be served" wide>
        <p>{props.message}</p>
        <p class="muted">Nothing was sent to the requesting application.</p>
      </Card>
    </Layout>
  );
}
