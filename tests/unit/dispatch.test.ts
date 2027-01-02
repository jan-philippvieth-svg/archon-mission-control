import { describe, expect, spyOn, test } from "bun:test";
import { type AttentionItem, attentionItemSchema } from "../../src/archon/types.ts";
import { log } from "../../src/log.ts";
import { isDraftExitGate } from "../../src/orchestrator/dispatch.ts";

const WORDING: Record<string, { label: string; does: string }> = {
  finish: {
    label: "Finish, leave as draft",
    does: "Ends the run with the pull request left as an open draft.",
  },
  ready: { label: "Mark the pull request ready", does: "Takes the pull request out of draft." },
  rerun: { label: "Rerun delivery", does: "Runs the delivery stage again with a note." },
};
const wording = (id: string) => WORDING[id] ?? { label: id, does: "synthetic" };

/** Archon 0.13.2's select item as `GET /api/runs/attention?all=true` serves it; values synthetic. */
function liveItem(ids: string[], occurrence = "00000000-0000-4000-8000-0000000000aa") {
  return {
    kind: "attention",
    runId: "00000000-0000-4000-8000-000000000001",
    workflow: "archon-deliver",
    project: {},
    parentRunId: null,
    fanOut: null,
    revision: 1,
    labels: {},
    pausedAt: "2027-01-01T00:00:00.000Z",
    context: {},
    node: "cycle.attend__ask",
    occurrence,
    message: "synthetic gate message",
    form: "select",
    options: ids.map((id) => {
      const { label, does } = wording(id);
      return { id, label, does, value: { id, label, does, effect: id, ruling: "" } };
    }),
    recommendation: {},
  };
}

const parse = (raw: unknown): AttentionItem => attentionItemSchema.parse(raw);

const ORDERS = [
  ["finish", "ready", "rerun"],
  ["ready", "finish", "rerun"],
  ["rerun", "ready", "finish"],
];

describe("attention options", () => {
  test.each(ORDERS)("the live select item parses in the order %p, %p, %p", (...ids) => {
    const item = parse(liveItem(ids));
    expect(item.form).toBe("select");
    expect(item.options).toEqual(ids.map((id) => ({ id, ...wording(id), effect: id })));
  });

  test("the earlier string and {value: string} shapes still parse", () => {
    const base = { kind: "awaiting_response", runId: "run-1", workflow: "demo-implement" };
    expect(parse({ ...base, options: ["ready", "finish"] }).options).toEqual([
      { id: "ready", label: "ready" },
      { id: "finish", label: "finish" },
    ]);
    expect(
      parse({ ...base, options: [{ value: "ready", label: "Ready" }, { value: "finish" }] })
        .options,
    ).toEqual([
      { id: "ready", label: "Ready" },
      { id: "finish", label: "finish" },
    ]);
  });

  test("an unknown shape reads as none and is logged once per occurrence", () => {
    const warn = spyOn(log, "warn").mockImplementation(() => {});
    try {
      const unknown = { ...liveItem([], "occ-unknown-shape"), options: [{ label: "no id" }] };
      expect(parse(unknown).options).toBeUndefined();
      expect(parse(unknown).options).toBeUndefined();
      parse({ ...unknown, occurrence: "occ-unknown-shape-2" });
      expect(warn.mock.calls.map((c) => c[1]?.occurrence)).toEqual([
        "occ-unknown-shape",
        "occ-unknown-shape-2",
      ]);
    } finally {
      warn.mockRestore();
    }
  });
});

describe("isDraftExitGate", () => {
  test.each(ORDERS)("the live gate offering %p, %p, %p is the Draft gate", (...ids) => {
    expect(isDraftExitGate(parse(liveItem(ids)))).toBe(true);
  });

  test.each([
    [["ready", "rerun"]],
    [["finish", "rerun"]],
    [["finish"]],
    [["ready"]],
    [["ready", "merge"]],
    [[]],
  ])("the live gate offering %p is not", (ids) => {
    expect(isDraftExitGate(parse(liveItem(ids)))).toBe(false);
  });

  test("a gate without an occurrence cannot be answered", () => {
    const item = parse(liveItem(["ready", "finish"]));
    expect(isDraftExitGate({ ...item, occurrence: undefined })).toBe(false);
  });
});
