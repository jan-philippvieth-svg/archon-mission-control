import { createApp } from "./app.ts";
import { loadConfig, loadSecrets } from "./config/load.ts";
import { configIssues } from "./config/semantics.ts";
import { log } from "./log.ts";
import { createServer } from "./web/server.ts";

const config = loadConfig();
const secrets = loadSecrets();
for (const warning of configIssues(config, secrets).warnings)
  log.warn("configuration warning", { warning });
const app = createApp({ config, secrets });
const web = createServer(app);
const server = Bun.serve({
  hostname: config.server.host,
  port: config.server.port,
  fetch: web.fetch,
  // The change stream is long-lived; Bun's default idle timeout would cut it.
  idleTimeout: 0,
});
app.start();
log.info("Archon Mission Control listening", {
  url: `http://${config.server.host}:${server.port}`,
  auth: config.auth.mode,
});

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    log.info("shutting down", { signal });
    app.stop();
    server.stop();
    process.exit(0);
  });
}
