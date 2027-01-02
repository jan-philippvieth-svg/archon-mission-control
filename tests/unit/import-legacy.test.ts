import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  firstHeading,
  formatPlan,
  ImportError,
  operatorDecisions,
  orderKey,
  parseManifest,
} from "../../src/queue/import-legacy.ts";

describe("operator decisions", () => {
  test("a dated section keeps each top-level list item, or the whole section, verbatim", () => {
    const text = [
      "# Work order",
      "## Operator decisions (2026-12-30) — record verbatim",
      "",
      "1. First: keep it.",
      "   - a nested point stays with its item",
      "2. Second.",
      "",
      "A paragraph after the list is not a decision.",
      "### A sub-heading inside the section",
      "",
      "- Third, under the sub-heading.",
      "## Operator decisions pending",
      "- Not decided yet.",
      "## Operator decision 2026-12-31",
      "",
      "One decision without a list,",
      "over two lines.",
    ].join("\n");
    expect(operatorDecisions(text)).toEqual([
      { date: "2026-12-30", text: "First: keep it.\n   - a nested point stays with its item" },
      { date: "2026-12-30", text: "Second." },
      { date: "2026-12-30", text: "Third, under the sub-heading." },
      { date: "2026-12-31", text: "One decision without a list,\nover two lines." },
    ]);
  });

  test("headings inside code fences and impossible dates are not decisions", () => {
    const text = [
      "```md",
      "## Operator decision (2026-12-30)",
      "- quoted as an example",
      "```",
      "## Operator decision (2026-02-30)",
      "- not a date",
    ].join("\n");
    expect(operatorDecisions(text)).toEqual([]);
  });
});

test("the first heading outside a code fence is the title", () => {
  expect(firstHeading("```sh\n# a comment\n```\n\nText\n\n## Title ##\n# Later")).toBe("Title");
  expect(firstHeading("no heading at all")).toBeNull();
});

test("work package and workstream names give the order", () => {
  expect(orderKey("p/prompts/ap3-pinning.md")).toEqual({ label: "AP-3", rank: 3 });
  expect(orderKey("p/prompts/ap1-ap2-dashboard.md")).toEqual({ label: "AP-1", rank: 1 });
  expect(orderKey("p/operator-prompts/ws-h.md")).toEqual({ label: "ws-h", rank: 8 });
  expect(orderKey("p/operator-prompts/ws-hx.md")).toBeNull();
  expect(orderKey("p/prompts/apple.md")).toBeNull();
});

describe("manifest", () => {
  const base = { schema: "amc-import-manifest/1" };
  const file = { path: "a.md", project: "p" };

  test("status and priority apply only to files that become items", () => {
    expect(() =>
      parseManifest(
        JSON.stringify({ ...base, files: [{ ...file, kind: "pending-ci", status: "done" }] }),
      ),
    ).toThrow("priority and status apply only to work-order and backlog files");
    expect(
      parseManifest(JSON.stringify({ ...base, files: [{ ...file, kind: "backlog", priority: 5 }] }))
        .files[0],
    ).toEqual({ ...file, kind: "backlog", priority: 5 });
  });

  test("unknown keys and kinds are refused", () => {
    expect(() =>
      parseManifest(JSON.stringify({ ...base, files: [{ ...file, kind: "script" }] })),
    ).toThrow(ImportError);
    expect(() =>
      parseManifest(JSON.stringify({ ...base, files: [{ ...file, kind: "report", run: true }] })),
    ).toThrow(ImportError);
  });

  test("the example describes the real layout with paths only", () => {
    const text = readFileSync(
      join(import.meta.dir, "../../config/examples/import-manifest.json"),
      "utf8",
    );
    const manifest = parseManifest(text);
    expect(new Set(manifest.files.map((f) => f.kind))).toEqual(
      new Set(["work-order", "report", "pending-ci", "backlog"]),
    );
  });
});

test("the printed plan makes untrusted text inert on a terminal", () => {
  const out = formatPlan({
    files: [
      {
        path: "p/prompts/ap1.md",
        projectId: "cb-p",
        projectName: "p",
        kind: "work-order",
        status: "open",
        sha256: "0".repeat(64),
        entry: "{}",
        state: "new",
        rules: [],
        items: [],
        decisions: [{ key: "k", date: "2026-12-30", text: "Keep\u001b[2J it‮.", exists: false }],
        ci: [],
        warnings: [],
        reason: null,
        firstBlockedAt: null,
      },
    ],
  });
  expect(out).toContain("      | Keep it.\n");
});
