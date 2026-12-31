import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { scanRepository, scanText, sha256 } from "../../scripts/check-private-markers.ts";

const root = join(import.meta.dir, "../..");
const testDenylist = new Set([sha256("zebracorp"), sha256("acmewidgets")]);

describe("private-marker check", () => {
  test("the repository contains no private markers", () => {
    expect(scanRepository(root)).toEqual([]);
  });

  test("detects synthetic positives", () => {
    // Assembled at runtime so this file itself stays clean for the repository scan.
    const text = [
      `contact alice${"@"}corp.invalidx for details`,
      `cd /.archon/${"workspaces"}/someone/project`,
      `ssh deploy at ${"10.1"}.2.3`,
      `see https:/${"/"}intranet.corp.lan/wiki`,
      "the ZebraCorp project",
      "built for Acme Widgets",
      `open /${"home"}/alice/notes`,
    ].join("\n");
    const rules = scanText("sample.md", text, testDenylist).map((f) => `${f.line}:${f.rule}`);
    expect(rules).toContain("1:email");
    expect(rules).toContain("2:archon-workspace-path");
    expect(rules).toContain("3:ipv4");
    expect(rules).toContain("4:url-host");
    expect(rules).toContain("5:private-name");
    expect(rules).toContain("6:private-name");
    expect(rules).toContain("7:home-path");
  });

  test("allows documentation hosts, addresses and noreply e-mail", () => {
    const text = [
      "http://localhost:4310 and http://127.0.0.1:3090",
      "https://archon.example.com and 192.0.2.10",
      "dev@users.noreply.github.com and ops@example.org",
      "http://mock-archon:3090/api/health",
    ].join("\n");
    expect(scanText("ok.md", text, testDenylist)).toEqual([]);
  });

  test("findings never echo the matched private name", () => {
    const [finding] = scanText("x.md", "zebracorp", testDenylist);
    expect(finding?.excerpt).not.toContain("zebracorp");
  });
});
