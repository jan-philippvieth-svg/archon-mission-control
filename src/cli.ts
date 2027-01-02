// `amc <command>`: operator commands that run next to the service, in the image or from source.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import {
  authenticateBearer,
  ConnectionError,
  connectionState,
  createConnection,
  getConnection,
  listConnections,
  manageableBy,
  resolveScopes,
  revokeConnection,
} from "./ai/connections.ts";
import { serveMcpStdio } from "./ai/mcp.ts";
import { ReadService, testConnection } from "./ai/service.ts";
import { type App, createApp } from "./app.ts";
import { ConfigError, loadConfig, loadSecrets, readSecret } from "./config/load.ts";
import type { Config } from "./config/schema.ts";
import { logToStderr, registerSecret } from "./log.ts";
import {
  applyImport,
  countNew,
  formatPlan,
  ImportError,
  parseManifest,
  planImport,
} from "./queue/import-legacy.ts";
import { type Actor, audit } from "./store/audit.ts";
import { BackupError, backupTo, exportAudit, restoreFrom } from "./store/backup.ts";
import { DB_FILE, openDatabase } from "./store/db.ts";
import { formatExposeHuman, runExposeCheck } from "./validate/expose.ts";
import {
  exitCodeFor,
  formatHuman,
  runValidate,
  type ValidateOptions,
} from "./validate/validate.ts";
import {
  LOCAL_OPERATOR,
  listSessions,
  operatorActor,
  revokeSessions,
  type User,
} from "./web/auth.ts";
import { ReadModel } from "./web/data.ts";

const USAGE = `usage: amc <command> [options]

  validate [--json] [--out FILE]        read-only check of Archon, GitHub, host and configuration
  expose-check [--url URL] [--json]     preflight before AI endpoints go public over HTTPS
                                        (--url probes the public address with GET requests)
  backup (--stdout | --out FILE)        consistent copy of the Mission Control database
  restore (--stdin | --file FILE)       replace the database with a checked backup (service stopped)
  audit-export [--since ISO] [--out FILE]  audit log as JSON Lines
  import-legacy --manifest FILE [--dry-run]
                                        read the file-kept backlog the manifest lists into the
                                        queue, every item paused; --dry-run writes nothing
  activation approve --stage ID --note TEXT [--as OPERATOR]
                                        record the owner's written approval of an activation
                                        stage (docs/activation.md) in the audit; changes nothing
  sessions list                         signed-in sessions per user and the next to expire
  sessions revoke (--all | --user NAME) sign out every session, or every session of one user;
                                        run it after rotating a sign-in token
  mcp                                   read-only MCP server on stdio for one AI connection
                                        (its token in AMC_MCP_TOKEN or AMC_MCP_TOKEN_FILE)
  connection create --name N --client TYPE --transport stdio|http --scope PROJECT...
             [--expires DAYS] [--auth token|oauth] [--redirect-uri URI...] [--as OPERATOR]
                                        new AI connection; its secret is printed once on stdout
  connection list                       AI connections and their state; never a secret
  connection revoke ID [--as OPERATOR]  refuse the connection's next call
  connection test ID [--as OPERATOR]    call the read API as the connection, like the dashboard
                                        (--as names the operator in token and proxy auth mode)

Exit codes: 0 ok (validate: pass or warnings), 1 failed, 2 usage or configuration error.
`;

export interface CliIo {
  env: NodeJS.ProcessEnv;
  stdout: (text: string | Uint8Array) => Promise<unknown> | undefined;
  stderr: (text: string) => void;
  stdin: () => Promise<Uint8Array>;
  /** Test seams for validate; production uses the real network and /proc. */
  validate?: Pick<ValidateOptions, "fetchArchon" | "fetchGitHub" | "sampleHost" | "now">;
  /** Test seam for `expose-check --url`. */
  exposeFetch?: typeof fetch;
}

class UsageError extends Error {}

const LEGACY_IMPORT: Actor = { name: "amc import-legacy", kind: "operator" };
const SESSIONS_CLI: Actor = { name: "amc sessions", kind: "operator" };

/** The stages of docs/activation.md, in the order they run. */
export const ACTIVATION_STAGES = [
  "0",
  "1-import",
  "2",
  "3",
  "4",
  "1-cutover",
  "5",
  "6",
  "7",
  "archon-slice",
] as const;

