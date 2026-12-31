// Serves the mock Archon and mock GitHub on SYNTHETIC DEMO DATA for demos, screenshots and
// the compose smoke test. Never point Mission Control at these in production.
import { createMockArchon } from "./archon.ts";
import { createMockGitHub } from "./github.ts";

const archonPort = Number(process.env.MOCK_ARCHON_PORT ?? 3090);
const githubPort = Number(process.env.MOCK_GITHUB_PORT ?? 3091);
const hostname = process.env.MOCK_HOST ?? "127.0.0.1";
const which = process.argv[2] ?? "both";

if (which === "archon" || which === "both") {
  Bun.serve({ port: archonPort, hostname, fetch: createMockArchon().app.fetch });
  console.log(`mock Archon (synthetic) on http://${hostname}:${archonPort}`);
}
if (which === "github" || which === "both") {
  Bun.serve({ port: githubPort, hostname, fetch: createMockGitHub().app.fetch });
  console.log(`mock GitHub (synthetic) on http://${hostname}:${githubPort}`);
}
