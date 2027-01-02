// Fails when a tracked (or new, not ignored) file contains private information:
// e-mail addresses, workspace or home paths, routable IPv4 addresses, unknown URL hosts,
// or a word whose normalised SHA-256 is on the denylist. Plain private names never enter
// the repository; only their hashes do. PRIVATE_MARKERS_FILE (untracked, one word per line)
// extends the denylist locally.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface Finding {
  file: string;
  line: number;
  rule: string;
  excerpt: string;
}

const ALLOWED_EMAIL = [
  /^noreply@anthropic\.com$/i,
  /^[\w.+-]+@users\.noreply\.github\.com$/i,
  /@([\w-]+\.)*example\.(com|org|net)$/i,
  /@([\w-]+\.)*invalid$/i,
];

const ALLOWED_HOSTS = [
  /^localhost$/,
  /^([\w-]+\.)*example\.(com|org|net)$/,
  /^([\w-]+\.)*invalid$/,
  /^github\.com$/,
  /^api\.github\.com$/,
  /^docs\.github\.com$/,
  /^ghcr\.io$/,
  /^biomejs\.dev$/,
  /^bun\.sh$/,
  /^hono\.dev$/,
  /^zod\.dev$/,
  /^playwright\.dev$/,
  /^opensource\.org$/,
  /^docs\.docker\.com$/,
  /^www\.sqlite\.org$/,
  /^docs\.kernel\.org$/,
  /^registry\.npmjs\.org$/,
  /^json-schema\.org$/,
  /^www\.w3\.org$/,
  /^snapshot\.debian\.org$/,
  /^host\.docker\.internal$/,
  // Official vendor and specification documentation for the AI integrations and quota sources.
  /^modelcontextprotocol\.io$/,
  /^(support|code)\.claude\.com$/,
  /^claude\.(com|ai)$/,
  /^(developers|help)\.openai\.com$/,
  /^docs\.cloud\.google\.com$/,
  /^docs\.(openwebui|ollama)\.com$/,
  /^token\.actions\.githubusercontent\.com$/,
  /^[\w-]+$/, // single-label service names inside compose networks
];

const EMAIL_RE = /[\w.+-]+@[\w-]+(?:\.[\w-]+)*\.[a-z]{2,}/gi;
const URL_HOST_RE = /\b[a-z][a-z0-9+.-]*:\/\/(?:[^@/\s]+@)?([a-z0-9.-]+)/gi;
const IPV4_RE = /\b(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\b/g;
const PATH_RULES: Array<[string, RegExp]> = [
  ["archon-workspace-path", /\/\.archon\/workspaces\/[^\s/]+/],
  ["home-path", /\/home\/(?!user\b|appuser\b|bun\b|runner\b|<)[a-z_][\w-]*/],
  ["users-path", /\/Users\/(?!user\b|<)[A-Za-z][\w-]*/],
];

function isAllowedIp(a: number, b: number, c: number, d: number): boolean {
  if ([a, b, c, d].some((n) => n > 255)) return true; // a version string, not an address
  if (a === 127 || a === 0) return true;
  if (a === 192 && b === 0 && c === 2) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  return false;
}

export function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export function normalisedTokens(line: string): string[] {
  return (line.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((t) => t.length > 0);
}

export function loadDenylist(root: string): Set<string> {
  const hashes = new Set<string>();
  const file = join(root, "scripts/private-markers.sha256");
  for (const raw of readFileSync(file, "utf8").split("\n")) {
    const line = raw.trim();
    if (line && !line.startsWith("#")) hashes.add(line.toLowerCase());
  }
  const extra = process.env.PRIVATE_MARKERS_FILE;
  if (extra && existsSync(extra)) {
    for (const word of readFileSync(extra, "utf8").split("\n")) {
      const norm = normalisedTokens(word).join("");
      if (norm) hashes.add(sha256(norm));
    }
  }
  return hashes;
}

export function scanText(file: string, text: string, denylist: Set<string>): Finding[] {
  const findings: Finding[] = [];
  const lines = text.split("\n");
  lines.forEach((content, i) => {
    const add = (rule: string, excerpt: string) =>
      findings.push({ file, line: i + 1, rule, excerpt: excerpt.slice(0, 80) });

    for (const m of content.matchAll(EMAIL_RE)) {
      if (!ALLOWED_EMAIL.some((re) => re.test(m[0]))) add("email", m[0]);
    }
    for (const m of content.matchAll(URL_HOST_RE)) {
      const host = (m[1] ?? "").toLowerCase().replace(/\.$/, "");
      if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) continue; // judged by the IPv4 rule
      if (!ALLOWED_HOSTS.some((re) => re.test(host))) add("url-host", host);
    }
    for (const m of content.matchAll(IPV4_RE)) {
      const [a, b, c, d] = m.slice(1, 5).map(Number) as [number, number, number, number];
      if (!isAllowedIp(a, b, c, d)) add("ipv4", m[0]);
    }
    for (const [rule, re] of PATH_RULES) {
      const m = content.match(re);
      if (m) add(rule, m[0]);
    }
    const tokens = normalisedTokens(content);
    for (let t = 0; t < tokens.length; t++) {
      const uni = tokens[t] as string;
      if (denylist.has(sha256(uni))) add("private-name", `token #${t + 1}`);
      const next = tokens[t + 1];
      if (next !== undefined && denylist.has(sha256(uni + next))) {
        add("private-name", `tokens #${t + 1}-${t + 2}`);
      }
    }
  });
  return findings;
}

function isBinary(buf: Buffer): boolean {
  return buf.subarray(0, 8000).includes(0);
}

export function repositoryFiles(root: string): string[] {
  const run = (args: string[]) =>
    Bun.spawnSync(["git", ...args], { cwd: root })
      .stdout.toString()
      .split("\n")
      .filter(Boolean);
  const files = new Set([
    ...run(["ls-files"]),
    ...run(["ls-files", "--others", "--exclude-standard"]),
  ]);
  return [...files].filter((f) => existsSync(join(root, f)));
}

export function scanRepository(root: string): Finding[] {
  const denylist = loadDenylist(root);
  const findings: Finding[] = [];
  for (const file of repositoryFiles(root)) {
    const buf = readFileSync(join(root, file));
    if (isBinary(buf)) continue;
    findings.push(...scanText(file, buf.toString("utf8"), denylist));
  }
  return findings;
}

if (import.meta.main) {
  const root = join(import.meta.dir, "..");
  const findings = scanRepository(root);
  for (const f of findings) console.error(`${f.file}:${f.line} [${f.rule}] ${f.excerpt}`);
  if (findings.length > 0) {
    console.error(`private-marker check failed: ${findings.length} finding(s)`);
    process.exit(1);
  }
  console.log("private-marker check passed");
}
