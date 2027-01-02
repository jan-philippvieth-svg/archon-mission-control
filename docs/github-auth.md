# GitHub authentication

Mission Control reads GitHub with one token and — only for actions you enable — writes with a
second, separate token. Both come from the environment (`AMC_GITHUB_READ_TOKEN`,
`AMC_GITHUB_WRITE_TOKEN`, or `*_FILE` variants pointing to a file). Neither is ever written to the
database, logs, audit history or pages.

## Read-only token (default)

Create a [fine-grained personal access token](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens)
limited to the repositories you configure, with **Read-only** access to:

| Permission      | Used for                                                                   |
| --------------- | -------------------------------------------------------------------------- |
| Metadata        | required by GitHub                                                         |
| Pull requests   | open PRs, Draft state                                                      |
| Issues          | open issues, milestones                                                    |
| Actions         | workflows, workflow runs and jobs (CI & limits)                            |
| Checks          | check runs of PR heads, and the annotations that say why a job was refused |
| Contents        | recent commits, and the workflow files the CI advisor reads                |
| Commit statuses | CI state                                                                   |

That is all monitoring needs. Without any token the dashboard simply shows GitHub data as
unavailable.

### Billing usage (optional)

The CI & limits view reads Actions usage from GitHub's enhanced billing platform
(`/organizations/{org}/settings/billing/usage` or `/users/{user}/settings/billing/usage`) and,
for organizations, budgets (`/organizations/{org}/settings/billing/budgets`). These need
account-level permissions a repository-scoped token usually lacks; see
[GitHub's billing API documentation](https://docs.github.com/rest/billing/enhanced-billing) for
the permission each endpoint requires. Without it the view shows usage as "unavailable" with
GitHub's answer, and everything else (blocked-run detection, measured minutes, forecasts) still
works from the Actions read access above. GitHub offers no budget read for personal accounts.
For a personal account's usage, a fine-grained token needs the account permission **Plan: read**.

## Optional write token

Only needed when you enable one of these in `actions`:

| Setting                  | What it does                                                                                                                                             | Permission                                                                                                                          |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `enforceDraft`           | turns a governed PR (one Mission Control's own runs produced, see [Draft guard](operator-manual.md#draft-guard)) that was marked ready back into a Draft | Pull requests: Read and write; Contents: Read and write is a candidate, being verified ([write path](#the-draft-guards-write-path)) |
| `rewriteClosingKeywords` | rewrites `Fixes #12`, `Closes #12`, `Resolves #12` to `Refs #12` in governed PR bodies, so a merge never closes issues implicitly                        | Pull requests: Read and write                                                                                                       |
| `createIssues`           | the "Also open a GitHub issue" option for new requests                                                                                                   | Issues: Read and write                                                                                                              |
| `statusReports`          | a comment per completion report on the project's `statusIssue` ([dispatcher](dispatcher.md#status-reports))                                              | Issues: Read and write                                                                                                              |

Without a write token these situations become operator decisions instead. The client holds an
allowlist of exactly four write calls (PR body update, issue creation, an issue comment, the
`convertPullRequestToDraft` mutation); merge, mark ready, releases, deployments, workflow
dispatch, re-runs and run cancellation are not implemented, and a test enforces that.

### The Draft guard's write path

`enforceDraft` writes with one GraphQL mutation, `convertPullRequestToDraft`, sent with the write
token to `POST /graphql`. GitHub's documentation of the mutation names no token scope or
permission, and its GraphQL guide says only that the data you request dictates the scopes or
permissions you need.

**Observed:** a fine-grained token with **Pull requests: Read and write** on the repository could
read the pull request, and GitHub said it could update it (`viewerCanUpdate: true`). The same
token's `convertPullRequestToDraft` was answered with HTTP 200, a GraphQL error of type
`FORBIDDEN` with the message "Resource not accessible by personal access token", and
`data.convertPullRequestToDraft: null`. The answer carried no `x-accepted-github-permissions`
header, so GitHub did not name the missing permission. Mission Control shows this as "Could not
restore Draft on <repo>#<n>" with `convertPullRequestToDraft refused: FORBIDDEN: Resource not
accessible by personal access token`
([troubleshooting](troubleshooting.md#the-draft-guard-cannot-restore-draft)): the token lacks a
permission the mutation needs, although it can read and update the pull request.

**Candidate cause, being verified:** the mutation may also need **Contents: Read and write**. This
rests on a community report for the Actions `GITHUB_TOKEN`, not for fine-grained tokens, and GitHub
has not confirmed it ([cli/cli#8910](https://github.com/cli/cli/issues/8910), open, labelled bug
and needs-investigation): `gh pr ready --undo` (this mutation) and `gh pr ready`
(`markPullRequestReadyForReview`) failed with "Resource not accessible by integration" under
`pull-requests: write`, and one user reported that changing `contents: read` to `contents: write`
made them succeed. Until the [verification](#verifying-the-write-token) below has shown it for a
fine-grained token, treat Contents: Read and write as a candidate, not as a known requirement.

#### What Contents: Read and write costs

Contents: Read and write lets the token push commits to every repository it covers. Mission Control
itself never pushes: its client allows only the four write calls listed above, and a test
enforces that list. The token could still push in anyone's hands. If you accept that:

- create a separate write token used only by Mission Control;
- restrict it to the governed repositories;
- give it a short expiry, and rotate it as in the
  [enterprise guide](enterprise-installation.md#token-management);
- store it in the file `AMC_GITHUB_WRITE_TOKEN_FILE` names, mode 0600 and readable by the user the
  container runs as;
- never reuse it elsewhere.

If you do not accept it, leave `actions.enforceDraft` off; Mission Control then never restores
Draft. A governed pull request marked ready becomes a "Draft rule on <repo>#<n>" decision ("Draft
enforcement is off") only while the guard runs, which with `enforceDraft` off needs
`actions.rewriteClosingKeywords` on; with both off the guard is off and reports nothing. Either
way, the dispatcher's automatic `finish` answer keeps the pull requests of runs Mission Control
launched Draft at the gate, while autonomy is active
([dispatcher](dispatcher.md#the-one-gate-mission-control-answers)).

#### Verifying the write token

Do this once before you turn `enforceDraft` on for a new installation. It uses a separate token,
so the production token never needs a permission you have not seen work. On GitHub Enterprise
Server, use its `/api/graphql` instead of `https://api.github.com/graphql`.

1. Create a throwaway **drill repository** with synthetic content, open a pull request in it that
   is not Draft, and create a fine-grained token restricted to that repository with **Pull
   requests: Read and write**. Read the token without echoing it or leaving it in the shell's
   history, and never print it:

   ```sh
   read -rs DRILL_TOKEN
   ```

2. Read-only check; `OWNER`, `REPO` and `1` name the drill pull request:

   ```sh
   curl -sS https://api.github.com/graphql \
     -H "Authorization: Bearer $DRILL_TOKEN" \
     -d '{"query":"query { repository(owner: \"OWNER\", name: \"REPO\") { pullRequest(number: 1) { id isDraft viewerCanUpdate } } }"}' \
     | jq '{errors, data}'
   ```

   `viewerCanUpdate: false`, or an `errors` array, means the token cannot write the pull request
   at all; fix that first. `true` is necessary but not proof that the mutation is allowed.
3. Run **one** mutation on that pull request, with `PR_NODE_ID` the `id` from step 2, and read
   only the answer's `errors` and `data` fields (with `jq`) and the one header that may name a
   missing permission:

   ```sh
   curl -sS -D drill-headers.txt https://api.github.com/graphql \
     -H "Authorization: Bearer $DRILL_TOKEN" \
     -d '{"query":"mutation { convertPullRequestToDraft(input: {pullRequestId: \"PR_NODE_ID\"}) { pullRequest { isDraft } } }"}' \
     | jq '{errors, data}'
   grep -i '^x-accepted-github-permissions' drill-headers.txt
   ```

   `data.convertPullRequestToDraft.pullRequest.isDraft: true` and no `errors` means the
   permission set works. An error of type `FORBIDDEN` means it does not.
4. If it was `FORBIDDEN`, add **Contents: Read and write** to the drill token only and repeat
   step 3 once; the refused mutation left the pull request ready. Do not try further permissions.
5. Record which permission set worked, or that neither did. Then delete the drill token and
   `drill-headers.txt`.
6. Only then create the production write token with that same permission set, restricted to the
   governed repositories (and the [costs above](#what-contents-read-and-write-costs) accepted if
   it includes Contents). If neither set worked, leave `enforceDraft` off.
7. [Activation drill 3a](activation.md#stage-3-write-token-and-draft-guard) confirms the
   production token: the pull request must be Draft on GitHub itself. A refused mutation is
   audited `failed` and raises "Could not restore Draft on …" with GitHub's error in its text.

## The `workflow` scope

GitHub refuses pushes that create or change files under `.github/workflows/` unless the token
has the `workflow` scope (classic tokens) or **Workflows: Read and write** (fine-grained tokens).
The error looks like:

```
! [remote rejected] ... (refusing to allow a Personal Access Token to create or update workflow `.github/workflows/ci.yml` without `workflow` scope)
```

Mission Control never pushes, so its tokens never need this scope. Archon's own token does, if
Archon's workflows change CI files; grant it there deliberately and only for repositories where
that is intended. See [troubleshooting](troubleshooting.md#missing-workflow-scope).

## GitHub Enterprise Server

Set `github.apiUrl` (for example `https://github.example.com/api/v3`) and `github.webUrl`.
