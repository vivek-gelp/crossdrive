# Linear (beta)

Connect each Linear workspace you work in (your company, each client) under its own label with a personal API key.
The AI client can then read teams, workflow states, labels, projects, cycles, initiatives, people, issues and comments
in every workspace through one connector, and, on labels you allow to write, create and update issues, comment and
post project updates.

**Deliberately not possible:** deleting, archiving or trashing anything; moving an issue to a Canceled state; team
or workspace settings; workflow states and label management; members and invitations; webhooks, integrations and
OAuth apps; attachment uploads.

Not yet tested against a live Linear workspace; the tests run against a fake of the GraphQL API.

## Create the key

A personal API key belongs to one user in one workspace. Create a separate key, and a separate label, per workspace.

1. In Linear, switch to the workspace this label is for, then **Settings**, **Account**, **Security & access**
   (direct link: <https://linear.app/settings/account/security>).
2. Under **Personal API keys**, create a new key and name it, e.g. `Crossdrive`.
3. **Permissions**: choose **Only select permissions** and tick the minimum for the level you want. **Team access**:
   all teams, or only the teams the AI should see.

| Level | Key permissions |
|---|---|
| Read only | Read |
| Read and write | Read and Write (or Read, Create issues and Create comments if you only want new issues and comments; updating issues and posting project updates needs Write) |

4. Create, copy the key (`lin_api_…`, shown once) and paste it into the Linear card on `/connect` with a label such
   as `acme`.

If members cannot create keys, a workspace admin turns on **Settings**, **Administration**, **API**, **Member API
keys**.

Crossdrive checks the key with a `viewer` + `organization` query, records the user's e-mail and the workspace name and
URL key, and stores the key encrypted on your server only. The label starts **read only**; press **Read and write** on
its card to allow the write tools. **Replace token…** rotates the key. Disconnecting deletes the stored key; also
revoke it in Linear (Security & access).

The key's own permissions are a second gate: a Read-only key cannot write even on a label set to write.

## How requests are made

Linear's API is GraphQL over `POST https://api.linear.app/graphql`; the key is sent as `Authorization: <key>` (no
`Bearer`). Crossdrive declares that endpoint as reading over POST with GraphQL checking: read tools, dry runs and the
key check may send query operations only, and the server refuses any mutation from them before it leaves. Every
document is a named operation; values you give travel as GraphQL variables, never inside the query text.

## Tools

All tools take `account` (the label). Teams are addressed by key (`ENG`), name or id; issues by identifier (`ENG-123`)
or id. Write tools take `dryRun=true` to preview; names (state, assignee, labels, project, cycle, parent) are resolved
and checked before anything changes.

| Tool | Level | What it does |
|---|---|---|
| `linear_teams` | read | Teams with key, workflow states (name, type), labels and active cycle, plus workspace labels |
| `linear_projects` | read | Projects, recently updated first; by team, status type, name fragment |
| `linear_project` | read | One project by id, slug or name: content, status, health, progress, lead, members, milestones, initiatives, 3 latest updates |
| `linear_cycles` | read | Current and upcoming (or past) cycles per team |
| `linear_issues` | read | Issues by team, assignee (`me`, `none`, e-mail, name), state, state type, label, project, cycle, priority, text, updated since; ordered by update or creation; paged |
| `linear_issue` | read | One issue: description, state, assignee, priority, labels, project, cycle, parent and sub-issues, relations, newest comments |
| `linear_my_issues` | read | Issues assigned to the key's user (open ones unless `includeDone`) |
| `linear_users` | read | People in the workspace (active unless `includeInactive`) |
| `linear_initiatives` | read | Initiatives with status, health, owner, target date, projects |
| `linear_issue_create` | write | Create an issue: team, title, markdown description, state, assignee, priority, labels, project, cycle, parent, due date |
| `linear_issue_update` | write | Change title, description, state by name (never to Canceled), assignee, priority, labels add/remove, project, cycle, due date |
| `linear_comment` | write | Add a markdown comment to an issue |
| `linear_project_update_create` | write | Post a project update with optional health (`on_track`, `at_risk`, `off_track`) |

Audit entries carry the issue identifier and title (or project name) and which fields changed, never descriptions,
comment text or update bodies.

## Limits

- Lists are paged with `limit` and the returned `next` cursor (Linear's `first` / `after`); page sizes are kept modest
  because Linear meters complexity (at most 10,000 points per query) as well as requests (2,500 per hour per user for
  API keys, shared by all the user's keys).
- Throttling (HTTP 429, `RATELIMITED`) is retried honouring `Retry-After`; if it persists the error says how long to
  wait.
- Descriptions and project content are capped at 20,000 characters (`maxChars`), comments at 4,000 each.
- `linear_teams` returns up to 25 states and 50 labels per team; a label beyond that can still be used by name in the
  write tools.
- Errors name the HTTP status and Linear's error code: `AUTHENTICATION_ERROR` means the key was rejected (replace it on
  `/connect`); `FORBIDDEN` means the key lacks a permission or team access.
