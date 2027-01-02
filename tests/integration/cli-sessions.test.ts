import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../../src/cli.ts";
import { parseConfig } from "../../src/config/load.ts";
import { recentAudit } from "../../src/store/audit.ts";
import { openDatabase } from "../../src/store/db.ts";
import { login, sessionUser, sha256Hex } from "../../src/web/auth.ts";

const ROOT = join(import.meta.dir, "../..");
const DIR = join(ROOT, `.amc-tmp/cli-sessions-${crypto.randomUUID()}`);

afterAll(() => rmSync(DIR, { recursive: true, force: true }));

const user = (name: string, role: string) => ({
  name,
  role,
  realms: ["private"],
  tokenSha256: sha256Hex(`synthetic-${name}`),
});

function instance() {
  const dir = join(DIR, crypto.randomUUID());
  mkdirSync(dir, { recursive: true });
  const raw = {
    dataDir: join(dir, "data"),
    auth: { mode: "token", users: [user("ops", "operator"), user("watcher", "viewer")] },
  };
  const file = join(dir, "config.json");
  writeFileSync(file, JSON.stringify(raw));
  const config = parseConfig(raw);
  const signIn = (name: string) => {
    const db = openDatabase(config.dataDir);
    try {
      const session = login(db, config, `synthetic-${name}`, Date.now());
      if (!session) throw new Error(`synthetic sign-in of ${name} refused`);
      return session.token;
    } finally {
      db.close();
    }
  };
  const signedIn = (token: string) => {
    const db = openDatabase(config.dataDir);
    try {
      return sessionUser(db, config, token, Date.now())?.user.name ?? null;
    } finally {
      db.close();
    }
  };
  const audits = () => {
    const db = openDatabase(config.dataDir);
    try {
      return recentAudit(db, 50, { prefix: "sessions.revoke" });
    } finally {
      db.close();
    }
  };
  const amc = async (...argv: string[]) => {
    let stdout = "";
    let stderr = "";
    const code = await main(argv, {
      env: { AMC_CONFIG: file },
      stdout: async (text) => {
        stdout += String(text);
      },
      stderr: (text) => {
        stderr += text;
      },
      stdin: async () => new Uint8Array(),
    });
    return { code, stdout, stderr };
  };
  return { amc, signIn, signedIn, audits };
}

describe("amc sessions", () => {
  test("revoking one user's sessions signs out only that user, and --all signs out the rest", async () => {
    const { amc, signIn, signedIn, audits } = instance();
    const ops = [signIn("ops"), signIn("ops")];
    const watcher = signIn("watcher");

    const list = await amc("sessions", "list");
    expect(list.code).toBe(0);
    expect(list.stdout).toMatch(/^ops\s+2\s+\d{4}-/m);
    expect(list.stdout).toMatch(/^watcher\s+1\s+\d{4}-/m);

    const one = await amc("sessions", "revoke", "--user", "ops");
    expect(one.code).toBe(0);
    expect(one.stderr).toContain("2 session(s) revoked");
    expect(ops.map(signedIn)).toEqual([null, null]);
    expect(signedIn(watcher)).toBe("watcher");

    const all = await amc("sessions", "revoke", "--all");
    expect(all.code).toBe(0);
    expect(all.stderr).toContain("1 session(s) revoked");
    expect(signedIn(watcher)).toBeNull();
    expect((await amc("sessions", "list")).stdout).not.toMatch(/^(ops|watcher)\s/m);

    const rows = audits();
    expect(rows.map((a) => [a.actor, a.target, JSON.parse(a.detail)])).toEqual(
      expect.arrayContaining([
        ["amc sessions", "ops", { scope: "user", count: 2 }],
        ["amc sessions", null, { scope: "all", count: 1 }],
      ]),
    );
  });

  test("revoke needs exactly one of --all and --user", async () => {
    const { amc, signIn, signedIn } = instance();
    const token = signIn("ops");
    expect((await amc("sessions", "revoke")).code).toBe(2);
    expect((await amc("sessions", "revoke", "--all", "--user", "ops")).code).toBe(2);
    expect((await amc("sessions", "revoke", "--user", "")).code).toBe(2);
    expect((await amc("sessions", "revoke", "--user", " ")).code).toBe(2);
    expect(signedIn(token)).toBe("ops");
  });
});
