# Compatibility

## Archon

| Archon version | Status                                                                                      |
| -------------- | ------------------------------------------------------------------------------------------- |
| 0.13.2         | tested (interfaces below verified against its source and OpenAPI document; mocks follow it) |
| any other      | read-only until an operator acknowledges the version in the Operator view                   |

The probe reads `GET /api/health` (version) and `GET /api/openapi.json` on every tick and checks each
operation. A missing read marks that data unavailable; a missing action disables only that action
and the UI says why. The list lives in `src/archon/compat.ts` (`REQUIRED_OPERATIONS`).

| Operation                                  | Kind   | Used for                                      |
| ------------------------------------------ | ------ | --------------------------------------------- |
| `GET /api/health`                          | read   | version and liveness                          |
| `GET /api/codebases`                       | read   | projects                                      |
| `GET /api/dashboard/runs`                  | read   | runs across projects, current step, counts    |
| `GET /api/workflows/runs/{runId}`          | read   | node states, events, failing node             |
| `GET /api/runs/attention`                  | read   | open operator decisions (gates, questions)    |
| `GET /api/workflows`                       | read   | available workflows                           |
| `GET /api/providers`                       | read   | registered providers, built-in and extensions |
| `GET /api/runs/{runId}/artifacts`          | read   | run artifacts and reports                     |
| `GET /api/conversations/{id}`              | read   | conversation database id for the run lookup   |
| `GET /api/workflows/runs`                  | read   | runs of a conversation, to link a launch      |
| `POST /api/conversations`                  | action | one conversation per work item                |
| `POST /api/workflows/{name}/run`           | action | invoke, and adopt with `adopt_run_id`         |
| `POST /api/workflows/runs/{runId}/resume`  | action | resume a failed run                           |
| `POST /api/workflows/runs/{runId}/abandon` | action | abandon a run whose owner died                |
| `POST /api/workflows/runs/{runId}/cancel`  | action | operator-confirmed pause or emergency stop    |
| `POST /api/workflows/runs/{runId}/approve` | action | operator answers an approval gate             |
| `POST /api/workflows/runs/{runId}/reject`  | action | operator rejects an approval gate             |
| `POST /api/workflows/runs/{runId}/answer`  | action | operator answers an attention wait            |

Fields read from runs: `id, workflow_name, conversation_id, codebase_id, status, outcome,
user_message, metadata (total_cost_usd, total_tokens_in, total_tokens_out, total_tokens_unknown),
started_at, completed_at, last_activity_at, working_path, current_step_name, total_steps,
owner_observation`. Parsing is lenient, so fields added by newer releases do not break it.

From the attention list Mission Control reads each gate's `options`, as strings or as objects
with a string `value`; a shape it does not know counts as no options. It answers a gate itself
only by posting `{ "occurrence": …, "choose": ["finish"] }` to `answer`, and only to a gate that
offers both `ready` and `finish` ([dispatcher](dispatcher.md#the-one-gate-mission-control-answers)).

Owner-died detection uses Archon's own `owner_observation = "unreachable"`. Pull requests are
"governed" when Mission Control's database ties their head branch to a run it launched; one such
tie is a run's `working_path`, because Archon checks a run's branch out at
`<root>/worktrees/<branch>`; the whole path below `worktrees/` must equal the branch
([architecture D18](architecture.md)).

## Runtime and platforms

| Component      | Version                                                                           |
| -------------- | --------------------------------------------------------------------------------- |
| Bun            | 1.4.2 or newer (CI and image pin 1.4.2)                                           |
| Container base | `oven/bun:1.4.2-slim` by digest, Debian packages from snapshot `20260824T000000Z` |
| GitHub         | github.com and GitHub Enterprise Server (`github.apiUrl`, `github.webUrl`)        |
| Host health    | Linux with cgroup v2; other systems show the panel as unreadable                  |
