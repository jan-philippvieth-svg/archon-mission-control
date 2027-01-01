// Text that repositories, workflow runs, reports or users wrote reaches an assistant only
// through `untrusted`: redacted, stripped of characters that hide or reorder text, cut to a
// budget and wrapped so the assistant can tell it apart from Mission Control's own fields.
import { redact } from "../log.ts";

export interface UntrustedText {
  kind: "untrusted-text";
  text: string;
  truncated: boolean;
}

/** Per-field budgets in characters. */
export const BUDGET = { title: 300, label: 200, text: 1_000 } as const;

const PATTERNS: Array<[RegExp, string]> = [
  [
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
    "[redacted-key]",
  ],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, "[redacted]"],
  [/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, "[redacted]"],
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/:@]+:[^\s/@]+@/gi, "$1[redacted]@"],
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g, "[redacted-email]"],
];

// biome-ignore lint/suspicious/noControlCharactersInRegex: terminal escape sequences are what it removes
const ANSI = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[@-_])/g;

/** C0/C1 controls except tab and newline, zero-width characters and bidirectional overrides. */
function hidden(cp: number): boolean {
  return (
    (cp < 0x20 && cp !== 0x09 && cp !== 0x0a) ||
    (cp >= 0x7f && cp <= 0x9f) ||
    cp === 0x061c ||
    (cp >= 0x200b && cp <= 0x200f) ||
    (cp >= 0x202a && cp <= 0x202e) ||
    (cp >= 0x2060 && cp <= 0x2069) ||
    cp === 0xfeff
  );
}

export function redactForAssistant(text: string): string {
  let out = redact(text);
  for (const [pattern, replacement] of PATTERNS) out = out.replace(pattern, replacement);
  return out;
}

/** Removes terminal escape sequences and characters that hide or reorder text. */
export function stripHidden(text: string): string {
  let out = "";
  for (const ch of text.replace(ANSI, "")) if (!hidden(ch.codePointAt(0) ?? 0)) out += ch;
  return out;
}

export function untrusted(text: string, budget: number): UntrustedText {
  const clean = redactForAssistant(stripHidden(text));
  const chars = Array.from(clean);
  if (chars.length <= budget) return { kind: "untrusted-text", text: clean, truncated: false };
  return { kind: "untrusted-text", text: chars.slice(0, budget).join(""), truncated: true };
}

export function untrustedOrNull(
  text: string | null | undefined,
  budget: number,
): UntrustedText | null {
  return text === null || text === undefined ? null : untrusted(text, budget);
}
