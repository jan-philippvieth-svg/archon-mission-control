import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { REQUIRED_OPERATIONS } from "../../src/archon/compat.ts";

test("docs/compatibility.md lists exactly the operations the probe checks", () => {
  const doc = readFileSync(join(import.meta.dir, "../../docs/compatibility.md"), "utf8");
  const documented = [
    ...doc.matchAll(/^\| `(GET|POST|PUT|PATCH|DELETE) ([^`]+)` +\| (\w+) +\| (.+?) +\|$/gm),
  ].map((m) => `${m[1]} ${m[2]} | ${m[3]} | ${m[4]?.replaceAll("`", "")}`);
  const declared = REQUIRED_OPERATIONS.map(
    (o) => `${o.method} ${o.path} | ${o.kind} | ${o.purpose}`,
  );
  expect(documented).toEqual(declared);
});
