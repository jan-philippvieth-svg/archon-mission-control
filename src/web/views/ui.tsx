import type { Child, PropsWithChildren } from "hono/jsx";
import { atLeast, type Role, type User } from "../auth.ts";
import { readState } from "../../orchestrator/state.ts";
import type { ReadModel, Sourced } from "../data.ts";

export interface PageContext {
  model: ReadModel;
  user: User;
  csrf: string;
  path: string;
  flash: { ok?: string; error?: string };
  demo: boolean;
  /** Login and logout links only make sense when sessions exist. */
  sessions: boolean;
}

const NAV: Array<{ href: string; label: string; role: Role }> = [
  { href: "/", label: "Overview", role: "viewer" },
  { href: "/management", label: "Management", role: "viewer" },
  { href: "/developer", label: "Developer", role: "developer" },
  { href: "/ci", label: "CI & limits", role: "developer" },
  { href: "/operator", label: "Operator", role: "operator" },
  { href: "/queue", label: "Backlog", role: "developer" },
  { href: "/health", label: "Host health", role: "developer" },
  { href: "/decisions", label: "Decisions", role: "developer" },
  { href: "/activity", label: "Activity", role: "viewer" },
];

/** Why Mission Control can send no action to Archon right now; empty when it can. */
export function archonBlockers(model: ReadModel): string[] {
  const reasons: string[] = [];
  if (model.app.config.access.readOnly)
    reasons.push("writes are off in the configuration (access.readOnly)");
  const compat = model.compat().data;
  if (compat && !compat.reachable) reasons.push("Archon is unreachable");
  else if (compat && !compat.actionsAllowed)
    reasons.push(
      `Archon ${compat.version ?? "(version not reported)"} is untested and not acknowledged by an operator`,
    );
  return reasons;
}

/** Why Mission Control starts no Archon run right now; empty when it may. */
export function launchPauses(model: ReadModel): string[] {
  const reasons = archonBlockers(model);
  const state = readState(model.app.db);
  if (state.emergencyStop) reasons.push(`emergency stop: ${state.stopReason ?? "engaged"}`);
  return reasons;
}

export function Layout(props: PropsWithChildren<{ ctx: PageContext; title: string }>) {
  const { ctx } = props;
  const pauses = launchPauses(ctx.model);
  return (
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>{`${props.title} · Archon Mission Control`}</title>
        <link rel="stylesheet" href="/static/app.css" />
        <script src="/static/client.js" defer />
      </head>
      <body>
        {ctx.demo && (
          <div class="demo-banner" role="note">
            SYNTHETIC DEMO DATA — mock Archon and mock GitHub, no real projects
          </div>
        )}
        {pauses.length > 0 && (
          <div class="read-only-banner" role="note">
            {ctx.model.app.config.access.readOnly
              ? "Read-only: Mission Control sends nothing to Archon or GitHub"
              : "Mission Control starts no Archon runs"}{" "}
            — {pauses.join("; ")}
          </div>
        )}
        <header class="top">
          <a class="brand" href="/">
            Archon Mission Control
          </a>
          <nav aria-label="Views">
            {NAV.filter((n) => atLeast(ctx.user, n.role)).map((n) => (
              <a href={n.href} aria-current={ctx.path === n.href ? "page" : undefined}>
                {n.label}
              </a>
            ))}
          </nav>
          <div class="who">
            <span>
              {ctx.user.name} · {ctx.user.role}
            </span>
            {ctx.sessions && (
              <Form ctx={ctx} action="/logout" class="inline">
                <button type="submit" class="link">
                  Sign out
                </button>
              </Form>
            )}
          </div>
        </header>
        <main id="main">
          <h1>{props.title}</h1>
          <p class="live" id="live-status" aria-live="polite" />
          {ctx.flash.ok && (
            <p class="flash ok" role="status">
              {ctx.flash.ok}
            </p>
          )}
          {ctx.flash.error && (
            <p class="flash error" role="alert">
              {ctx.flash.error}
            </p>
          )}
          {props.children}
        </main>
      </body>
    </html>
  );
}

/** A POST form carrying the CSRF token and the page to return to. */
export function Form(
  props: PropsWithChildren<{ ctx: PageContext; action: string; class?: string; id?: string }>,
) {
  return (
    <form method="post" action={props.action} class={props.class} id={props.id}>
      <input type="hidden" name="csrf" value={props.ctx.csrf} />
      <input type="hidden" name="back" value={props.ctx.path} />
      {props.children}
    </form>
  );
}

export function Card(props: PropsWithChildren<{ title: string; id?: string; wide?: boolean }>) {
  return (
    <section class={props.wide ? "card wide" : "card"} id={props.id} aria-label={props.title}>
      <h2>{props.title}</h2>
      {props.children}
    </section>
  );
}

export function When(props: { at: string | null | undefined }) {
  if (!props.at) return <span class="muted">never</span>;
  return <time datetime={props.at}>{props.at.replace("T", " ").slice(0, 19)} UTC</time>;
}

/** Provenance of a block; stale or failed data says so with its source and timestamp. */
export function SourceNote(props: { s: Sourced<unknown> }) {
  const { s } = props;
  if (s.freshness === "fresh") {
    return (
      <p class="source">
        Source: {s.source} · fetched <When at={s.fetchedAt} />
      </p>
    );
  }
  const label = s.freshness === "stale" ? "Stale" : "Unavailable";
  return (
    <p class={`source ${s.freshness}`} role="note">
      {label} — {s.source}
      {s.fetchedAt ? (
        <>
          {" "}
          · last good data <When at={s.fetchedAt} />
        </>
      ) : null}
      {s.attemptedAt ? (
        <>
          {" "}
          · last attempt <When at={s.attemptedAt} />
        </>
      ) : null}
      {s.error ? `: ${s.error}` : ""}
    </p>
  );
}

