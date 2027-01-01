import { describe, expect, test } from "bun:test";
import type { AttentionItem } from "../../src/archon/types.ts";
import { isDraftExitGate } from "../../src/orchestrator/dispatch.ts";

const gate = (options: string[]): AttentionItem => ({
  kind: "awaiting_response",
  runId: "run-1",
  workflow: "demo-implement",
  occurrence: "run-1:1",
  options,
});

describe("isDraftExitGate", () => {
  test.each([
    [["ready", "finish"], true],
    [["finish", "ready", "cancel"], true],
    [["finish"], false],
    [["finish", "cancel"], false],
    [["ready"], false],
    [["ready", "merge"], false],
    [["approve"], false],
    [[], false],
  ])("options %p → %p", (options, expected) => {
    expect(isDraftExitGate(gate(options))).toBe(expected);
  });

  test("a gate without an occurrence cannot be answered", () => {
    expect(isDraftExitGate({ ...gate(["ready", "finish"]), occurrence: undefined })).toBe(false);
  });
});
