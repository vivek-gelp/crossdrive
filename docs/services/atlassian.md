# Jira & Confluence (beta)

Connect one or more Atlassian Cloud sites (`acme.atlassian.net`), each under its own label, with an account e-mail and
an API token. The AI client can then search and read Jira issues, projects and people and Confluence spaces, pages and
comments, and, on labels you allow to write, create and edit issues, comment on them, move them through their
workflow, and create and update Confluence pages and comments.

**Deliberately not possible:** deleting issues, pages, comments or attachments; uploading attachments; bulk changes;
creating projects or spaces or changing their settings; permissions, workflows, users and groups; Jira Service
Management; Jira or Confluence Data Center / Server; Atlassian OAuth 2.0 (3LO) apps.

Not yet tested against live Atlassian sites; the tests run against a fake of the REST APIs.

## Create the API token

An Atlassian API token acts as the person who created it, with everything that person may do on every site they
belong to. Use an account with only the access the AI should have (for read only, an account with view access only
is the safest), and keep the label read only until you need writes.

1. Sign in to Atlassian as that person and open **id.atlassian.com**, **Security**, **Create and manage API tokens**
   (direct link: <https://id.atlassian.com/manage-profile/security/api-tokens>).
2. Press **Create API token** (the classic one, **not** "Create API token with scopes"), name it `Crossdrive`, pick an
   expiry date, **Create**, and copy the token.
3. On `/connect`, open the **Jira & Confluence** card and fill in: a label (e.g. `client-a`), the **site**
   (`acme.atlassian.net`; a full URL such as `https://acme.atlassian.net/jira/your-work` is fine, only the host is
   kept), the **account e-mail** and the **API token**.

API tokens have no scopes of their own; the account's permissions are the second gate:

| Level | What the account needs |
|---|---|
| Read only | Jira: **Browse projects** in the projects to read. Confluence: **View** in the spaces to read |
| Read and write | the above, plus Jira: **Create issues**, **Edit issues**, **Add comments**, **Transition issues**, **Assign issues**; Confluence: **Add page** and **Add comment** in the spaces to write |

Crossdrive checks the credentials with `GET /rest/api/3/myself`, probes Jira (`GET /rest/api/3/project/search`) and
Confluence (`GET /wiki/api/v2/spaces`), and shows which products answered on the account's card (for example
`acme.atlassian.net · Jira and Confluence`). At least one must answer. Tools of a product the site lacks fail with a
404 message saying so. The token is stored encrypted on your server only. The label starts **read only**; press
**Read and write** on its card to allow the write tools. **Replace token…** rotates the token. Disconnecting deletes the
stored token; Atlassian has no call that lets a token revoke itself, so also revoke it on id.atlassian.com.

**Scoped API tokens** ("Create API token with scopes") only work through the `api.atlassian.com/ex/jira/<cloudId>`
gateway, not on the site address; Crossdrive does not support them yet, and a scoped token is rejected with 401.

## Tools

All tools take `account` (the label). Write tools take `dryRun=true` to preview.

| Tool | Level | What it does |
|---|---|---|
| `atlassian_jira_projects` | read | Projects the account can browse; `query` filters by name or key |
| `atlassian_jira_search` | read | Issues by JQL (must be restricted, e.g. `project = ABC`), trimmed fields, `nextPageToken` paging |
| `atlassian_jira_issue` | read | One issue: description as text, status, people, priority, labels, links, sub-tasks, the newest comments and the available transitions |
| `atlassian_jira_users` | read | People by name or e-mail with their `accountId`; with `issueKey` or `project`, only assignable people |
| `atlassian_confluence_spaces` | read | Spaces: id, key, name, type, homepage; `cursor` paging |
| `atlassian_confluence_search` | read | Pages and other content by CQL with excerpts; `cursor` paging |
| `atlassian_confluence_page` | read | One page: body as text (or raw storage XHTML), version number, ancestors; `offset`/`maxChars` paging |
| `atlassian_confluence_children` | read | Direct children of a page |
| `atlassian_confluence_comments` | read | Footer comments of a page as text |
| `atlassian_jira_issue_create` | write | Create an issue (project, type, summary, description, labels, assignee, priority, parent); checked against the project's create screen first |
| `atlassian_jira_issue_update` | write | Change summary, description, labels (set, add, remove), assignee or priority; fields not on the edit screen are refused |
| `atlassian_jira_comment` | write | Comment on an issue |
| `atlassian_jira_transition` | write | Apply an available transition, by id or name |
| `atlassian_confluence_page_create` | write | Create a published page in a space, optionally under a parent; refuses a title already used in the space |
| `atlassian_confluence_page_update` | write | Change a page's title and/or body; needs the current `version` and refuses if the page changed since |
| `atlassian_confluence_comment` | write | Add a footer comment to a page |

Bodies (descriptions, comments, pages) are written as plain text: blank lines separate paragraphs, `# ` starts a
heading, `- ` or `1. ` a list item, ```` ``` ```` fences code, and `**bold**` and `` `code` `` are kept. Jira receives
Atlassian Document Format; Confluence receives storage format with every character escaped, so no HTML, macros or links
are passed through. Replacing a page body drops the old body's formatting, macros and images; Confluence keeps every
version (**Page history**, **Restore this version**). A typical page edit: `atlassian_confluence_page` (note
`version.number`) → `atlassian_confluence_page_update` with that number.

## Details

- Only `https://<site>.atlassian.net` is reached: the host is checked against `^[a-z0-9][a-z0-9-]*\.atlassian\.net$`
  at connect time and is the only host that label's requests may go to. Auth is HTTP Basic `email:token`.
- Endpoints: Jira REST v3 (`/rest/api/3/myself`, `project/search`, `search/jql`, `issue`, `issue/{key}`,
  `issue/{key}/comment`, `issue/{key}/transitions`, `issue/{key}/editmeta`, `issue/{key}/assignee`,
  `issue/createmeta/{project}/issuetypes[/{id}]`, `user/search`, `user/assignable/search`); Confluence REST v2
  (`/wiki/api/v2/spaces`, `spaces/{id}`, `pages`, `pages/{id}`, `pages/{id}/ancestors`, `pages/{id}/direct-children`,
  `pages/{id}/footer-comments`, `footer-comments`) and the v1 CQL search (`/wiki/rest/api/search`).
- Errors name the HTTP status and Atlassian's message: 401 means the e-mail or token was rejected (replace it on
  `/connect`), 403 a missing permission, 404 something missing or invisible to the account. Throttling (429, 503) is
  retried honouring `Retry-After`.
- Audit entries carry the issue key or page id and titles only, e.g.
  `{"tool":"atlassian_jira_comment","service":"atlassian","target":"ABC-1","summary":"commented (comment 10200)"}`.
