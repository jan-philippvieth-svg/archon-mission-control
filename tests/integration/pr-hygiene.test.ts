import { describe, expect, test } from "bun:test";
import { mainSha, type SyntheticPull } from "../../mocks/github.ts";
import { CONTRACTS } from "../../src/ai/contract.ts";
import { ReadService } from "../../src/ai/service.ts";
import { HYGIENE_REFRESH_MS } from "../../src/github/hygiene.ts";
import { sha256Hex } from "../../src/web/auth.ts";
import { ReadModel } from "../../src/web/data.ts";
import { createServer } from "../../src/web/server.ts";
import { connect, envelopeOf } from "../fixtures/ai.ts";
import { harness } from "../fixtures/harness.ts";

const REPO = "demo-org/demo-docs";
const sha = (n: string) => n.padEnd(40, "b");
const M0 = mainSha(REPO);
const GREEN = [{ name: "test", status: "completed", conclusion: "success" }];

/**
 * #1 carries the stack of #2; #5 contains #3 (same base); #6 has #5's head; #4 is merged into
 * main; #7 waits on checks; #8 has been idle for 40 days.
 */
function scenario() {
  const h = harness();
  const iso = (days: number) => new Date(h.now() - days * 86_400_000).toISOString();
  const pull = (
    number: number,
    head: string,
    ref: string,
    base = "main",
    days = 1,
  ): SyntheticPull => ({
    number,
    node_id: `PR_docs_${number}`,
    title: `Synthetic docs change ${number}`,
    html_url: `https://github.com/${REPO}/pull/${number}`,
    draft: true,
    state: "open",
    body: null,
    updated_at: iso(days),
    head: { ref, sha: head, repo: { full_name: REPO } },
    base: { ref: base },
    user: { login: "demo-bot" },
  });
  const [A1, A2, B1, B2, C1, M1, D1, E1] = ["a1", "a2", "b1", "b2", "c1", "e0", "d1", "e1"].map(
    sha,
  ) as [string, string, string, string, string, string, string, string];
  h.github.pulls.set(REPO, [
    pull(1, A1, "archon/base"),
    pull(2, A2, "archon/stacked", "archon/base"),
    pull(3, B1, "archon/first-try"),
    pull(4, C1, "archon/landed"),
    pull(5, B2, "archon/second-try"),
    pull(6, B2, "archon/second-try-copy"),
    pull(7, D1, "archon/waiting"),
    pull(8, E1, "archon/forgotten", "main", 40),
  ]);
  h.github.graph.set(REPO, {
    branches: { main: M1, "archon/base": A1 },
    parents: {
      [M0]: [],
      [C1]: [M0],
      [M1]: [C1],
      [A1]: [M0],
      [A2]: [A1],
      [B1]: [M0],
      [B2]: [B1],
      [D1]: [M0],
      [E1]: [M0],
    },
  });
  for (const head of [A1, A2, B1, B2, C1, E1]) h.github.checkRuns.set(head, GREEN);
  h.github.checkRuns.set(D1, [{ name: "test", status: "in_progress", conclusion: null }]);
  return { h, M1, D1, C1 };
}

const docs = (h: ReturnType<typeof harness>) =>
  new ReadModel(h.app, { name: "ops", role: "operator", realms: "all" })
    .prHygiene()
    .find((r) => r.repo === REPO);

