// Writes docs/ai-read-api-v1.schema.json from the read API contract; a unit test fails when the
// committed file is stale. Run: bun scripts/read-api-schema.ts
import { writeFileSync } from "node:fs";
import { z } from "zod";
import { errorEnvelopeSchema, READ_API_VERSION } from "../src/ai/contract.ts";
import { toolDescriptor } from "../src/ai/mcp.ts";
import { READ_TOOLS } from "../src/ai/tools.ts";

export const SCHEMA_FILE = new URL("../docs/ai-read-api-v1.schema.json", import.meta.url);

export function buildReadApiSchema() {
  return {
    title: "Archon Mission Control read API",
    apiVersion: READ_API_VERSION,
    tools: Object.fromEntries(
      READ_TOOLS.map((t) => {
        const d = toolDescriptor(t);
        return [
          d.name,
          {
            title: d.title,
            description: d.description,
            annotations: d.annotations,
            input: d.inputSchema,
            output: d.outputSchema,
          },
        ];
      }),
    ),
    error: z.toJSONSchema(errorEnvelopeSchema),
  };
}

export function renderReadApiSchema(): string {
  return `${JSON.stringify(buildReadApiSchema(), null, 2)}\n`;
}

if (import.meta.main) writeFileSync(SCHEMA_FILE, renderReadApiSchema());