function args(
  argv: string[],
  options: Record<string, { type: "string" | "boolean"; multiple?: boolean }>,
) {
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

/** The operator a connection command acts as; audit rows name them exactly as the dashboard would. */
function operatorFor(config: Config, as: string | undefined): User {
  if (config.auth.mode === "local") {
    if (as) throw new UsageError("--as applies only to token and proxy auth mode");
    return LOCAL_OPERATOR;
  }
  if (!as) throw new UsageError(`auth mode ${config.auth.mode} needs --as OPERATOR`);
  if (config.auth.mode === "proxy") return { name: as, role: "operator", realms: "all" };
  const user = config.auth.users.find((u) => u.name === as);
  if (user?.role !== "operator") throw new ConnectionError(`${as} is not a configured operator`);
  return { name: user.name, role: user.role, realms: user.realms };
}

function table(rows: string[][]): string {
  const widths = rows[0]?.map((_, i) => Math.max(...rows.map((r) => r[i]?.length ?? 0))) ?? [];
  return rows
    .map(
      (r) =>
        `${r
          .map((cell, i) => cell.padEnd(widths[i] ?? 0))
          .join("  ")
          .trimEnd()}\n`,
    )
    .join("");
}

async function connectionCommand(app: App, rest: string[], io: CliIo): Promise<number> {
  const { config, db } = app;
  const [sub, ...more] = rest;
  const now = app.clock();
  if (sub === "list") {
    args(more, {});
    const rows = listConnections(db).map((c) => [
      c.id,
      c.name,
      c.clientType,
      c.transport,
      c.auth,
      connectionState(c, config, now),
      c.expiresAt.slice(0, 10),
      c.scopes.join(","),
      c.createdBy,
    ]);
    await io.stdout(
      table([
        ["ID", "NAME", "CLIENT", "TRANSPORT", "AUTH", "STATE", "EXPIRES", "SCOPES", "CREATED BY"],
        ...rows,
      ]),
    );
    return 0;
  }
  if (sub === "create") {
    const v = args(more, {
      name: { type: "string" },
      client: { type: "string" },
      transport: { type: "string" },
      scope: { type: "string", multiple: true },
      expires: { type: "string" },
      auth: { type: "string" },
      "redirect-uri": { type: "string", multiple: true },
      as: { type: "string" },
    });
    const missing = (["name", "client", "transport", "scope"] as const).filter(
      (flag) => !(Array.isArray(v[flag]) ? v[flag].length : v[flag]),
    );
    if (missing.length)
      throw new UsageError(
        `connection create needs ${missing.map((flag) => `--${flag}`).join(", ")}`,
      );
    const user = operatorFor(config, v.as as string | undefined);
    const model = new ReadModel(app, user);
    const visible = config.projects.filter((p) => model.canSee(p.codebaseId));
    const { connection, secret } = createConnection(
      db,
      config,
      {
        name: v.name ?? "",
        clientType: v.client,
        transport: v.transport,
        auth: v.auth ?? "token",
        scopes: resolveScopes((v.scope as string[] | undefined) ?? [], visible),
        expiresInDays: v.expires ?? Math.min(30, config.ai.maxConnectionDays),
        redirectUris: v["redirect-uri"] ?? [],
      },
      {
        actor: operatorActor(user),
        visibleProjects: visible.map((p) => p.codebaseId),
      },
      now,
    );
    io.stderr(
      `created ${connection.id} (${connection.name}, ${connection.transport}, expires ${connection.expiresAt}); the secret below is shown only now\n`,
    );
    if (secret.kind === "token") {
      registerSecret(secret.token);
      await io.stdout(`${secret.token}\n`);
    } else {
      registerSecret(secret.clientSecret);
      await io.stdout(`client_id ${secret.clientId}\nclient_secret ${secret.clientSecret}\n`);
    }
    return 0;
  }
  if (sub === "revoke" || sub === "test") {
    const [id, ...options] = more;
    if (!id || id.startsWith("-")) throw new UsageError(`connection ${sub} needs a connection id`);
    const v = args(options, { as: { type: "string" } });
    const user = operatorFor(config, v.as as string | undefined);
    const conn = getConnection(db, id);
    if (!conn || !manageableBy(new ReadModel(app, user), conn))
      throw new ConnectionError(`unknown connection ${id}`);
    if (sub === "revoke") {
      revokeConnection(db, conn.id, operatorActor(user), now);
      io.stderr(`${conn.name} revoked; its next call is refused\n`);
      return 0;
    }
    const out = await testConnection(
      new ReadService(app),
      db,
      conn,
      operatorActor(user),
      "cli-test",
    );
    if (!out.ok) {
      io.stderr(`test failed: ${out.tool} answered ${out.code} — ${out.message}\n`);
      return 1;
    }
    io.stderr(
      `test passed: the read API answered; ${out.projects} project(s) visible to ${conn.name}\n`,
    );
    if (out.projects === 0)
      io.stderr(
        `warning: no project is visible to ${conn.name}; check its scopes, or whether Mission Control has read Archon yet\n`,
      );
    return 0;
  }
  throw new UsageError("connection needs create, list, revoke or test");
}

/** Records an approval only: the stage's switches stay with the reviewed configuration and the operator. */
function activationCommand(config: Config, rest: string[], io: CliIo): number {
  const [sub, ...more] = rest;
  if (sub !== "approve") throw new UsageError("activation needs approve");
  const v = args(more, {
    stage: { type: "string" },
    note: { type: "string" },
    as: { type: "string" },
  });
  const stage = ACTIVATION_STAGES.find((s) => s === v.stage);
  if (!stage)
    throw new UsageError(
      `activation approve needs --stage, one of ${ACTIVATION_STAGES.join(", ")}`,
    );
  const note = (v.note as string | undefined)?.trim() ?? "";
  if (!note || note.length > 2000)
    throw new UsageError(
      "activation approve needs --note with the owner's written approval (at most 2000 characters)",
    );
  const actor = operatorActor(operatorFor(config, v.as as string | undefined));
  const db = openDatabase(config.dataDir);
  try {
    audit(db, actor, "activation.approve", `stage-${stage}`, "ok", { note });
  } finally {
    db.close();
  }
  io.stderr(
    `approval of stage ${stage} recorded in the audit as activation.approve by ${actor.name}\n`,
  );
  return 0;
}

async function sessionsCommand(config: Config, rest: string[], io: CliIo): Promise<number> {
  const [sub, ...more] = rest;
  if (sub !== "list" && sub !== "revoke") throw new UsageError("sessions needs list or revoke");
  const v =
    sub === "list"
      ? args(more, {})
      : args(more, { all: { type: "boolean" }, user: { type: "string" } });
  const user = v.user as string | undefined;
  if (sub === "revoke" && (Boolean(v.all) === (user !== undefined) || user?.trim() === ""))
    throw new UsageError("sessions revoke needs --all or --user NAME");
  const db = openDatabase(config.dataDir);
  try {
    if (sub === "list") {
      const rows = listSessions(db, Date.now()).map((s) => [
        s.user,
        String(s.sessions),
        s.nextExpiry,
      ]);
      await io.stdout(table([["USER", "SESSIONS", "NEXT EXPIRY"], ...rows]));
      return 0;
    }
    const count = revokeSessions(db, { user });
    audit(db, SESSIONS_CLI, "sessions.revoke", user ?? null, "ok", {
      scope: user === undefined ? "all" : "user",
      count,
    });
    io.stderr(`${count} session(s) revoked; their next request goes to the sign-in page\n`);
    return 0;
  } finally {
    db.close();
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
    case "expose-check": {
      const v = args(rest, { url: { type: "string" }, json: { type: "boolean" } });
      const report = await runExposeCheck({
        config: config(),
        env: io.env,
        url: v.url as string | undefined,
        fetch: io.exposeFetch,
      });
      await io.stdout(v.json ? `${JSON.stringify(report, null, 2)}\n` : formatExposeHuman(report));
      return report.status === "fail" ? 1 : 0;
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
      io.stderr(
        keep
          ? `database restored; the previous files are kept in ${keep}\n`
          : "database restored\n",
      );
      return 0;
    }
    case "audit-export": {
      const v = args(rest, { since: { type: "string" }, out: { type: "string" } });
      const lines = exportAudit(dbPath(), v.since as string | undefined);
      if (v.out) writeFileSync(v.out as string, lines);
      else await io.stdout(lines);
      return 0;
    }
    case "import-legacy": {
      const v = args(rest, { manifest: { type: "string" }, "dry-run": { type: "boolean" } });
      if (!v.manifest) throw new UsageError("import-legacy needs --manifest FILE");
      const file = v.manifest as string;
      let text: string;
      try {
        text = readFileSync(file, "utf8");
      } catch (err) {
        throw new ImportError(`cannot read ${file}: ${(err as NodeJS.ErrnoException).code}`);
      }
      const manifest = parseManifest(text);
      const app = createApp({ config: config(), secrets: loadSecrets(io.env), reader: true });
      try {
        const ctx = { db: app.db, config: app.config, queue: app.queue, now: app.clock() };
        const plan = planImport(manifest, file, ctx);
        await io.stdout(formatPlan(plan));
        const dryRun = Boolean(v["dry-run"]);
        const n = dryRun ? countNew(plan) : applyImport(plan, ctx, LEGACY_IMPORT);
        io.stderr(
          `${dryRun ? "dry run, nothing written; would create" : "created"} ${n.items} paused item(s), ${n.decisions} operator decision(s), ${n.ci} unverified CI record(s)\n`,
        );
        return 0;
      } finally {
        app.db.close();
      }
    }
    case "activation":
      return activationCommand(config(), rest, io);
    case "sessions":
      return await sessionsCommand(config(), rest, io);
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
    case "connection": {
      const app = createApp({ config: config(), secrets: loadSecrets(io.env), reader: true });
      try {
        return await connectionCommand(app, rest, io);
      } finally {
        app.db.close();
      }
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
    if (
      err instanceof BackupError ||
      err instanceof ConnectionError ||
      err instanceof ImportError
    ) {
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
