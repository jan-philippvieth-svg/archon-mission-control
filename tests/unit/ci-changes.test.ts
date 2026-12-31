import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, relative } from "node:path";

const root = join(import.meta.dir, "../..");

function heavyJobsRun(files: readonly string[]): boolean {
  const out = Bun.spawnSync(["bash", join(root, "scripts/ci-changes.sh")], {
    stdin: Buffer.from(files.map((f) => `${f}\n`).join("")),
  });
  expect(out.exitCode).toBe(0);
  return out.stdout.toString().trim() === "true";
}

describe("CI docs-only classifier", () => {
  test("documentation alone skips the heavy jobs", () => {
    expect(heavyJobsRun(["docs/user-manual.md", "README.md"])).toBe(false);
  });

  test("code, workflows, manifests, tested docs and screenshots run them", () => {
    for (const f of [
      "src/main.ts",
      ".github/workflows/ci.yml",
      "package.json",
      "docs/compatibility.md",
      "docs/screenshots/ci-mobile-390x844.png",
    ])
      expect(heavyJobsRun(["docs/user-manual.md", f])).toBe(true);
  });

  test("an empty diff runs them", () => {
    expect(heavyJobsRun([])).toBe(true);
  });

  test("every docs file a test reads counts as code", () => {
    const self = relative(root, import.meta.path);
    const read = new Set<string>();
    for (const file of new Bun.Glob("tests/**/*.ts").scanSync(root)) {
      if (file === self) continue;
      for (const m of readFileSync(join(root, file), "utf8").matchAll(
        /(?<=["'`/])docs\/[\w./-]+\.\w+/g,
      ))
        read.add(m[0]);
    }
    expect([...read]).toContain("docs/compatibility.md");
    for (const doc of read) expect({ doc, code: heavyJobsRun([doc]) }).toEqual({ doc, code: true });
  });
});
