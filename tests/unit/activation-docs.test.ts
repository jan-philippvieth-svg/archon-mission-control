// docs/activation.md is followed on a live server, so every stage, command, configuration key and
// test it names must exist in the code it describes.
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { ACTIVATION_STAGES, main } from "../../src/cli.ts";
import { configSchema } from "../../src/config/schema.ts";

const root = join(import.meta.dir, "../..");
const doc = readFileSync(join(root, "docs/activation.md"), "utf8");

/** Audit actions, a validate check and the systemd slice the guide names, which look like keys. */
const NOT_KEYS = [
  "archon.launch",
  "archon.answer",
  "archon.resume",
  "archon.contract",
  "archon.slice",
];

/** The schema a dotted key names, or null; `[]` steps into an array, `<name>` into a record. */
function schemaAt(path: string): z.ZodType | null {
  let schema: z.ZodType = configSchema;
  for (const step of path.split(/\.|(?=\[\])/)) {
    while (
      schema instanceof z.ZodDefault ||
      schema instanceof z.ZodPrefault ||
      schema instanceof z.ZodOptional
    )
      schema = schema.unwrap() as z.ZodType;
    const next: z.ZodType | undefined =
      step === "[]"
        ? schema instanceof z.ZodArray
          ? (schema.element as z.ZodType)
          : undefined
        : step.startsWith("<")
          ? schema instanceof z.ZodRecord
            ? (schema.valueType as z.ZodType)
            : undefined
          : schema instanceof z.ZodObject
            ? (schema.shape as Record<string, z.ZodType>)[step]
            : undefined;
    if (!next) return null;
    schema = next;
  }
  return schema;
}

describe("docs/activation.md", () => {
  test("has one section per activation stage, in the order amc activation approve lists them", () => {
    const stages = [...doc.matchAll(/^## Stage ([\w-]+):/gm)].map((m) => m[1]);
    expect(stages).toEqual([...ACTIVATION_STAGES]);
    expect(doc.replace(/\s+/g, " ")).toContain(
      `(${ACTIVATION_STAGES.map((stage) => `\`${stage}\``).join(", ")})`,
    );
  });

  test("names only amc commands the CLI offers", async () => {
    let usage = "";
    await main(["help"], {
      env: {},
      stdout: async (text) => {
        usage += String(text);
      },
      stderr: () => undefined,
      stdin: async () => new Uint8Array(),
    });
    const commands = new Set([...doc.matchAll(/\bamc ([a-z][\w-]*)/g)].map((m) => m[1]));
    expect(commands.size).toBeGreaterThan(5);
    for (const command of commands) expect(usage).toContain(`\n  ${command} `);
  });

  test("names only configuration keys the schema has", () => {
    const keys = new Set(
      [
        ...doc.matchAll(
          /`((?:access|actions|archon|autonomy|ci|github|health|orchestrator|quota|resources)\.[\w.<>]+|projects\[\]\.[\w.<>]+)(?=[`:\s])/g,
        ),
      ].map((m) => m[1] as string),
    );
    for (const name of NOT_KEYS) keys.delete(name);
    expect(keys.size).toBeGreaterThan(20);
    for (const key of keys)
      expect({ key, found: schemaAt(key) !== null }).toEqual({ key, found: true });
  });

  test("cites only tests that exist", () => {
    const files = new Set(
      [...doc.matchAll(/`(tests\/[\w./-]+\.(?:ts|sh))`/g)].map((m) => m[1] as string),
    );
    expect(files.size).toBeGreaterThan(10);
    for (const file of files)
      expect({ file, exists: existsSync(join(root, file)) }).toEqual({ file, exists: true });
  });
});
