import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { HTTPS_CONSENT_PATHS, HTTPS_PUBLIC_PATHS } from "../../src/validate/expose.ts";

const ROOT = join(import.meta.dir, "../..");
const read = (file: string) => readFileSync(join(ROOT, file), "utf8");

interface Service {
  image?: string;
  ports?: string[];
  network_mode?: string;
  read_only?: boolean;
  cap_drop?: string[];
  environment?: Record<string, string>;
}
/** Compose's `${NAME:-default}` interpolation, as written in the compose files. */
const v = (name: string, fallback: string) => `\${${name}:-${fallback}}`;
const services = (file: string) =>
  (Bun.YAML.parse(read(file)) as { services: Record<string, Service> }).services;

test("nothing public by default: compose.yaml has no proxy and publishes only its loopback port", () => {
  const base = services("compose.yaml");
  expect(Object.keys(base)).toEqual(["mission-control"]);
  expect(base["mission-control"]?.ports).toEqual([
    `${v("AMC_PUBLISH_ADDRESS", "127.0.0.1")}:${v("AMC_PUBLISH_PORT", "4310")}:4310`,
  ]);
  const env = read(".env.example");
  expect(env).toContain("\nAMC_HTTPS_OVERLAY=off\n");
  expect(env).toContain("\nAMC_HTTPS_PUBLISH_ADDRESS=127.0.0.1\n");
});

test("the overlay's Caddy is pinned, unprivileged, loopback-published and needs explicit settings", () => {
  const overlay = services("compose.https.yaml");
  const caddy = overlay.caddy;
  expect(caddy?.image).toMatch(/^caddy:[\d.]+@sha256:[0-9a-f]{64}$/);
  expect(caddy?.network_mode).toBe("service:mission-control");
  expect(caddy?.read_only).toBe(true);
  expect(caddy?.cap_drop).toEqual(["ALL"]);
  expect(overlay["mission-control"]?.ports).toEqual([
    `${v("AMC_HTTPS_PUBLISH_ADDRESS", "127.0.0.1")}:80:80`,
    `${v("AMC_HTTPS_PUBLISH_ADDRESS", "127.0.0.1")}:443:443`,
  ]);
  for (const name of ["AMC_PUBLIC_HOST", "AMC_CONSENT_USER", "AMC_CONSENT_PASSWORD_HASH"])
    expect(caddy?.environment?.[name]).toStartWith(`\${${name}:?`);
});

test("the Caddyfile exposes exactly the paths expose-check verifies, with HSTS, and 404s the rest", () => {
  const caddyfile = read("deploy/https/Caddyfile");
  const matcher = (name: string) =>
    caddyfile.match(new RegExp(`^\\s*@${name} path (.+)$`, "m"))?.[1]?.split(" ") ?? [];
  expect(matcher("public")).toEqual([...HTTPS_PUBLIC_PATHS]);
  expect(matcher("consent")).toEqual([...HTTPS_CONSENT_PATHS]);
  expect(caddyfile).toContain('Strict-Transport-Security "max-age=31536000"');
  expect(caddyfile).toMatch(/handle \{\s*respond 404\s*\}\s*\}\s*$/);
});
