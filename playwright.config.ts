import { defineConfig } from "@playwright/test";

export const E2E_PORTS = { app: 4320, archon: 4321, github: 4322 };

export default defineConfig({
  testDir: "tests/e2e",
  timeout: 60_000,
  retries: 0,
  // Every spec drives the one demo instance; its autonomy mode and emergency stop are global.
  workers: 1,
  reporter: [["list"]],
  use: { baseURL: `http://127.0.0.1:${E2E_PORTS.app}`, viewport: { width: 1280, height: 900 } },
  webServer: {
    command: "bun scripts/demo.ts",
    url: `http://127.0.0.1:${E2E_PORTS.app}/healthz`,
    reuseExistingServer: false,
    timeout: 30_000,
    env: {
      AMC_PORT: String(E2E_PORTS.app),
      MOCK_ARCHON_PORT: String(E2E_PORTS.archon),
      MOCK_GITHUB_PORT: String(E2E_PORTS.github),
      AMC_DATA_DIR: "./data/e2e",
      AMC_DEMO_AUTH: "token",
    },
  },
});
