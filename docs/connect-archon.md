# Connecting an existing Archon

1. **Base URL.** `archon.baseUrl` is where Mission Control calls the API (default
   `http://localhost:3090`). `archon.webUrl` is the address humans use in links, if different.
2. **Authentication toward Archon.** Solo SQLite installs of Archon have no web auth:
   `archon.auth: "none"`. If Archon trusts an identity header (its `ARCHON_WEB_AUTH_HEADER`), set
   `archon.auth: "header"`, `archon.authHeader` to that header name, and the value in
   `AMC_ARCHON_AUTH_VALUE`. For a Better Auth session use `archon.auth: "cookie"` with the cookie
   in `AMC_ARCHON_AUTH_VALUE`. Values never go into the configuration file. Archon 0.13.2 has no
   API token; these two are its only ways to authenticate a client.
3. **Projects.** For each Archon codebase you want on the dashboard, add a `projects` entry:

   ```json
   { "codebaseId": "<id from GET /api/codebases>", "name": "service-a",
     "repo": "example-org/service-a", "realm": "private", "priority": 50,
     "workflow": "<Archon workflow to launch for this project>" }
   ```

   `amc validate` (or `bun run validate`) lists Archon's codebases and prints a ready-made entry
   for each one not configured yet (`suggestedProjects`). It also lists the workflows by source —
   `project` and `global` (custom), `bundled` (Archon's defaults) and `installed` (extension
   packs) — and the providers, marking those an extension registered (for example a game-engine
   provider). `workflow` is required: Mission Control never guesses which workflow to run.
4. **Which issues enter the backlog.** Only open issues carrying `issueLabel` (when set), plus
   requests created in the dashboard. Without `issueLabel`, no issue is imported.
5. **Check compatibility.** `amc validate` reports the Archon version and every operation missing
   from Archon's OpenAPI document. The Operator view shows the same; an untested version keeps
   Mission Control read-only until you review [compatibility](compatibility.md) and acknowledge it.
6. **Start read-only.** `access.readOnly` stays `true` and autonomy disabled until the dashboard
   matches what Archon shows.

Mission Control never installs anything into Archon, changes its configuration, or reads its
database except in the operator-confirmed backup.