describe("PR hygiene against a mocked GitHub", () => {
  test("a tick classifies every open PR with SHA evidence, using only GET requests", async () => {
    const { h, M1, C1 } = scenario();
    await h.app.orchestrator.tick();
    const hygiene = docs(h)?.hygiene;
    expect(hygiene?.defaultBranch).toBe("main");
    expect(hygiene?.pulls.map((p) => [p.number, p.classification, p.recommendation])).toEqual([
      [1, "stacked-base", "keep: base of #2"],
      [2, "active", "keep"],
      [3, "superseded", "close with reference to #5"],
      [4, "integrated", "close: already integrated into main"],
      [5, "active", "keep"],
      [6, "duplicate", "close as duplicate of #5"],
      [7, "checks-pending", "keep: pending checks"],
      [8, "stale", "review: no update for 40 days"],
    ]);
    const landed = hygiene?.pulls.find((p) => p.number === 4);
    expect(landed?.evidence).toContainEqual({
      check: `compare main@${M1.slice(0, 7)}...${C1.slice(0, 7)}`,
      result: "behind, ahead by 0, behind by 1 (head is an ancestor of the branch tip)",
    });
    expect(landed?.commands).toContain(
      `git merge-base --is-ancestor ${C1} ${M1} && echo contained`,
    );
    expect(h.github.writes).toEqual([]);
    expect(h.github.requests.filter((r) => r.method !== "GET")).toEqual([]);
  });

  test("unchanged heads reuse the ancestry; after the refresh interval a moved main re-evaluates", async () => {
    const { h, M1, D1 } = scenario();
    await h.app.orchestrator.tick();
    const compares = () => h.github.requests.filter((r) => r.path.includes("/compare/")).length;
    const before = compares();
    expect(before).toBeGreaterThan(0);
    h.advance(60_000);
    await h.app.orchestrator.tick();
    expect(compares()).toBe(before);

    const M2 = sha("f2");
    const graph = h.github.graph.get(REPO);
    if (!graph) throw new Error("no graph");
    graph.parents[M2] = [M1, D1];
    graph.branches.main = M2;
    h.advance(HYGIENE_REFRESH_MS);
    await h.app.orchestrator.tick();
    expect(docs(h)?.hygiene?.pulls.find((p) => p.number === 7)?.classification).toBe("integrated");
  });

  test("a failed compare is evidence, not a recommendation", async () => {
    const { h } = scenario();
    h.github.failures.push({ path: /\/compare\//, status: 502 });
    await h.app.orchestrator.tick();
    const pr4 = docs(h)?.hygiene?.pulls.find((p) => p.number === 4);
    expect(pr4).toMatchObject({ classification: "unverified", action: "review" });
    expect(pr4?.evidence[0]?.result).toContain("ancestry unavailable");
  });

  test("a failing branch read is retried only after the refresh interval, even when heads change", async () => {
    const { h } = scenario();
    h.github.failures.push({ path: /\/branches\//, status: 502 });
    const branchReads = () =>
      h.github.requests.filter((r) => r.path.startsWith(`/repos/${REPO}/branches/`)).length;
    await h.app.orchestrator.tick();
    expect(branchReads()).toBe(1);
    const pr2 = docs(h)?.hygiene?.pulls.find((p) => p.number === 2);
    expect(pr2).toMatchObject({ classification: "unverified", action: "review" });
    expect(pr2?.evidence).toContainEqual({
      check: "ancestry",
      result: expect.stringContaining("ancestry unavailable: "),
    });

    h.advance(60_000);
    await h.app.orchestrator.tick();
    const pulls = h.github.pulls.get(REPO) ?? [];
    const first = pulls[0];
    if (!first) throw new Error("no pull");
    pulls[0] = { ...first, head: { ...first.head, sha: sha("a9") } };
    h.advance(60_000);
    await h.app.orchestrator.tick();
    expect(branchReads()).toBe(1);

    h.advance(HYGIENE_REFRESH_MS);
    await h.app.orchestrator.tick();
    expect(branchReads()).toBe(2);
  });

  test("the view is read-only and realm-filtered; viewers are refused", async () => {
    const { h } = scenario();
    await h.app.orchestrator.tick();
    const local = await createServer(h.app).request("/pr-hygiene");
    const html = await local.text();
    expect(local.status).toBe(200);
    expect(html).toContain("close with reference to #5");
    expect(html).toContain(`gh pr close 3 --repo ${REPO}`);
    expect(html.match(/<form[^>]*action="([^"]*)"/g) ?? []).toEqual([]);

    const tokens = { dev: "synthetic-business-dev", viewer: "synthetic-viewer" };
    const users = [
      {
        name: "biz-dev",
        role: "developer",
        tokenSha256: sha256Hex(tokens.dev),
        realms: ["business"],
      },
      {
        name: "watcher",
        role: "viewer",
        tokenSha256: sha256Hex(tokens.viewer),
        realms: ["private"],
      },
    ];
    const t = harness({ config: { auth: { mode: "token", users } } });
    await t.app.orchestrator.tick();
    const web = createServer(t.app, { remoteAddress: () => "127.0.0.1" });
    const as = async (token: string) => {
      const res = await web.request("/login", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token }).toString(),
      });
      const cookie = (res.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
      return web.request("/pr-hygiene", { headers: { cookie } });
    };
    const dev = await (await as(tokens.dev)).text();
    expect(dev).toContain("demo-org/demo-web");
    expect(dev).not.toContain("demo-org/demo-api");
    expect((await as(tokens.viewer)).status).toBe(403);
  });

  test("get_pr_hygiene answers only for the connection's projects, titles as untrusted text", async () => {
    const { h } = scenario();
    await h.app.orchestrator.tick();
    const service = new ReadService(h.app);
    const { connection } = connect(h, { scopes: ["cb-demo-docs"] });
    const out = await service.call(connection.id, "get_pr_hygiene", {}, "read-api");
    const data = envelopeOf(CONTRACTS.get_pr_hygiene, out.envelope).data;
    expect(data.repos.map((r) => r.repo)).toEqual([REPO]);
    const pr3 = data.repos[0]?.pulls.find((p) => p.number === 3);
    expect(pr3?.title).toEqual({
      kind: "untrusted-text",
      text: "Synthetic docs change 3",
      truncated: false,
    });
    expect(pr3?.commands.some((c) => c.startsWith("gh pr close 3"))).toBe(true);
    const foreign = await service.call(
      connection.id,
      "get_pr_hygiene",
      { project: "cb-demo-api" },
      "read-api",
    );
    expect(foreign.ok ? null : foreign.envelope.error.code).toBe("not_found");
  });
});
