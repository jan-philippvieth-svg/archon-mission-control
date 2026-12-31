// `amc <command>`: operator commands that run next to the service, in the image or from source.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { authenticateBearer } from "./ai/connections.ts";
import { serveMcpStdio } from "./ai/mcp.ts";
import { ReadService } from "./ai/service.ts";
import { createApp } from "./app.ts";
import { ConfigError, loadConfig, loadSecrets, readSecret } from "./config/load.ts";
import type { Config } from "./config/schema.ts";
import { logToStderr, registerSecret } from "./log.ts";
import { BackupError, backupTo, exportAudit, restoreFrom } from "./store/backup.ts";
import { DB_FILE } from "./store/db.ts";
import {
  exitCodeFor,
  formatHuman,
  runValidate,
  type ValidateOptions,
} from "./validate/validate.ts";

const USAGE = `usage: amc <command> [options]

  validate [--json] [--out FILE]        read-only check of Archon, GitHub, host and configuration
  backup (--stdout | --out FILE)        consistent copy of the Mission Control database
  restore (--stdin | --file FILE)       replace the database with a checked backup (service stopped)
  audit-export [--since ISO] [--out FILE]  audit log as JSON Lines
  mcp                                   read-only MCP server on stdio for one AI connection
                                        (its token in AMC_MCP_TOKEN or AMC_MCP_TOKEN_FILE)

Exit codes: 0 ok (validate: pass or warnings), 1 failed, 2 usage or configuration error.
`;

export interface CliIo {
  env: NodeJS.ProcessEnv;
  stdout: (text: string | Uint8Array) => Promise<unknown> | undefined;
  stderr: (text: string) => void;
  stdin: () => Promise<Uint8Array>;
  /** Test seams for validate; production uses the real network and /proc. */
  validate?: Pick<ValidateOptions, "fetchArchon" | "fetchGitHub" | "sampleHost" | "now">;
}

class UsageError extends Error {}

function args(argv: string[], options: Record<string, { type: "string" | "boolean" }>) {
  try {
    return parseArgs({ args: argv, options, strict: true, allowPositionals: false }).values;
  } catch (err) {
    throw new UsageError((err as Error).message);
  }
}

function scratch<T>(use: (file: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "amc-"));
  try {
    return use(join(dir, DB_FILE));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function run(command: string | undefined, rest: string[], io: CliIo): Promise<number> {
  const config = (): Config => loadConfig(io.env);
  const dbPath = () => join(config().dataDir, DB_FILE);
  switch (command) {
    case "validate": {
      const v = args(rest, { json: { type: "boolean" }, out: { type: "string" } });
      const report = await runValidate({
        config: config(),
        secrets: loadSecrets(io.env),
        ...io.validate,
      });
      const json = `${JSON.stringify(report, null, 2)}\n`;
      if (v.out) writeFileSync(v.out as string, json);
      await io.stdout(v.json ? json : formatHuman(report));
      return exitCodeFor(report);
    }
    case "backup": {
      const v = args(rest, { stdout: { type: "boolean" }, out: { type: "string" } });
      if (Boolean(v.stdout) === Boolean(v.out))
        throw new UsageError("backup needs --stdout or --out FILE");
      if (v.out) {
        backupTo(dbPath(), v.out as string);
        io.stderr(`backup written to ${v.out}\n`);
      } else {
        const bytes = scratch((file) => {
          backupTo(dbPath(), file);
          return readFileSync(file);
        });
        await io.stdout(new Uint8Array(bytes));
      }
      return 0;
    }
    case "restore": {
      const v = args(rest, { stdin: { type: "boolean" }, file: { type: "string" } });
      if (Boolean(v.stdin) === Boolean(v.file))
        throw new UsageError("restore needs --stdin or --file FILE");
      const dataDir = config().dataDir;
      const input = v.stdin ? await io.stdin() : null;
      const keep = scratch((file) => {
        if (input) writeFileSync(file, input);
        return restoreFrom(dataDir, input ? file : (v.file as string), new Date());
      });
      io.stderr(`database restored; the previous files are kept in ${keep}\n`);
      return 0;
    }
    case "audit-export": {
      const v = args(rest, { since: { type: "string" }, out: { type: "string" } });
      const lines = exportAudit(dbPath(), v.since as string | undefined);
      if (v.out) writeFileSync(v.out as string, lines);
      else await io.stdout(lines);
      return 0;
    }
    case "mcp": {
      args(rest, {});
      // stdout carries the protocol from here on; everything else goes to stderr.
      logToStderr();
      const token = readSecret(io.env, "AMC_MCP_TOKEN");
      if (!token) throw new UsageError("mcp needs the connection token in AMC_MCP_TOKEN");
      registerSecret(token);
      const app = createApp({ config: config(), secrets: loadSecrets(io.env), reader: true });
      const auth = authenticateBearer(app.db, app.config, token, "stdio", app.clock());
      if (!auth.ok) {
        io.stderr(
          `the token is unknown, revoked or expired, or not a stdio connection (${auth.reason})\n`,
        );
        app.db.close();
        return 2;
      }
      await serveMcpStdio(new ReadService(app), auth.connection.id);
      app.db.close();
      return 0;
    }
    case undefined:
    case "help":
    case "--help":
      await io.stdout(USAGE);
      return command ? 0 : 2;
    default:
      throw new UsageError(`unknown command ${command}`);
  }
}

export async function main(argv: string[], io: CliIo): Promise<number> {
  const [command, ...rest] = argv;
  try {
    return await run(command, rest, io);
  } catch (err) {
    if (err instanceof UsageError) {
      io.stderr(`${err.message}\n\n${USAGE}`);
      return 2;
    }
    if (err instanceof ConfigError) {
      io.stderr(`${err.message}\n`);
      return 2;
    }
    if (err instanceof BackupError) {
      io.stderr(`${err.message}\n`);
      return 1;
    }
    throw err;
  }
}

if (import.meta.main) {
  const code = await main(process.argv.slice(2), {
    env: process.env,
    stdout: (text) => Bun.write(Bun.stdout, text),
    stderr: (text) => process.stderr.write(text),
    stdin: async () => new Uint8Array(await Bun.stdin.arrayBuffer()),
  });
  process.exit(code);
}
