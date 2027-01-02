import { describe, expect, test } from "bun:test";
import { untrusted } from "../../src/ai/sanitize.ts";
import { registerSecret } from "../../src/log.ts";
import { BOM, LRI, RLO, ZWSP } from "../fixtures/ai.ts";

describe("untrusted text for assistants", () => {
  test("secrets, credentials, tokens and e-mail addresses are redacted", () => {
    registerSecret("synthetic-registered-secret");
    const cases: Array<[string, string]> = [
      ["synthetic-registered-secret", "[redacted]"],
      [`ghp_${"A".repeat(36)}`, "[redacted]"],
      ["Authorization: Bearer abcdefgh12345678", "Authorization: [redacted]"],
      ["someone@example.com", "[redacted-email]"],
      ["eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJzeW50aGV0aWMifQ.c2lnbmF0dXJlLXN5bnRo", "[redacted]"],
      ["-----BEGIN PRIVATE KEY-----\nU1lOVEhFVElD\n-----END PRIVATE KEY-----", "[redacted-key]"],
      ["https://user:synthetic-pass@git.example.com/x", "https://[redacted]@git.example.com/x"],
      ["AKIA0000SYNTHETIC000", "[redacted]"],
      [`amc_ct_${"C".repeat(43)}`, "[redacted]"],
      [`amc_at_${"D".repeat(30)}.${"E".repeat(43)}`, "[redacted]"],
    ];
    for (const [input, expected] of cases)
      expect(untrusted(input, 1000).text, input).toBe(expected);
  });

  test("control, ANSI, bidirectional and zero-width characters are stripped; tab and newline stay", () => {
    const t = untrusted(`a\u001b[31mb\u001b[0m\u0007c${RLO}d${LRI}e${ZWSP}f${BOM}g\th\ni\r`, 1000);
    expect(t.text).toBe("abcdefg\th\ni");
  });

  test("a token hidden by zero-width characters is still redacted", () => {
    expect(untrusted(`ghp_${ZWSP}${"A".repeat(36)}`, 1000).text).toBe("[redacted]");
  });

  test("text is cut to its budget, by character, and says so", () => {
    expect(untrusted("short", 10)).toEqual({
      kind: "untrusted-text",
      text: "short",
      truncated: false,
    });
    const cut = untrusted("😀".repeat(20), 5);
    expect(cut).toEqual({ kind: "untrusted-text", text: "😀".repeat(5), truncated: true });
  });
});
