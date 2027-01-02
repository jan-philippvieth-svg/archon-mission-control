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

| Setting                  | What it does                                                                                                                                             | Permission                    |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- |
| `enforceDraft`           | turns a governed PR (one Mission Control's own runs produced, see [Draft guard](operator-manual.md#draft-guard)) that was marked ready back into a Draft | Pull requests: Read and write |
| `rewriteClosingKeywords` | rewrites `Fixes #12`, `Closes #12`, `Resolves #12` to `Refs #12` in governed PR bodies, so a merge never closes issues implicitly                        | Pull requests: Read and write |
| `createIssues`           | the "Also open a GitHub issue" option for new requests                                                                                                   | Issues: Read and write        |
| `statusReports`          | a comment per completion report on the project's `statusIssue` ([dispatcher](dispatcher.md#status-reports))                                              | Issues: Read and write        |

### The Draft guard's write path

`enforceDraft` writes with one GraphQL mutation, `convertPullRequestToDraft`, sent with the write
token to `POST /graphql`. GitHub's documentation of the mutation names no token scope or
permission, and its GraphQL guide says only that the data you request dictates the scopes or
permissions you need. It does not settle whether a fine-grained token with **Pull requests: Read
and write** may run this mutation: on one installation such a token could update the pull
request according to GitHub (`viewerCanUpdate: true`) and the mutation was still refused.

Find out on your installation before you rely on it:

1. Read-only preflight with the write token in `$AMC_GITHUB_WRITE_TOKEN`, against a drill pull
   request that is not Draft (on GitHub Enterprise Server, use its `/api/graphql`):

   ```sh
   curl -sS https://api.github.com/graphql \
     -H "Authorization: Bearer $AMC_GITHUB_WRITE_TOKEN" \
     -d '{"query":"query { repository(owner: \"OWNER\", name: \"REPO\") { pullRequest(number: 1) { isDraft viewerCanUpdate } } }"}'
   ```

   `viewerCanUpdate: false`, or an `errors` array, means the token cannot write the pull request
   at all. `true` is necessary but, as above, not proof that the mutation is allowed.
2. The proof is [activation drill 3a](activation.md#stage-3-write-token-and-draft-guard): the
   pull request must be Draft on GitHub itself. A refused mutation is audited `failed` and
   raises "Could not restore Draft on …" with GitHub's error in its text
   ([troubleshooting](troubleshooting.md#the-draft-guard-cannot-restore-draft)).

Without a write token these situations become operator decisions instead. The client holds an
allowlist of exactly four write calls (PR body update, issue creation, an issue comment, the
`convertPullRequestToDraft` mutation); merge, mark ready, releases, deployments, workflow
dispatch, re-runs and run cancellation are not implemented, and a test enforces that.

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
