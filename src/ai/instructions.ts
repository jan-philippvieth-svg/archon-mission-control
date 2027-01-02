// How each client connects, shown on the connection page. Secrets appear only as placeholders:
// the dashboard shows a connection's credential once, when it is created.
import type { Config } from "../config/schema.ts";
import { type Connection, clientIdOf } from "./connections.ts";
import { issuer, resourceUrl } from "./oauth.ts";

export interface Instruction {
  title: string;
  steps: string[];
  snippet?: string;
}

const TOKEN = "<connection token>";
const SECRET = "<client secret>";
const INSTALL_DIR = "/path/to/archon-mission-control";

const stdioArgs = [
  "compose",
  "--project-directory",
  INSTALL_DIR,
  "exec",
  "-T",
  "-e",
  "AMC_MCP_TOKEN",
  "mission-control",
  "amc",
  "mcp",
];

function localUrl(config: Config): string {
  return `http://127.0.0.1:${config.server.port}/mcp`;
}

function stdio(conn: Connection): Instruction[] {
  const desktop: Instruction = {
    title: "Claude Desktop (claude_desktop_config.json)",
    steps: [
      "Open Settings → Developer → Edit Config, add the entry below and restart Claude Desktop.",
      `Replace ${INSTALL_DIR} with the directory that holds compose.yaml and ${TOKEN} with the token shown when the connection was created.`,
    ],
    snippet: JSON.stringify(
      {
        mcpServers: {
          "archon-mission-control": {
            command: "docker",
            args: stdioArgs,
            env: { AMC_MCP_TOKEN: TOKEN },
          },
        },
      },
      null,
      2,
    ),
  };
  const code: Instruction = {
    title: "Claude Code (stdio)",
    steps: ["Run in a terminal; the token is passed in the environment, never as an argument."],
    snippet: `claude mcp add --env AMC_MCP_TOKEN=${TOKEN} archon-mission-control -- docker ${stdioArgs.join(" ")}`,
  };
  const generic: Instruction = {
    title: "Any MCP client (stdio)",
    steps: [
      "Configure a stdio server with this command and AMC_MCP_TOKEN in its environment.",
      "From a source checkout instead of Docker: bun src/cli.ts mcp, with AMC_CONFIG pointing at the configuration.",
    ],
    snippet: `docker ${stdioArgs.join(" ")}`,
  };
  if (conn.clientType === "claude-desktop") return [desktop];
  if (conn.clientType === "claude-code") return [code];
  return [generic];
}

function http(conn: Connection, config: Config): Instruction[] {
  const base = issuer(config);
  const url = base ? resourceUrl(base) : localUrl(config);
  const remote = base !== null && config.ai.http.exposure === "external";
  const header = `Authorization: Bearer ${TOKEN}`;
  const exposure = (who: string) =>
    remote
      ? []
      : [
          `${who}, so this needs ai.http.publicUrl and ai.http.exposure "external" behind a TLS reverse proxy; see docs/ai-security.md.`,
        ];
  if (conn.auth === "oauth") {
    const client = [
      `Client ID: ${clientIdOf(conn.id)}`,
      `Client secret: ${SECRET} (shown once, when the connection was created)`,
      `Redirect URI registered here: ${conn.redirectUris.join(", ")}`,
    ];
    if (conn.clientType === "chatgpt")
      return [
        {
          title: "ChatGPT (developer mode, custom MCP connector)",
          steps: [
            "In ChatGPT on the web: Settings → Apps & Connectors → Advanced → enable developer mode, then create a connector.",
            `MCP server URL: ${url}; authentication: OAuth; enter the client ID and secret below in the advanced OAuth settings.`,
            ...client,
            "Approve the request on the consent page Mission Control shows; you must be signed in as an operator who sees every scoped project.",
            ...exposure("ChatGPT connects from OpenAI's cloud"),
          ],
        },
      ];
    return [
      {
        title:
          conn.clientType === "claude-remote"
            ? "Claude custom connector (OAuth)"
            : "MCP client with OAuth",
        steps: [
          `Server URL: ${url}`,
          "Choose your own OAuth client in the connector's advanced settings and enter:",
          ...client,
          ...exposure(
            conn.clientType === "claude-remote"
              ? "Claude connects from Anthropic's cloud"
              : "OAuth sign-in is served only on the public URL",
          ),
        ],
      },
    ];
  }
  if (conn.clientType === "claude-remote")
    return [
      {
        title: "Claude custom connector (API key)",
        steps: [
          "Customize → Connectors → Add custom connector.",
          `Remote MCP server URL: ${url}`,
          `Sign-in: API key, sent as "Authorization: Bearer"; paste ${TOKEN}.`,
          ...exposure("Claude connects from Anthropic's cloud"),
        ],
      },
    ];
  if (conn.clientType === "claude-code")
    return [
      {
        title: "Claude Code (Streamable HTTP)",
        steps: ["Run in a terminal:"],
        snippet: `claude mcp add --transport http archon-mission-control ${url} --header "${header}"`,
      },
    ];
  return [
    {
      title: "Any MCP client (Streamable HTTP)",
      steps: [
        `Server URL: ${url}`,
        `Header: ${header}`,
        `Read API: ${url.replace(/\/mcp$/, "/api/read/v1")} with the same header.`,
      ],
    },
  ];
}

export function connectionInstructions(conn: Connection, config: Config): Instruction[] {
  return conn.transport === "stdio" ? stdio(conn) : http(conn, config);
}
