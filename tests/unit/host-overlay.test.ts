import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "../..");
const read = (file: string) => readFileSync(join(ROOT, file), "utf8");
/** Compose's `${...}` interpolation, as written in the compose files. */
const v = (expression: string) => `\${${expression}}`;

test("the host overlay only adds read-only mounts and shares no namespace with Archon", () => {
  const { services } = Bun.YAML.parse(read("compose.host.yaml")) as {
    services: Record<string, Record<string, unknown>>;
  };
  expect(Object.keys(services)).toEqual(["mission-control"]);
  const service = services["mission-control"] ?? {};
  expect(Object.keys(service)).toEqual(["volumes"]);
  expect(service.volumes).toEqual([
    "/proc:/host/proc:ro",
    "/sys/fs/cgroup:/host/sys/fs/cgroup:ro",
    `${v("AMC_ARCHON_WORKSPACES:?set AMC_ARCHON_WORKSPACES")}:${v("AMC_ARCHON_WORKSPACES")}:ro`,
  ]);
  expect(read("compose.yaml")).not.toMatch(/^\s*(pid|cgroup|privileged):/m);
  expect(read(".env.example")).toContain("\nAMC_HOST_OVERLAY=off\n");
});
