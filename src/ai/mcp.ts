// MCP face of the read service. The low-level Server is used on purpose: every tools/call,
// including invalid input and unknown names, reaches ReadService and so its audit and rate limit.
import { Server, type Tool } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { z } from "zod";
import pkg from "../../package.json" with { type: "json" };
import { NOTICE, successEnvelopeSchema } from "./contract.ts";
import type { ReadService, Via } from "./service.ts";
import type { ReadTool } from "./tools.ts";

const objectJsonSchema = z
  .record(z.string(), z.json())
  .and(z.object({ type: z.literal("object") }));

function objectSchema(schema: z.ZodType, io: "input" | "output"): Tool["inputSchema"] {
  return objectJsonSchema.parse(z.toJSONSchema(schema, { io }));
}

export function toolDescriptor(t: ReadTool): Tool {
  const { contract } = t;
  return {
    name: contract.name,
    title: contract.title,
    description: contract.description,
    inputSchema: objectSchema(contract.input, "input"),
    outputSchema: objectSchema(successEnvelopeSchema(contract.data, contract.paged), "output"),
    annotations: { title: contract.title, ...t.annotations },
  };
}

/** One server instance per HTTP request or stdio connection, bound to one connection id. */
export function mcpServer(service: ReadService, connectionId: string, via: Via): Server {
  const server = new Server(
    { name: "archon-mission-control", version: pkg.version },
    { capabilities: { tools: {} }, instructions: NOTICE },
  );
  server.setRequestHandler("tools/list", async () => ({
    tools: service.tools.map(toolDescriptor),
  }));
  server.setRequestHandler("tools/call", async (req) => {
    const out = await service.call(connectionId, req.params.name, req.params.arguments, via);
    return {
      content: [{ type: "text", text: `${NOTICE}\n\n${JSON.stringify(out.envelope)}` }],
      structuredContent: out.envelope,
      ...(out.ok ? {} : { isError: true }),
    };
  });
  return server;
}

/** Serves one connection over this process's stdin and stdout until the client closes stdin. */
export async function serveMcpStdio(service: ReadService, connectionId: string): Promise<void> {
  const closed = new Promise<void>((resolve) => {
    process.stdin.once("end", resolve);
    process.stdin.once("close", resolve);
  });
  const handle = serveStdio(() => mcpServer(service, connectionId, "mcp-stdio"));
  await closed;
  await handle.close();
}
