import { describe, expect, test } from "bun:test";
import { createMockArchon } from "../../mocks/archon.ts";
import { fetchInto } from "../../mocks/github.ts";
import { ArchonClient, ArchonError } from "../../src/archon/client.ts";
import { actionAvailable, probeCompatibility } from "../../src/archon/compat.ts";
import { runUsage } from "../../src/archon/types.ts";

function client(mock = createMockArchon()) {
  return {
    mock,
    archon: new ArchonClient({
      baseUrl: "http://archon.example.com",
      timeoutMs: 1000,
      fetch: fetchInto(mock.app),
    }),
  };
}

describe("Archon client against the mock", () => {
  test("reads runs across projects with counts and current step", async () => {
    const { archon } = client();
    const result = await archon.dashboardRuns({ limit: 100 });
    expect(result.total).toBe(6);
    expect(result.counts.running).toBe(2);
    const running = result.runs.find((r) => r.id === "run-api-0001");
    expect(running?.current_step_name).toBe("implement");
    expect(running?.owner_observation).toBe("reachable");
  });

  test("run detail exposes the failing node", async () => {
    const { archon } = client();
    const detail = await archon.runDetail("run-web-0003");
    expect(detail.run.terminal_record?.first_failed_node).toBe("create-pr");
  });

  test("an Archon error carries status and message", async () => {
    const { archon } = client();
    const err = await archon.cancel("run-docs-0005").catch((e) => e);
    expect(err).toBeInstanceOf(ArchonError);
    expect((err as ArchonError).status).toBe(409);
    expect((err as ArchonError).message).toContain("No live owner");
  });

  test("usage parsing keeps unknown token totals unknown", () => {
    expect(runUsage({ total_cost_usd: 0.21, total_tokens_unknown: true })).toEqual({
      costUsd: 0.21,
      tokensIn: null,
      tokensOut: null,
      tokensUnknown: true,
    });
    expect(runUsage({})).toEqual({
      costUsd: null,
      tokensIn: null,
      tokensOut: null,
      tokensUnknown: false,
    });
    expect(runUsage({ total_tokens_in: 5, total_tokens_out: null }).tokensUnknown).toBe(true);
  });
});

describe("compatibility probe", () => {
  test("tested version with every operation allows actions", async () => {
    const { archon } = client();
    const report = await probeCompatibility(archon, null);
    expect(report.version).toBe("0.13.2");
    expect(report.actionsAllowed).toBe(true);
    expect(Object.values(report.available).every(Boolean)).toBe(true);
  });

  test("untested version runs read-only until acknowledged", async () => {
    const { archon } = client(createMockArchon({ version: "0.99.0" }));
    const report = await probeCompatibility(archon, null);
    expect(report.actionsAllowed).toBe(false);
    expect(actionAvailable(report, "launch").reason).toContain("untested");
    const acknowledged = await probeCompatibility(archon, "0.99.0");
    expect(acknowledged.actionsAllowed).toBe(true);
  });

  test("a missing action path disables only that action", async () => {
    const { archon } = client(createMockArchon({ missing: ["abandon"] }));
    const report = await probeCompatibility(archon, null);
    expect(actionAvailable(report, "abandon").ok).toBe(false);
    expect(actionAvailable(report, "resume").ok).toBe(true);
  });

  test("a missing conversation lookup marks only that read unavailable", async () => {
    const { archon } = client(createMockArchon({ missing: ["conversationRuns"] }));
    const report = await probeCompatibility(archon, null);
    expect(report.available.conversationRuns).toBe(false);
    expect(report.available.runDetail).toBe(true);
    expect(report.actionsAllowed).toBe(true);
    expect((await archon.runDetail("run-api-0001")).run.id).toBe("run-api-0001");
  });

  test("a conversation's runs are found through its database id", async () => {
    const { archon } = client();
    const created = await archon.createConversation("cb-demo-api");
    await archon.launch("demo-implement", {
      conversationId: created.conversationId,
      message: "synthetic",
    });
    const conversation = await archon.conversation(created.conversationId);
    expect(conversation.id).toBe(created.id);
    const { runs } = await archon.conversationRuns(conversation.id);
    expect(runs.map((r) => r.user_message)).toEqual(["synthetic"]);
  });

  test("unreachable Archon is reported, not thrown", async () => {
    const archon = new ArchonClient({
      baseUrl: "http://archon.example.com",
      timeoutMs: 100,
      fetch: (async () => {
        throw new Error("connection refused");
      }) as unknown as typeof fetch,
    });
    const report = await probeCompatibility(archon, null);
    expect(report.reachable).toBe(false);
    expect(report.error).toContain("connection refused");
  });
});
