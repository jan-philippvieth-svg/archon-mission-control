/** Numbered schema migrations; each runs once, in order, inside a transaction. */
export const MIGRATIONS: ReadonlyArray<{ version: number; sql: string }> = [
  {
    version: 1,
    sql: `
CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  realm TEXT NOT NULL,
  repo TEXT,
  workflow TEXT NOT NULL,
  base_branch TEXT NOT NULL,
  priority INTEGER NOT NULL,
  configured_priority INTEGER NOT NULL,
  paused INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);

CREATE TABLE work_items (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL,
  issue_number INTEGER,
  issue_url TEXT,
  labels TEXT NOT NULL DEFAULT '[]',
  task_class TEXT NOT NULL,
  workflow TEXT,
  manual_rank REAL,
  pinned INTEGER NOT NULL DEFAULT 0,
  paused INTEGER NOT NULL DEFAULT 0,
  deferred_until TEXT,
  state TEXT NOT NULL,
  phase TEXT,
  branch TEXT,
  base_branch TEXT,
  files TEXT NOT NULL DEFAULT '[]',
  interfaces TEXT NOT NULL DEFAULT '[]',
  databases TEXT NOT NULL DEFAULT '[]',
  ports TEXT NOT NULL DEFAULT '[]',
  isolated INTEGER NOT NULL DEFAULT 1,
  conversation_id TEXT,
  current_run_id TEXT,
  auto_resumes INTEGER NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  waiting_since TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE work_item_deps (
  item_id TEXT NOT NULL REFERENCES work_items(id),
  depends_on TEXT NOT NULL REFERENCES work_items(id),
  PRIMARY KEY (item_id, depends_on)
);

CREATE TABLE queue_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  actor TEXT NOT NULL,
  actor_kind TEXT NOT NULL,
  command TEXT NOT NULL,
  item_id TEXT,
  project_id TEXT,
  payload TEXT NOT NULL DEFAULT '{}'
);
CREATE TRIGGER queue_events_no_update BEFORE UPDATE ON queue_events
BEGIN SELECT RAISE(ABORT, 'queue_events is append-only'); END;
CREATE TRIGGER queue_events_no_delete BEFORE DELETE ON queue_events
BEGIN SELECT RAISE(ABORT, 'queue_events is append-only'); END;

CREATE TABLE audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  actor TEXT NOT NULL,
  actor_kind TEXT NOT NULL,
  action TEXT NOT NULL,
  target TEXT,
  outcome TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '{}'
);
CREATE TRIGGER audit_log_no_update BEFORE UPDATE ON audit_log
BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
CREATE TRIGGER audit_log_no_delete BEFORE DELETE ON audit_log
BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;

CREATE TABLE orchestrator_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  mode TEXT NOT NULL DEFAULT 'disabled',
  mode_until TEXT,
  mode_set_by TEXT,
  mode_set_at TEXT,
  emergency_stop INTEGER NOT NULL DEFAULT 0,
  stop_reason TEXT,
  lease_owner TEXT,
  lease_expires_at TEXT,
  acknowledged_archon_version TEXT,
  last_tick_at TEXT
);
INSERT INTO orchestrator_state (id) VALUES (1);

CREATE TABLE action_intents (
  id TEXT PRIMARY KEY,
  item_id TEXT,
  run_id TEXT,
  kind TEXT NOT NULL,
  actor TEXT NOT NULL,
  actor_kind TEXT NOT NULL,
  params TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  outcome TEXT NOT NULL DEFAULT 'pending',
  outcome_at TEXT,
  result TEXT
);

CREATE TABLE snapshots (
  key TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  fetched_at TEXT,
  attempted_at TEXT NOT NULL,
  error TEXT,
  data TEXT
);

CREATE TABLE runs (
  id TEXT PRIMARY KEY,
  codebase_id TEXT,
  workflow TEXT NOT NULL,
  status TEXT NOT NULL,
  outcome TEXT,
  item_id TEXT,
  launched_by TEXT NOT NULL DEFAULT 'external',
  started_at TEXT NOT NULL,
  completed_at TEXT,
  last_activity_at TEXT,
  cost_usd REAL,
  tokens_in INTEGER,
  tokens_out INTEGER,
  data TEXT NOT NULL,
  seen_at TEXT NOT NULL
);

CREATE TABLE health_samples (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  data TEXT NOT NULL
);
CREATE INDEX health_samples_at ON health_samples(at);

CREATE TABLE decisions (
  id TEXT PRIMARY KEY,
  at TEXT NOT NULL,
  kind TEXT NOT NULL,
  category TEXT NOT NULL,
  item_id TEXT,
  run_id TEXT,
  project_id TEXT,
  title TEXT NOT NULL,
  why TEXT NOT NULL,
  evidence TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL,
  dedupe_key TEXT UNIQUE,
  resolved_at TEXT,
  resolved_by TEXT,
  resolution TEXT
);

CREATE TABLE reports (
  id TEXT PRIMARY KEY,
  item_id TEXT,
  run_id TEXT,
  project_id TEXT,
  at TEXT NOT NULL,
  data TEXT NOT NULL
);

CREATE TABLE sessions (
  token_sha256 TEXT PRIMARY KEY,
  user_name TEXT NOT NULL,
  csrf TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
`,
  },
  {
    version: 2,
    sql: `
CREATE TABLE ci_ledger (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  repo TEXT NOT NULL,
  pr_number INTEGER,
  branch TEXT,
  base_branch TEXT,
  head_sha TEXT NOT NULL,
  workflow_id INTEGER,
  workflow_name TEXT NOT NULL,
  workflow_path TEXT NOT NULL,
  event TEXT NOT NULL,
  blocked_run_id INTEGER,
  blocked_run_url TEXT,
  pending_jobs TEXT NOT NULL DEFAULT '[]',
  dispatch_inputs TEXT,
  reason TEXT NOT NULL,
  reason_detail TEXT NOT NULL,
  first_blocked_at TEXT NOT NULL,
  last_checked_at TEXT NOT NULL,
  last_run_updated_at TEXT,
  local_evidence TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'unverified',
  verified_run_id INTEGER,
  verified_run_url TEXT,
  resolved_at TEXT,
  confirmed_by TEXT,
  confirmed_at TEXT,
  UNIQUE (repo, head_sha, workflow_path)
);
CREATE INDEX ci_ledger_status ON ci_ledger(status, repo);

CREATE TABLE ci_job_timings (
  repo TEXT NOT NULL,
  job_id INTEGER NOT NULL,
  run_id INTEGER NOT NULL,
  job_name TEXT NOT NULL,
  workflow_path TEXT NOT NULL,
  workflow_name TEXT NOT NULL,
  head_sha TEXT NOT NULL,
  event TEXT NOT NULL,
  conclusion TEXT,
  started_at TEXT,
  completed_at TEXT,
  runner_class TEXT NOT NULL,
  billable_minutes INTEGER NOT NULL,
  PRIMARY KEY (repo, job_id)
);
CREATE INDEX ci_job_timings_repo_started ON ci_job_timings(repo, started_at);
`,
  },
  {
    version: 3,
    sql: `
CREATE TABLE ai_connections (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  client_type TEXT NOT NULL,
  transport TEXT NOT NULL CHECK (transport IN ('stdio', 'http')),
  auth TEXT NOT NULL CHECK (auth IN ('token', 'oauth')),
  scopes TEXT NOT NULL,
  token_sha256 TEXT UNIQUE,
  client_secret_sha256 TEXT,
  redirect_uris TEXT NOT NULL DEFAULT '[]',
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  revoked_by TEXT
);

CREATE TABLE ai_signing_key (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  key TEXT NOT NULL
);
INSERT INTO ai_signing_key (id, key) VALUES (1, lower(hex(randomblob(32))));
`,
  },
  {
    version: 4,
    sql: `
CREATE TABLE quota_readings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  window_id TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('manual', 'official')),
  used REAL NOT NULL,
  limit_value REAL,
  reset_at TEXT,
  observed_at TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  recorded_by TEXT NOT NULL,
  note TEXT
);
CREATE INDEX quota_readings_window ON quota_readings(window_id, observed_at);

CREATE TABLE strategy_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  mode TEXT NOT NULL DEFAULT 'conservative',
  set_by TEXT,
  set_at TEXT
);
INSERT INTO strategy_state (id) VALUES (1);
`,
  },
  {
    version: 5,
    sql: `
CREATE TABLE draft_guard_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  lease_owner TEXT,
  lease_expires_at TEXT,
  last_run_at TEXT,
  last_success_at TEXT,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  failing_since TEXT,
  last_error TEXT,
  next_attempt_at TEXT,
  last_observed TEXT NOT NULL DEFAULT '{}'
);
INSERT INTO draft_guard_state (id) VALUES (1);
`,
  },
  {
    version: 6,
    sql: `
CREATE TABLE legacy_imports (
  path TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  entry TEXT NOT NULL,
  imported_at TEXT NOT NULL
);
`,
  },
  {
    version: 7,
    sql: `
ALTER TABLE draft_guard_state ADD COLUMN repo_backoff TEXT NOT NULL DEFAULT '{}';
`,
  },
  // Decisions without a project are read in every realm; those raised before this version named
  // the guard's error or the run behind a usage-limit report, so their text is replaced. A guard
  // error already stored gets guard.ts UNRECORDED: which repositories it concerns is unknown.
  {
    version: 8,
    sql: `
ALTER TABLE draft_guard_state ADD COLUMN last_error_repos TEXT;
UPDATE draft_guard_state SET last_error_repos = '"unrecorded"' WHERE last_error IS NOT NULL;
UPDATE decisions
SET why = 'Draft guard runs failed without a success in between. Until a run succeeds, pull requests marked ready are not restored to Draft. The guard keeps retrying with backoff. Operators find the error and each repository''s state on the Draft guard card of the Operator page, limited to their realms.',
  evidence = '[{"label":"Draft guard card","url":"/operator"}]'
WHERE dedupe_key LIKE 'draft-guard:failing:%';
UPDATE decisions
SET why = 'Archon reported a run stopped at a provider usage limit; the Capacity page names it to those who may see it.'
    || substr(why, instr(why, ' stopped at a provider usage limit.') + length(' stopped at a provider usage limit.')),
  evidence = '[{"label":"Capacity","url":"/capacity"}]'
WHERE dedupe_key LIKE 'capacity-exhausted:%' AND why LIKE 'Archon reported run %';
`,
  },
  // An Actions budget alert carries figures of a whole GitHub owner; before this version it was
  // filed under the owner's first project, so readers of that project alone saw them.
  {
    version: 9,
    sql: `
ALTER TABLE decisions ADD COLUMN owner TEXT;
UPDATE decisions
SET owner = substr(dedupe_key, 11, instr(substr(dedupe_key, 11), ':') - 1), project_id = NULL
WHERE category = 'ci-budget' AND dedupe_key LIKE 'ci-budget:%';
`,
  },
  {
    version: 10,
    sql: `
ALTER TABLE draft_guard_state ADD COLUMN pull_backoff TEXT NOT NULL DEFAULT '{}';
`,
  },
];
