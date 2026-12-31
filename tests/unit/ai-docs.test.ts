import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderReadApiSchema, SCHEMA_FILE } from "../../scripts/read-api-schema.ts";
import { ERROR_CODES } from "../../src/ai/contract.ts";
import { READ_TOOLS } from "../../src/ai/tools.ts";

const doc = readFileSync(join(import.meta.dir, "../../docs/ai-read-api.md"), "utf8");

function tableRows(section: string): string[][] {
  const body = doc.split(/^## /m).find((s) => s.startsWith(`${section}\n`)) ?? "";
  return [...body.matchAll(/^\| `([a-z_]+)` +\|(.*)$/gm)].map((m) => [
    m[1] ?? "",
    ...(m[2] ?? "").split("|").map((c) => c.trim()),
  ]);
}

test("docs/ai-read-api-v1.schema.json is generated from the current contract", () => {
  expect(readFileSync(SCHEMA_FILE, "utf8")).toBe(renderReadApiSchema());
});

test("docs/ai-read-api.md lists exactly the registered tools, in order", () => {
  expect(tableRows("Tools").map((r) => r[0])).toEqual(READ_TOOLS.map((t) => t.contract.name));
});

test("docs/ai-read-api.md lists every error code with its HTTP status", () => {
  expect(tableRows("Errors").map((r) => [r[0], Number(r[1])])).toEqual(
    Object.entries(ERROR_CODES),
  );
});
