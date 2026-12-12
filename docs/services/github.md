# GitHub (beta)

Connect one or more GitHub identities, each under its own label, with a personal access token. The AI client can then
read repositories, code, issues, pull requests, commits, releases, workflows, Actions runs, traffic and stars, and, on
labels you allow to write, open and edit issues and pull requests, comment, review, request reviewers, create labels
and branches, commit one or many files to branches other than the default one and open pull requests.

**Extra abilities (options), off by default.** On the label's card on `/connect`, under **Extra abilities**, you can
also allow, per label:

| Option | Tools | Token permission it needs |
|---|---|---|
| **Merge and approve pull requests** | `github_pull_merge`; `github_pull_review` with `event=APPROVE` | Contents and Pull requests: Read and write |
| **Commit to the default branch** | `github_file_put` and `github_files_put` with `branch` set to the default branch | Contents: Read and write |
| **Releases and tags** | `github_release_create`, `github_release_update` | Contents: Read and write |
| **Run GitHub Actions** | `github_workflow_start`, `github_workflow_rerun`, `github_workflow_stop` | Actions: Read and write |
| **Create repositories** | `github_repo_create` | Administration: Read and write, with **All repositories** access (classic token: `repo`) |

While an option is off, its tools are refused before anything reaches GitHub, also in dry runs. Options add to the
level, they do not replace it: on **Read only** nothing changes, on **Ask me first** a merge or release still waits
for you on `/outbox` (and is refused at approval if you turned the option off meanwhile). GitHub's own rules still
apply on top: branch protection, required reviews and checks, and the token's permissions.

**Deliberately not possible at any level or option:** deleting anything (repositories, branches, tags, files,
releases, issues, comments, labels), force-pushes, moving tags, repository settings, collaborators and secrets.

Not yet tested against live GitHub accounts; the tests run against a fake of the REST API.

## Create the token

A **fine-grained personal access token** is the better choice: it is limited to the repositories you pick and expires.
A classic token (`ghp_…`) also works but reaches every repository you can.

