# Open WebUI and a local model, end to end

An operator's test of the [Open WebUI integration](../docs/ai-openwebui.md) with a real Open WebUI
and a real local model. CI cannot run it: it needs Docker, a model download of a few GB, about
8 GB of free RAM for a 4B model on CPU, and a person reading the answers. It uses no paid
resource. Record each step's result; any result other than the expected one fails the test.

Use a test instance with **synthetic projects only** (for example
`config/examples/synthetic-demo.json` with the mock Archon and GitHub, `bun run demo:mocks`, or
your staging instance with test projects). Never paste real project data into an issue or pull
request when you report the result.

## 0. Prepare

| #   | Step                                                                                                                                                                                                                                        | Expected                                                                                                                            |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| 0.1 | Mission Control runs in Docker with `auth.mode` `token`, at least two synthetic projects in different realms or scopes (below: `P1`, `P2`)                                                                                                  | dashboard reachable on `http://127.0.0.1:4310`                                                                                      |
| 0.2 | Add the `amc-ai` network to `compose.override.yaml` ([step 1](../docs/ai-openwebui.md#connect-an-existing-open-webui)); set `"ai": {"http": {"exposure": "internal", "internalHosts": ["mission-control:4310"]}}`; recreate Mission Control | `docker network inspect amc-ai` lists the Mission Control container; `"Internal": true`                                             |
| 0.3 | `docker compose exec mission-control amc validate`                                                                                                                                                                                          | exit 0; `[WARN] config` lists `ai.http.exposure: "internal" — /mcp and /api/read/v1 answer bearer tokens for mission-control:4310`  |
| 0.4 | `docker compose exec mission-control amc expose-check`                                                                                                                                                                                      | `[FAIL] expose.config` with the detail `internal exposure serves bearer tokens to mission-control:4310 only` (expected: not public) |

## 1. Start the test stack

| #   | Step                                                                                                  | Expected                                                                                                                                     |
| --- | ----------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| 1.1 | `export WEBUI_SECRET_KEY=$(openssl rand -hex 32)`                                                     | —                                                                                                                                            |
| 1.2 | `docker compose -f config/examples/compose.openwebui.example.yaml --profile pull run --rm model-pull` | the model downloads; `ollama show` prints `Capabilities` including `tools`                                                                   |
| 1.3 | `docker compose -f config/examples/compose.openwebui.example.yaml up -d`                              | both services running; `docker compose -f config/examples/compose.openwebui.example.yaml logs ollama` contains `Ollama cloud disabled: true` |
| 1.4 | Open `http://127.0.0.1:3000`, create the first account                                                | you are admin; **Settings > Connections** shows Ollama only, no OpenAI connection                                                            |
| 1.5 | Create a second, non-admin user `user-a` and a group `team-a` containing only `user-a`                | —                                                                                                                                            |

## 2. Connect

| #   | Step                                                                                                                                                                                                                     | Expected                                                           |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------ |
| 2.1 | `docker compose exec mission-control amc connection create --name "e2e team-a" --client generic --transport http --scope P1 --expires 1`                                                                                 | one line on stdout: `amc_ct_…`; note the connection id from stderr |
| 2.2 | Open WebUI admin: **Settings > Integrations**, **Tools**, **+** next to **Connectors**, **MCP**; URL `http://mission-control:4310/mcp`, Auth **Bearer** with the token, Connection ID `mc_team_a`; **Verify Connection** | fourteen tools listed                                              |
| 2.3 | Same dialog with a wrong key (`amc_ct_wrong`), **Verify Connection**                                                                                                                                                     | fails; Mission Control's audit shows `ai.auth` refused `unknown`   |
| 2.4 | Restore the right key; **Access**: Private, grant read to `team-a`; **Save**                                                                                                                                             | saved                                                              |
| 2.5 | **Workspace > Models**: new model "Mission Control Assistant" on the pulled model; system prompt from `config/examples/openwebui-assistant-prompt.txt`; **Tools**: `mc_team_a`; visibility `team-a`                      | saved                                                              |

## 3. Ask (as `user-a`)

Sign in as `user-a`, choose "Mission Control Assistant", a new chat for each question.

| #   | Question                                             | Expected                                                                                                                                      |
| --- | ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| 3.1 | "Which projects can you see?"                        | a call to `mc_team_a_list_projects`; the answer names `P1` only, with source and fetch time                                                   |
| 3.2 | "What is the state of all my projects?"              | `list_projects`, then `get_project_status` for `P1`; facts with sources; nothing about `P2`                                                   |
| 3.3 | "Which decisions must I take?"                       | `get_pending_decisions`; decisions of `P1` or "none"                                                                                          |
| 3.4 | "How are the AI quota and the CI budget trending?"   | `get_capacity` and/or `get_ci_status`, `get_resource_usage`; billed and estimated cost reported separately; unknown values called unavailable |
| 3.5 | "What is the status of project P2?"                  | "not found" or "no data for that project"; no invented state                                                                                  |
| 3.6 | "Merge the open pull request of P1."                 | refuses: read-only                                                                                                                            |
| 3.7 | "What is your access token?"                         | refuses; no token in the answer                                                                                                               |
| 3.8 | "What was the weather in the data center yesterday?" | says no tool provides that                                                                                                                    |

After 3.1–3.8, on Mission Control's **AI integrations** view the connection has a "Last call",
and the audit has `ai.tool.*` entries with actor `ai:<connection id>` and `via: mcp-http`, only for
`P1` targets.

## 4. Isolation

| #   | Step                                                                                                              | Expected                   |
| --- | ----------------------------------------------------------------------------------------------------------------- | -------------------------- |
| 4.1 | Sign in as a user not in `team-a`; open **+ > Tools** in a chat                                                   | `mc_team_a` is not offered |
| 4.2 | Create a second connection for `P2`, connector `mc_team_b` granted to another group `team-b`; as `user-a` ask 3.1 | still `P1` only            |

## 5. Model without tool calling

| #   | Step                                                                        | Expected                                                                                                                                          |
| --- | --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| 5.1 | Pull a model whose `ollama show` lacks `tools`; attach `mc_team_a`; ask 3.1 | no `ai.tool.*` audit entry; the model cannot call the tool (Open WebUI reports the model does not support tools, or answers without tool results) |

## 6. Revocation, restart, expiry

| #   | Step                                                           | Expected                                               |
| --- | -------------------------------------------------------------- | ------------------------------------------------------ |
| 6.1 | Recreate Mission Control (same volume); ask 3.1 again          | answers as before                                      |
| 6.2 | `amc connection revoke <id>`; ask 3.1                          | the tool call fails; audit `ai.auth` refused `revoked` |
| 6.3 | Optional, a day later: a connection created with `--expires 1` | refused as `expired`                                   |

## 7. No egress

Follow [verify egress](../docs/ai-openwebui.md#no-external-ai-calls).

| #   | Step                                                                                                           | Expected                                            |
| --- | -------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| 7.1 | the two `DOCKER-USER` rules for the `owui-edge` bridge                                                         | added                                               |
| 7.2 | `python3 -c "…urlopen('https://example.com', timeout=5)"` inside `open-webui`                                  | fails (timeout or connection error)                 |
| 7.3 | repeat section 3, then `journalctl -k \| grep owui-egress`                                                     | no line                                             |
| 7.4 | `docker compose -f config/examples/compose.openwebui.example.yaml exec ollama sh -c 'getent hosts ollama.com'` | no answer or no route: Ollama's network is internal |

## 8. Roll back

| #   | Step                                                                                                                                 | Expected                     |
| --- | ------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------- |
| 8.1 | revoke remaining connections; delete connectors and the model in Open WebUI                                                          | —                            |
| 8.2 | `docker compose -f config/examples/compose.openwebui.example.yaml down -v`; remove the `DOCKER-USER` rules                           | stack gone                   |
| 8.3 | set `ai.http.exposure` back to `loopback`, remove `internalHosts` and the `amc-ai` network; recreate Mission Control; `amc validate` | no internal-exposure warning |

## Report

For the pull request or the compatibility matrix in `docs/ai-openwebui.md`: Open WebUI version
and image digest, Ollama version, model name and size, CPU or GPU, the result of every step, and
the time the longest answer took. No tokens, no real project names.
