import { describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigError, loadSecrets, parseConfig } from "../../src/config/load.ts";

describe("configuration", () => {
  test("defaults are safe: local auth on loopback, read-only GitHub actions", () => {
    const config = parseConfig({});
    expect(config.auth.mode).toBe("local");
    expect(config.server.host).toBe("127.0.0.1");
    expect(config.actions).toEqual({
      enforceDraft: false,
      rewriteClosingKeywords: false,
      createIssues: false,
    });
    expect(config.resources.slots).toEqual({ heavy: 1, medium: 2, light: 2 });
    expect(config.ci).toEqual({
      enabled: true,
      refreshMinutes: 15,
      queuedOutageMinutes: 60,
      alertPercent: [75, 90, 100],
      accounts: {},
    });
  });

  test.each(["/tmp/amc", "/var/tmp/state", "/dev/shm/x", join(tmpdir(), "amc")])(
    "refuses volatile dataDir %s",
    (dataDir) => {
      expect(() => parseConfig({ dataDir })).toThrow(ConfigError);
    },
  );

  test("local auth refuses a non-loopback bind", () => {
    expect(() => parseConfig({ server: { host: "0.0.0.0" } })).toThrow(/loopback/);
    expect(() =>
      parseConfig({ server: { host: "0.0.0.0" }, auth: { mode: "proxy" } }),
    ).not.toThrow();
  });

  test("token auth requires users", () => {
    expect(() => parseConfig({ auth: { mode: "token" } })).toThrow(/auth.users/);
  });

  test("environment overrides apply", () => {
    const config = parseConfig({}, { AMC_PORT: "5000", AMC_ARCHON_URL: "http://archon:3090" });
    expect(config.server.port).toBe(5000);
    expect(config.archon.baseUrl).toBe("http://archon:3090");
  });

  test("secrets come from env or *_FILE", () => {
    const dir = mkdtempSync(join(tmpdir(), "amc-secret-"));
    const file = join(dir, "token");
    writeFileSync(file, "synthetic-read-token\n");
    const secrets = loadSecrets({
      AMC_GITHUB_READ_TOKEN_FILE: file,
      AMC_GITHUB_WRITE_TOKEN: "synthetic-write",
    });
    expect(secrets).toEqual({
      githubReadToken: "synthetic-read-token",
      githubWriteToken: "synthetic-write",
    });
  });
});

describe("example configurations", () => {
  const dir = join(import.meta.dir, "../../config/examples");
  test.each(readdirSync(dir).filter((f) => f.endsWith(".json")))("%s is valid", (file) => {
    const raw = JSON.parse(readFileSync(join(dir, file), "utf8"));
    expect(() => parseConfig(raw)).not.toThrow();
  });
});
