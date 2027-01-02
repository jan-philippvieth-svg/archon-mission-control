import { describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigError, loadSecrets, parseConfig } from "../../src/config/load.ts";
import { configIssues } from "../../src/config/semantics.ts";

describe("configuration", () => {
  test("defaults are safe: read-only, local auth on loopback, read-only GitHub actions", () => {
    const config = parseConfig({});
    expect(config.access.readOnly).toBe(true);
    expect(config.autonomy).toEqual({
      allowedModes: ["timeboxed", "hours", "continuous"],
      maxTimeboxHours: 24,
    });
    expect(config.auth.mode).toBe("local");
    expect(config.server.host).toBe("127.0.0.1");
    expect(config.actions).toEqual({
      enforceDraft: false,
      rewriteClosingKeywords: false,
      createIssues: false,
      statusReports: false,
      draftGuard: { intervalSeconds: 60, staleAfterMinutes: 10 },
    });
    expect(config.resources.slots).toEqual({ heavy: 1, medium: 2, light: 2 });
    expect(config.ci).toEqual({
      enabled: true,
      refreshMinutes: 15,
      queuedOutageMinutes: 60,
      alertPercent: [75, 90, 100],
      accounts: {},
    });
    expect(config.ai).toEqual({
      http: { exposure: "loopback", internalHosts: [], allowedOrigins: [] },
      maxConnectionDays: 90,
      rateLimitPerMinute: 60,
    });
  });

  test("external AI exposure needs an https publicUrl and a sign-in, and is warned about", () => {
    const token = {
      mode: "token",
      users: [{ name: "ops", role: "operator", tokenSha256: "a".repeat(64), realms: ["private"] }],
    };
    expect(() => parseConfig({ ai: { http: { exposure: "external" } }, auth: token })).toThrow(
      /needs an https ai.http.publicUrl/,
    );
    expect(() =>
      parseConfig({
        ai: { http: { exposure: "external", publicUrl: "https://mission-control.example.com" } },
      }),
    ).toThrow(/needs auth.mode "token" or "proxy"/);
    expect(() =>
      parseConfig({ ai: { http: { publicUrl: "http://mission-control.example.com" } } }),
    ).toThrow(/uses http on a non-loopback host/);
    const external = parseConfig({
      ai: { http: { exposure: "external", publicUrl: "https://mission-control.example.com" } },
      auth: token,
    });
    expect(configIssues(external).warnings.join("\n")).toContain('ai.http.exposure: "external"');
    expect(
      parseConfig({ ai: { http: { publicUrl: "http://127.0.0.1:4310" } } }).ai.http.publicUrl,
    ).toBe("http://127.0.0.1:4310");
  });

  test("internal AI exposure needs exact Host header values, and is warned about", () => {
    expect(() => parseConfig({ ai: { http: { exposure: "internal" } } })).toThrow(
      /needs at least one ai.http.internalHosts entry/,
    );
    for (const entry of ["*", "Mission-Control:4310", "http://mission-control", "a/b", "x:80"])
      expect(
        () => parseConfig({ ai: { http: { exposure: "internal", internalHosts: [entry] } } }),
        entry,
      ).toThrow(/Host header values/);
    const internal = parseConfig({
      ai: {
        http: { exposure: "internal", internalHosts: ["mission-control:4310", "192.0.2.5:4310"] },
      },
    });
    expect(internal.ai.http.internalHosts).toEqual(["mission-control:4310", "192.0.2.5:4310"]);
    expect(configIssues(internal).warnings.join("\n")).toContain(
      'ai.http.exposure: "internal" — /mcp and /api/read/v1 answer bearer tokens for mission-control:4310, 192.0.2.5:4310',
    );
    const ignored = parseConfig({ ai: { http: { internalHosts: ["mission-control:4310"] } } });
    expect(configIssues(ignored).warnings.join("\n")).toContain(
      'ai.http.internalHosts: ignored while ai.http.exposure is "loopback"',
    );
  });

  test.each(["/tmp/amc", "/var/tmp/state", "/dev/shm/x", join(tmpdir(), "amc")])(
    "refuses volatile dataDir %s",
    (dataDir) => {
      expect(() => parseConfig({ dataDir })).toThrow(ConfigError);
    },
  );

  test("trusted proxies are explicit IPv4 addresses or CIDRs, never every peer", () => {
    expect(parseConfig({}).server.trustedProxies).toEqual([]);
    const ok = parseConfig({ server: { trustedProxies: ["127.0.0.1/32", "192.0.2.10"] } });
    expect(ok.server.trustedProxies).toEqual(["127.0.0.1/32", "192.0.2.10"]);
    for (const entry of ["0.0.0.0/0", "300.1.1.1/32", "example", "192.0.2.0/33"])
      expect(() => parseConfig({ server: { trustedProxies: [entry] } }), entry).toThrow(
        ConfigError,
      );
  });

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

  test("an empty environment override leaves the configured value", () => {
    const config = parseConfig(
      { archon: { baseUrl: "http://archon-configured:3090" } },
      { AMC_ARCHON_URL: "" },
    );
    expect(config.archon.baseUrl).toBe("http://archon-configured:3090");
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

describe("semantic validation", () => {
  const project = (codebaseId: string, realm = "private") => ({
    codebaseId,
    name: codebaseId,
    workflow: "demo-implement",
    realm,
  });
  const user = (role: string, realms: string[], tokenSha256 = "a".repeat(64)) => ({
    name: `${role}-user`,
    role,
    realms,
    tokenSha256,
  });

  test.each([
    ["projects.1.codebaseId", { projects: [project("cb-a"), project("cb-a")] }],
    ["orchestrator.timezone", { orchestrator: { timezone: "Mars/Olympus" } }],
    [
      "orchestrator.operatingHours.0",
      { orchestrator: { operatingHours: [{ days: [1], start: "09:00", end: "09:00" }] } },
    ],
    ["archon.authHeader", { archon: { auth: "header" } }],
    ["projects.0.workflow", { projects: [{ ...project("cb-a"), workflow: "archon-merge-queue" }] }],
  ])("refuses a configuration with an error at %s", (path, raw) => {
    expect(() => parseConfig(raw)).toThrow(ConfigError);
    expect(() => parseConfig(raw)).toThrow(path);
  });

  test("warns about realms, placeholder tokens and missing credentials", () => {
    const config = parseConfig({
      access: { readOnly: false },
      auth: {
        mode: "token",
        users: [user("operator", ["private", "unused"], "0".repeat(64))],
      },
      archon: { auth: "cookie" },
      actions: { createIssues: true },
      projects: [project("cb-a", "private"), project("cb-b", "business")],
    });
    const { errors, warnings } = configIssues(config, {});
    expect(errors).toEqual([]);
    expect(warnings).toEqual([
      'auth.users.0.realms: no project uses realm "unused"',
      'projects: no operator in auth.users covers realm "business"',
      'auth.users.0.tokenSha256: still the all-zero placeholder, so "operator-user" cannot sign in',
      "quota: autonomous launches hold until included usage is configured: quota.windows is empty, so no AI subscription window is measured",
      'archon.auth: "cookie" is configured but AMC_ARCHON_AUTH_VALUE is not set',
      "actions: GitHub write actions are enabled but AMC_GITHUB_WRITE_TOKEN is not set",
    ]);
  });

  test("a worktree mount at another path than Archon's is a warning", () => {
    const issues = (worktreesMount: string) =>
      configIssues(
        parseConfig({ archon: { worktreesMount, worktreesPrefix: "/srv/archon/workspaces" } }),
      ).warnings;
    expect(issues("/srv/archon/workspaces/")).toEqual([]);
    expect(issues("/archon-worktrees")).toEqual([
      expect.stringMatching(/^archon\.worktreesMount: "\/archon-worktrees" must equal/),
    ]);
  });

  test("included usage that is not fully configured is a warning only where autonomy can launch", () => {
    const window = {
      id: "five-hour",
      label: "5-hour window",
      provider: "claude",
      durationHours: 5,
    };
    const issues = (raw: Record<string, unknown>) =>
      configIssues(
        parseConfig({
          access: { readOnly: false },
          projects: [{ ...project("cb-a"), repo: "demo-org/demo-api" }],
          ...raw,
        }),
      ).warnings;
    expect(issues({ quota: { windows: [window] } })).toEqual([
      "quota: autonomous launches hold until included usage is configured: quota.githubActions.enforce is off, so GitHub Actions minutes are not checked",
    ]);
    expect(issues({ quota: { windows: [window], githubActions: { enforce: true } } })).toEqual([
      "quota: autonomous launches hold until included usage is configured: ci.accounts.demo-org.includedMinutes is not set",
    ]);
    expect(issues({ quota: { holdUntilConfigured: false } })).toEqual([
      expect.stringMatching(/^quota: nothing holds autonomous work back at the included limit: /),
    ]);
    const configured = {
      quota: { windows: [window], githubActions: { enforce: true } },
      ci: { accounts: { "demo-org": { includedMinutes: 3000 } } },
    };
    expect(issues(configured)).toEqual([]);
    expect(issues({ access: { readOnly: true } })).toEqual([]);
    expect(issues({ autonomy: { allowedModes: [] } })).toEqual([]);
  });

  test("the defaults raise no issue", () => {
    expect(configIssues(parseConfig({}), {})).toEqual({ errors: [], warnings: [] });
  });
});

describe("example configurations", () => {
  const dir = join(import.meta.dir, "../../config/examples");
  const configs = readdirSync(dir).filter(
    (f) => f.endsWith(".json") && f !== "import-manifest.json",
  );
  test.each(configs)("%s is valid", (file) => {
    const raw = JSON.parse(readFileSync(join(dir, file), "utf8"));
    expect(() => parseConfig(raw)).not.toThrow();
  });
});