/** Numbers that were never measured render as "no data", never as zero. */
export function Num(props: { v: number | null | undefined; unit?: string; digits?: number }) {
  if (props.v === null || props.v === undefined) return <span class="muted">no data</span>;
  const text =
    props.digits === undefined ? props.v.toLocaleString("en-US") : props.v.toFixed(props.digits);
  return (
    <span>
      {text}
      {props.unit ? ` ${props.unit}` : ""}
    </span>
  );
}

export function Usd(props: { v: number | null | undefined }) {
  if (props.v === null || props.v === undefined) return <span class="muted">no data</span>;
  return <span>${props.v.toFixed(2)}</span>;
}

export function Pill(props: { text: string; tone?: string }) {
  return <span class={`pill ${props.tone ?? props.text}`}>{props.text}</span>;
}

export function Ext(props: { href: string | null | undefined; children: Child }) {
  if (!props.href) return <>{props.children}</>;
  return (
    <a href={props.href} rel="noreferrer noopener" target="_blank">
      {props.children}
    </a>
  );
}

export function ForbiddenPage(props: { ctx: PageContext; role: Role }) {
  return (
    <Layout ctx={props.ctx} title="Not permitted">
      <Card title="Not permitted" wide>
        <p>
          This page needs the {props.role} role; you are signed in as {props.ctx.user.role}. Ask an
          operator for access.
        </p>
      </Card>
    </Layout>
  );
}

export function Empty(props: { text: string }) {
  return <p class="muted empty">{props.text}</p>;
}

export interface Series {
  label: string;
  points: Array<{ x: number; y: number | null }>;
  tone: string;
}

/** Server-rendered line chart; gaps in the data stay gaps. */
export function LineChart(props: { series: Series[]; title: string; yLabel: string }) {
  const w = 640;
  const h = 180;
  const pad = 32;
  const all = props.series.flatMap((s) => s.points.filter((p) => p.y !== null));
  if (all.length === 0) return <Empty text={`${props.title}: no samples yet`} />;
  const xs = all.map((p) => p.x);
  const ys = all.map((p) => p.y as number);
  const [x0, x1] = [Math.min(...xs), Math.max(...xs)];
  const yMax = Math.max(1, ...ys);
  const sx = (x: number) => pad + ((x - x0) / Math.max(1, x1 - x0)) * (w - 2 * pad);
  const sy = (y: number) => h - pad - (y / yMax) * (h - 2 * pad);
  const path = (s: Series) => {
    let d = "";
    let pen = false;
    for (const p of s.points) {
      if (p.y === null) {
        pen = false;
        continue;
      }
      d += `${pen ? "L" : "M"}${sx(p.x).toFixed(1)},${sy(p.y).toFixed(1)}`;
      pen = true;
    }
    return d;
  };
  return (
    <figure class="chart">
      <svg viewBox={`0 0 ${w} ${h}`} role="img" aria-label={props.title}>
        <title>{props.title}</title>
        <line x1={pad} y1={h - pad} x2={w - pad} y2={h - pad} class="axis" />
        <line x1={pad} y1={pad} x2={pad} y2={h - pad} class="axis" />
        <text x={4} y={pad - 8} class="tick">
          {`${yMax.toLocaleString("en-US")} ${props.yLabel}`}
        </text>
        <text x={pad} y={h - 8} class="tick">
          {new Date(x0).toISOString().slice(11, 16)}
        </text>
        <text x={w - pad} y={h - 8} class="tick" text-anchor="end">
          {new Date(x1).toISOString().slice(11, 16)} UTC
        </text>
        {props.series.map((s) => (
          <path d={path(s)} class={`series ${s.tone}`} fill="none" />
        ))}
      </svg>
      <figcaption>
        {props.series.map((s) => (
          <span class={`legend ${s.tone}`}>{s.label}</span>
        ))}
      </figcaption>
    </figure>
  );
}

export function BarChart(props: {
  bars: Array<{ label: string; value: number }>;
  title: string;
  unit: string;
}) {
  if (props.bars.length === 0) return <Empty text={`${props.title}: no data`} />;
  const w = 640;
  const h = 180;
  const pad = 28;
  const max = Math.max(...props.bars.map((b) => b.value), 0.01);
  const bw = (w - 2 * pad) / props.bars.length;
  return (
    <figure class="chart">
      <svg viewBox={`0 0 ${w} ${h}`} role="img" aria-label={props.title}>
        <title>{props.title}</title>
        <line x1={pad} y1={h - pad} x2={w - pad} y2={h - pad} class="axis" />
        {props.bars.map((b, i) => {
          const bh = (b.value / max) * (h - 2 * pad);
          return (
            <g>
              <rect
                x={pad + i * bw + 2}
                y={h - pad - bh}
                width={Math.max(1, bw - 4)}
                height={bh}
                class="bar"
              >
                <title>{`${b.label}: ${b.value} ${props.unit}`}</title>
              </rect>
              {props.bars.length <= 14 && (
                <text x={pad + i * bw + bw / 2} y={h - 10} class="tick" text-anchor="middle">
                  {b.label.slice(5)}
                </text>
              )}
            </g>
          );
        })}
        <text x={4} y={pad - 8} class="tick">
          {`${max.toFixed(2)} ${props.unit}`}
        </text>
      </svg>
    </figure>
  );
}