1. GitHub, **Settings**, **Developer settings**, **Personal access tokens**, **Fine-grained tokens**,
   **Generate new token** (direct link: <https://github.com/settings/personal-access-tokens/new>).
2. **Resource owner**: you, or the organisation whose repositories you want (the organisation may have to approve
   fine-grained tokens). **Expiration**: as short as is practical. **Repository access**: Only select repositories, or
   All repositories.
3. **Repository permissions**, minimal for the level you want:

| Level | Permissions |
|---|---|
| Read only | Metadata: Read (always on), Contents: Read, Issues: Read, Pull requests: Read, Actions: Read (workflow runs), Commit statuses: Read (checks) |
| Read and write | the above, plus Contents: Read and write, Issues: Read and write, Pull requests: Read and write |
| Run GitHub Actions option | also Actions: Read and write |
| Committing workflow files | also Workflows: Read and write (only to change files under `.github/workflows`) |
| Traffic (`github_traffic`) | also Administration: Read (read-only; GitHub puts traffic under this permission) |
| Create repositories option | also Administration: Read and write, and Repository access set to **All repositories** (a token limited to selected repositories cannot create one, nor reach it afterwards). For an organisation, the token's resource owner must be that organisation |

4. Generate, copy the token (`github_pat_…`), paste it into the GitHub card on `/connect` with a label such as `code`.

Crossdrive checks the token with `GET /user` and stores it encrypted on your server only. The label starts **read
only**; choose **Ask me first** or **Can act directly** on its card to allow the write tools, and tick any extra
abilities you want. **Replace token…** on the card rotates it.
Disconnecting deletes the stored token; GitHub has no call that lets a token revoke itself, so also delete it on
GitHub (Settings, Developer settings).

The token's own permissions are a second gate: a read-only token cannot write even on a label set to write.

## Tools

All tools take `account` (the label). Repositories are `owner/name`. Write tools take `dryRun=true` to preview.

| Tool | Level | What it does |
|---|---|---|
| `github_repos` | read | Repositories the token can see, newest first; `query` searches (GitHub syntax), `owner` limits to a user or organisation |
| `github_repo` | read | One repository: default branch, visibility, language, topics, permissions |
| `github_tree` | read | A folder at a ref; `recursive=true` lists the whole tree below a path (at most 2,000 entries) |
| `github_file` | read | One text file at a ref, up to 1 MiB, paged with `offset`/`maxChars`; returns the blob `sha` |
| `github_search` | read | `kind=code`, `issues` or `pulls` with GitHub search syntax |
| `github_issues` | read | Issues of a repository (pull requests left out), by state, labels, assignee, since |
| `github_issue` | read | One issue or pull request conversation with its comments |
| `github_pulls` | read | Pull requests of a repository, by state, base, head |
| `github_pull` | read | One pull request: body, changed files with diff excerpts, reviews, review comments, checks summary |
| `github_commits` | read | Commit history of a ref, by path, author, time |
| `github_workflow_runs` | read | GitHub Actions runs with status and conclusion |
| `github_workflows` | read | Workflows of a repository: id, name, file, state |
| `github_releases` | read | Releases with tag, state and assets (bodies left out) |
| `github_traffic` | read | Views and unique visitors, clones and unique cloners (per day or week), top 10 referring sites and top 10 pages over the last 14 days, plus current stars, forks and watchers. Needs push access; a fine-grained token also needs **Administration: Read** |
| `github_stargazers` | read | Who starred a repository and when, oldest first |
| `github_issue_create` | write | Open an issue (title, body, labels, assignees) |
| `github_issue_update` | write | Change title, body, labels, assignees, milestone or state; closing is reversible (`state=open` reopens) |
| `github_comment` | write | Comment on an issue or pull request |
| `github_branch_create` | write | Create a branch from another branch or a commit; never moves an existing branch |
| `github_file_put` | write | Create or update one file (≤ 1 MiB) on a branch; updating needs the file's current `sha`. The default branch needs the option |
| `github_files_put` | write | Up to 100 files (≤ 1 MiB each, ≤ 5 MiB in all) as one commit; only adds or replaces files; `expectHead` pins the branch head; never force-pushes. The default branch needs the option |
| `github_label_create` | write | Create a repository label; existing labels are never changed |
| `github_pull_create` | write | Open a pull request, draft by default |
| `github_pull_update` | write | Change a pull request's title, body or base, or close / reopen it; a merged one cannot change |
| `github_pull_review` | write | Review at the head `sha`: `COMMENT` or `REQUEST_CHANGES` with a body and line comments; `APPROVE` needs the merge option |
| `github_review_request` | write | Ask people or teams to review |
| `github_pull_merge` | write + option | Merge (merge, squash or rebase) an open, non-draft pull request at the head `sha` from `github_pull`; never deletes the branch |
| `github_release_create` | write + option | Create a release for a new or existing tag, draft by default; an existing tag is never moved |
| `github_release_update` | write + option | Change name, notes, pre-release or latest; `draft=false` publishes a draft |
| `github_workflow_start` | write + option | Start a workflow with a `workflow_dispatch` trigger on a branch, with inputs |
| `github_workflow_rerun` | write + option | Re-run the failed jobs (default) or all jobs of a finished run |
| `github_workflow_stop` | write + option | Cancel a queued or running run |
| `github_repo_create` | write + option | Create a repository for the token's user or an organisation (`owner`); private and with a README commit on `main` by default (`private=false`, `autoInit=false`); refused when the name exists |

A new project: `github_repo_create` → `github_files_put` on a branch (or on `main` with the default-branch option) →
`github_pull_create`.

A typical change: `github_branch_create` → `github_files_put` (or `github_file_put` per file) → `github_pull_create`
→ review (`github_review_request`, `github_pull_review`) → a person merges on GitHub, or, with the merge option,
read the head sha with `github_pull` and call `github_pull_merge`.

## Details

- Only `https://api.github.com` is reached, with `X-GitHub-Api-Version: 2026-03-10` and a generic User-Agent.
- Code search is limited by GitHub to 10 requests a minute; other searches to 30.
- Rate limits and throttling (429) are retried honouring `Retry-After`; a 403 rate-limit answer is reported as is.
- Audit entries look like `{"tool":"github_file_put","service":"github","target":"octo/site@docs:notes/a.md","summary":"created file, commit 1a2b3c4"}`.
