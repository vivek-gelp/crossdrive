# GitHub (beta)

Connect one or more GitHub identities, each under its own label, with a personal access token. The AI client can then
read repositories, code, issues, pull requests, commits and Actions runs, and, on labels you allow to write, open and
edit issues, comment, create branches, commit files to non-default branches and open draft pull requests.

**Deliberately not possible:** merging pull requests, writing to a repository's default branch, deleting anything
(repositories, branches, files, issues, comments), force-pushes, repository settings, secrets and releases. Changes
reach the default branch only through a pull request that a person reviews and merges on GitHub.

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

4. Generate, copy the token (`github_pat_…`), paste it into the GitHub card on `/connect` with a label such as `code`.

Crossdrive checks the token with `GET /user` and stores it encrypted on your server only. The label starts **read
only**; press **Read and write** on its card to allow the write tools. **Replace token…** on the card rotates it.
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
| `github_issue_create` | write | Open an issue (title, body, labels, assignees) |
| `github_issue_update` | write | Change title, body, labels or state; closing is reversible (`state=open` reopens) |
| `github_comment` | write | Comment on an issue or pull request |
| `github_branch_create` | write | Create a branch from another branch or a commit; never moves an existing branch |
| `github_file_put` | write | Create or update one file (≤ 1 MiB) on a branch that is **not** the default branch; updating needs the file's current `sha` |
| `github_pull_create` | write | Open a pull request, draft by default |

A typical change: `github_branch_create` → `github_file_put` (one call per file) → `github_pull_create` → a person
reviews and merges on GitHub.

## Details

- Only `https://api.github.com` is reached, with `X-GitHub-Api-Version: 2026-03-10` and a generic User-Agent.
- Code search is limited by GitHub to 10 requests a minute; other searches to 30.
- Rate limits and throttling (429) are retried honouring `Retry-After`; a 403 rate-limit answer is reported as is.
- Audit entries look like `{"tool":"github_file_put","service":"github","target":"octo/site@docs:notes/a.md","summary":"created file, commit 1a2b3c4"}`.
