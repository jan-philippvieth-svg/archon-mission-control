import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "../..");
const DOCS = [
  "README.md",
  ...readdirSync(join(ROOT, "docs"))
    .filter((f) => f.endsWith(".md"))
    .map((f) => `docs/${f}`),
];

test("every documented recreate of Mission Control names its compose files, so no overlay drops", () => {
  const bare: string[] = [];
  for (const file of DOCS)
    for (const [command] of readFileSync(join(ROOT, file), "utf8").matchAll(
      /docker compose [^`\n]*--force-recreate[^`\n]*/g,
    ))
      if (
        !command.includes("<archon-service>") &&
        !command.startsWith("docker compose -f compose.yaml ")
      )
        bare.push(`${file}: ${command}`);
  expect(bare).toEqual([]);
});
