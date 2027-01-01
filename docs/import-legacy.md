# Importing a file-kept backlog

Before Mission Control steered autonomous work, chat agent sessions did. They kept their backlog,
priorities and decisions in plain files, not in Archon's build queue:

| File                                         | What it holds                                                   |
| -------------------------------------------- | --------------------------------------------------------------- |
| `<project>/prompts/*.md`                     | work orders, one per workstream or work package (`ap<n>-…`)     |
| `<project>/prompts/*-report.md`              | analysis reports                                                |
| `<project>/operator-prompts/ws-<letter>.md`  | workstream work orders                                          |
| `<project>/operator-prompts/pending-ci.json` | CI checks that could not run, per pull request (`pending-ci/1`) |
| `archon-mission-control/prompts/backlog.md`  | a bullet backlog                                                |

`amc import-legacy` reads the files an operator lists in a manifest and brings them into the queue.

```sh
docker compose exec -T mission-control amc import-legacy --manifest /path/to/manifest.json --dry-run
docker compose exec -T mission-control amc import-legacy --manifest /path/to/manifest.json
```

The files must be readable inside the container, for example through the read-only workspaces
mount of `compose.host.yaml` ([Linux server deployment](deploy-linux.md)).

## What the import never does

- It reads only the files the manifest lists. It never runs them and never follows an instruction
  written in them: their text is untrusted-text, stored and shown as data.
- It starts nothing and writes nothing to GitHub or Archon. Every item it creates is **paused**;
  an operator reviews it and unpauses it in the Backlog.
- It never counts missing remote CI as passed.

## The manifest

[`config/examples/import-manifest.json`](../config/examples/import-manifest.json) describes the
layout above.

| Key                  | Meaning                                                                                 |
| -------------------- | --------------------------------------------------------------------------------------- |
| `schema`             | `amc-import-manifest/1`                                                                 |
| `root`               | optional; relative paths resolve against it, otherwise against the manifest's directory |
| `projects.<p>.rules` | optional mandate boundaries of project `<p>`, one sentence each                         |
| `files[].path`       | the file, relative to `root` or absolute                                                |
| `files[].project`    | a configured project, by codebase id or name                                            |
| `files[].kind`       | `work-order`, `report`, `pending-ci` or `backlog`                                       |
| `files[].priority`   | optional whole number, `work-order` and `backlog` only                                  |
| `files[].status`     | optional `open` (default) or `done`, `work-order` and `backlog` only                    |

Unknown keys, an unknown project, a project the service has not synced yet (start it once after
adding the project), a file listed twice, a file that cannot be read or a malformed `pending-ci`
file refuse the whole import before anything is written.

## What is created

| Kind         | Creates                                                                                                               |
| ------------ | --------------------------------------------------------------------------------------------------------------------- |
| `work-order` | one paused item when open; its title is the file's first heading (the file name if none) and its body the file's text |
| `backlog`    | one paused item per top-level bullet when open; the title is the bullet's first line up to its first `: `             |
| `report`     | no item                                                                                                               |
| `pending-ci` | one unverified CI entry per pull request                                                                              |

**Priority.** A manifest `priority` becomes the item's manual priority. Without one, a work package
`ap<n>-…` gets the project priority minus `n` and a workstream `ws-<letter>…` the project
priority minus the letter's position (a = 1), so they keep their order. Other items keep the
recommended priority.

**Operator decisions.** In every Markdown file, a section whose heading starts with "Operator
decision" or "Operator decisions" and contains a date `YYYY-MM-DD` holds decisions the operator
already took. Each top-level list item in it, or the whole section when it has no list, becomes a
resolved operator decision dated that day, its text kept verbatim. A decision from a work order
is linked to that work order's item. A decision quoted again, in the same file or another file
of the same project, is recorded once. A heading without a date, such as "Operator decisions
pending", is not a decision.

**Mandate boundaries.** Each item carries its project's `rules`: they are listed in the dry run
and in the item's import decision ("Project rule (mandate boundary)"), which its trace shows.
The import stores and shows them; the dispatcher enforces them at launch with the project's
configured keywords, and holds every item of a project with rules but no restricted keywords for
an operator's confirmation ([dispatcher](dispatcher.md#mandate-boundaries)).

**Pending CI.** Each `pending-ci/1` item with a full 40-character head SHA becomes an
**UNVERIFIED** entry in [blocked verification](operator-manual.md#ci-budgets-and-blocked-verification),
whatever status the file gives it. The file names checks, not workflow files, so no run verifies
such an entry: it stays unverified until the pull request's head moves or it closes. Meanwhile
the CI monitor lists it with the reason `unrecognised` and keeps that reason's `ci-blocked`
decision open, although there is no cause to fix; its replay step has no rerun command and
nothing to confirm, and links the pull request. The decision closes once the entry is superseded and no other unrecognised entry
of that repository remains. An entry listed in two files, or one head listed under two pull
requests, is recorded once, with a warning. An abbreviated SHA
cannot be matched against GitHub, so it becomes an open operator decision instead; resolve it
once CI ran on that head.

Each imported file is recorded in the audit log (`import.legacy`), and each item's creation and
pause in the Backlog's change history.

## Running it again

The import keeps a SHA-256 of every file it read. A file whose content and manifest entry are
unchanged is skipped. A changed file is read again and only what is new in it is created: an item
already imported from that file (or that bullet) is not created twice and is not updated, a
decision with the same date and text is not recorded twice, and an existing CI entry stays. The
plan warns when a changed work order's item keeps the text it was first imported with. A bullet
that repeats an earlier one word for word in the same file is imported once, with a warning.

## The dry run

`--dry-run` reads everything and prints the same plan as the import, then writes nothing. Each
file gets a line with its kind, project, SHA-256 prefix and whether it is new, changed or
unchanged; below it, `+` marks what would be created and `=` what already exists.

## What is not imported

- The status ledger and the status reports a script posted to GitHub issues: reporting moves into
  Mission Control.
- Archon's run history. Each run's user message is the work order it ran; mark a work order that
  a finished run delivered as `"status": "done"` in the manifest.
