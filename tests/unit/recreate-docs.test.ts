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

/** Every documented command matching `pattern`, as `file: command`. */
function commands(pattern: RegExp): string[] {
  return DOCS.flatMap((file) =>
    [...readFileSync(join(ROOT, file), "utf8").matchAll(pattern)].map(
      ([command]) => `${file}: ${command}`,
    ),
  );
}

test("every documented recreate of Mission Control names its compose files, so no overlay drops", () => {
  const bare = commands(/docker compose [^`\n]*--force-recreate[^`\n]*/g).filter(
    (line) =>
      !line.includes("<archon-service>") && !line.includes(": docker compose -f compose.yaml "),
  );
  expect(bare).toEqual([]);
});

// Compose loads compose.override.yaml by itself only when no -f is given.
test("every documented up that names compose files names the override too, last", () => {
  const ups = commands(/docker compose -f compose\.yaml [^`\n]* up\b[^`\n]*/g);
  expect(ups.length).toBeGreaterThan(5);
  expect(ups.filter((line) => !/\[-f compose\.override\.yaml\] up\b/.test(line))).toEqual([]);
});
