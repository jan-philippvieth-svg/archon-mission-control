import { type HygieneClass, type HygieneEntry, STALE_AFTER_DAYS } from "../../github/hygiene.ts";
import type { RepoHygiene } from "../data.ts";
import { Card, Empty, Ext, Layout, type PageContext, Pill, SourceNote } from "./ui.tsx";

const TONE: Record<HygieneClass, string> = {
  "stacked-base": "completed",
  duplicate: "blocked",
  integrated: "blocked",
  superseded: "blocked",
  "checks-failing": "failed",
  "checks-blocked": "blocked",
  "checks-pending": "pending",
  stale: "pending",
  unverified: "pending",
  active: "completed",
};

function Pull(props: { e: HygieneEntry }) {
  const { e } = props;
  return (
    <li>
      <h4>
        <Ext href={e.url}>#{e.number}</Ext> {e.title}{" "}
        <Pill text={e.classification} tone={TONE[e.classification]} />
      </h4>
      <p>
        <strong>{e.recommendation}</strong>{" "}
        <span class="muted">
          {e.headRef} → {e.baseRef} · head <code>{e.headSha.slice(0, 7)}</code>
        </span>
      </p>
      {e.evidence.length > 0 && (
        <ul>
          {e.evidence.map((ev) => (
            <li>
              {ev.check}: {ev.result}
            </li>
          ))}
        </ul>
      )}
      {e.commands.length > 0 && (
        <pre>
          <code>{e.commands.join("\n")}</code>
        </pre>
      )}
    </li>
  );
}

function Repository(props: { r: RepoHygiene }) {
  const { r } = props;
  return (
    <section class="repo" aria-label={`PR hygiene ${r.repo}`}>
      <h3>
        {r.repo} <span class="muted">({r.project.name})</span>
      </h3>
      <SourceNote s={r.pulls} />
      <SourceNote s={r.ancestry} />
      {!r.hygiene ? (
        <Empty text="open pull requests not read yet" />
      ) : r.hygiene.pulls.length === 0 ? (
        <Empty text="no open pull request" />
      ) : (
        <ul class="hygiene">
          {r.hygiene.listTruncated && (
            <li class="muted">
              Only the newest {r.hygiene.pulls.length} open pull requests were read; older ones are
              not evaluated.
            </li>
          )}
          {r.hygiene.pulls.map((e) => (
            <Pull e={e} />
          ))}
        </ul>
      )}
    </section>
  );
}

export function PrHygienePage(props: { ctx: PageContext }) {
  const { ctx } = props;
  const repos = ctx.model.prHygiene();
  return (
    <Layout ctx={ctx} title="PR hygiene">
      <Card title="Open pull requests" wide>
        <p class="muted">
          Read-only. Mission Control never closes, merges or deletes anything; the commands are for
          you to review and run. Ancestry comes from GitHub's compare of each head against its base
          and default branch tips; a PR is stale after {STALE_AFTER_DAYS} days without an update.
        </p>
        {repos.length === 0 ? (
          <Empty text="no repository configured for you" />
        ) : (
          repos.map((r) => <Repository r={r} />)
        )}
      </Card>
    </Layout>
  );
}
