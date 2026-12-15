# Notion (beta)

Connect each Notion workspace you use (work, personal, each business, each client) under its own label. Every label
is one workspace, so the AI client can work in several at once (`account: "work"`, `account: "client-a"`) without
anyone switching workspaces. The AI client can search and read the pages and databases the label can see, query
databases, read comments and the member list, and, on labels you allow to write, create pages and database rows, add
text to pages, update properties, comment, and move pages to Notion's trash and back.

There are three ways to connect a workspace; mix them freely, one per label:

| Way | Who can use it | What the label sees | Lasts |
|---|---|---|---|
| [Integration secret](#create-the-integration) | Workspace owners | Only pages shared with the integration | Until you revoke it |
| [Personal access token](#personal-access-token) | Owners; on Plus also members (not guests) | Everything you can see in that workspace | 7 days to 1 year, as you choose |
| [Sign in with Notion](#sign-in-with-notion) | Anyone who belongs to the workspace, once this server has a public connection | The pages you pick on Notion's screen | Renews itself |

Whichever way, a new label starts **read only**, and the level on its card is what limits the AI client: a personal
access token can do anything you can do in Notion, but a read-only label still only reads.

**Deliberately not possible:** deleting anything permanently, editing or removing existing blocks, uploading files,
changing database schemas (including adding select options), sharing and permissions, workspace settings.
Trash is Notion's own trash: pages stay restorable there for 30 days.

Not yet tested against a live Notion workspace; the tests run against a fake of the REST API, including a strict
fake of Notion's OAuth token endpoint.

## Create the integration

1. Open Notion's Developer portal, <https://app.notion.com/developers/connections> (formerly
   notion.so/profile/integrations), and press **New connection** (older screens say **New integration**).
2. Name it (e.g. `Crossdrive`), pick the workspace, choose an internal connection with an **API token**, and create it.
3. On its **Configuration** tab tick only the capabilities for the level you want, save, then copy the token (the
   **Internal integration secret**, `ntn_…`).

| Level | Capabilities |
|---|---|
| Read only | Read content; Read comments (for `notion_comments`); User information without email addresses (for `notion_users` and people's names) |
| Read and write | the above, plus Insert content (new pages, rows, text), Update content (properties, trash, restore), Insert comments |

4. **Share pages with the integration. A new integration sees nothing.** In Notion open each page or database it
   should reach, press **•••** (top right), **Connections**, **+ Add connection**, and pick the integration. Sharing a
   page shares everything below it, so sharing a few top-level pages is usually enough. The integration's **Content
   access** tab in the Developer portal does the same in one place.
5. Paste the secret into the Notion card on `/connect` with a label such as `work` or `client-a`.

Crossdrive checks the secret with `GET /v1/users/me` and records the integration's name and the workspace name. The
label starts **read only**; press **Can act directly** (or **Ask me first**) on its card to allow the write tools. **Replace token…** rotates
the secret. Disconnecting deletes the stored secret; Notion has no call that revokes an internal secret, so also
delete or rotate it in the Developer portal.

The integration's capabilities are a second gate: without Update content a label set to write still cannot change
pages.

**"Not found" usually means "not shared".** Notion answers 404 for pages and databases the integration was not given,
so the tools say so and repeat the sharing steps.

## Personal access token

For a workspace you belong to but do not own (a client's), or when sharing pages one by one is too much work.

1. In that workspace open Notion's Developer portal (<https://app.notion.com/developers/connections>), **Personal
   access tokens**, and create one. Pick how long it lasts (7 days to 1 year; a year is the default).
2. Paste it into the Notion card's **Integration secret or personal access token** field with a label such as
   `client-a`.

The token acts as you: it sees every page you can see in that workspace, with no sharing step. On the Free and
Business plans only workspace owners can create one; on Plus every member can; guests cannot. Notion does not offer
the member list (`notion_users`) to personal access tokens. When the token expires, the label's checks turn red:
create a new token and use **Replace token…** on the card.

## Sign in with Notion

Lets you connect any workspace you belong to, owner or not, by signing in on Notion's own screen and picking the
workspace and pages there. It needs a public connection, set up once per server:

1. In Notion's Developer portal create a **public connection** (OAuth) that can be added to **any workspace**, named
   for example `Crossdrive`, with the capabilities in the table above.
2. Add the redirect URI `<CROSSDRIVE_BASE_URL>/connect/service/notion/callback`.
3. Copy its OAuth client id and secret into `CROSSDRIVE_NOTION_CLIENT_ID` and `CROSSDRIVE_NOTION_CLIENT_SECRET`
   (legacy `VAULT_` names work too) and redeploy.

The Notion card then shows **Sign in with Notion** above the token form. For each workspace: enter a label, press the
button, choose the workspace at the top of Notion's screen and the pages to share, and allow. Crossdrive stores the
refresh token encrypted, records the workspace name and id, and renews the access token itself (Notion issues a new
refresh token each time; Crossdrive saves it at once). **Reconnect** on the card signs in again (pick
the same workspace on Notion's screen); **Use a token instead…** switches the label to a pasted token, and a token label
can switch to the sign-in the same way. Disconnecting, or switching to a token, ends the sign-in at Notion
(`POST /v1/oauth/revoke`); if that call fails, remove the connection under **Settings, Connections** in that workspace.
Older public connections issue a non-expiring access token and no refresh token; Crossdrive keeps that token instead.

### Changing how a label connects

A label stays tied to its workspace. If a reconnect or a new token reaches a different workspace, Crossdrive refuses
it and changes nothing; connect that workspace under its own label. If the new credential may reach more than the old
one (switching between sign-in, integration secret and personal access token, a different Notion identity, or a token
whose workspace Notion does not report), the label goes back to **Read only** and `/connect` says so. Renewing a
personal access token therefore also resets the level; set it again on the card.

Notion's documents disagree on whether a public connection must pass Notion's review before people outside your own
workspace can use it. If the sign-in screen refuses another workspace, use a personal access token there.

## Tools

All tools take `account` (the label). Pages, databases and blocks are addressed by id; a Notion link works too. Write
tools take `dryRun=true` to preview.

| Tool | Level | What it does |
|---|---|---|
| `notion_search` | read | Pages and databases shared with the integration, by title; `type=page` or `database`; newest first without `query` |
| `notion_page` | read | One page: title, parent, link, times, trash state, properties as simple values |
| `notion_page_content` | read | A page's blocks as markdown-ish text (headings, lists, to-dos, toggles, code, quotes, callouts, tables, links; child pages and databases as references); `maxDepth` (≤ 6) and `maxBlocks` (≤ 1000) caps with `truncated` |
| `notion_database` | read | A database's data sources: property names, types, select/multi-select/status options |
| `notion_query` | read | Rows of a database with simple values; `where` quick filter, or Notion `filter` / `sorts` JSON (property names checked) |
| `notion_comments` | read | Open comments on a page with discussion ids |
| `notion_users` | read | Workspace members and bots (ids for people properties); not available to personal access tokens |
| `notion_page_create` | write | A page under a page, or a row in a database (properties checked against the schema); body from markdown-ish text (≤ 100 blocks) |
| `notion_blocks_append` | write | Add markdown-ish text at the end or start of a page (≤ 100 blocks per call); existing blocks are untouched |
| `notion_page_update` | write | Change a page's title or a row's properties: text, numbers, selects, status, dates, people, checkboxes, links, relations |
| `notion_comment` | write | Comment on a page or reply in a discussion |
| `notion_page_trash` | write (destructive) | Move a page and its sub-pages to Notion's trash. Restore: **Trash** in Notion's sidebar within 30 days, or `notion_page_restore` |
| `notion_page_restore` | write | Take a page out of the trash |

Property values are simple JSON: `"text"`, `3`, `true`, `"Option"` for select and status (must be an existing
option), `["A","B"]` for multi-select, `"2026-12-01"` or `{"start","end"}` for dates, user ids for people, page ids for
relations, `null` to clear. Formula, rollup, files, button and other computed properties are read only.

Markdown-ish text: `#`–`###` headings, paragraphs separated by blank lines, `-`/`*` bullets, `1.` numbers, `- [ ]` /
`- [x]` to-dos (indented items nest one level), `>` quotes, fenced code, `---`, and inline `**bold**`, `_italic_`,
`~~strike~~`, `` `code` ``, `[text](https://link)`.

## Details

- Only `https://api.notion.com/v1` is reached, with `Notion-Version: 2026-03-11` and a generic User-Agent. The
  sign-in's token calls (`POST /v1/oauth/token`, JSON body, HTTP Basic client authentication) go to the same host. In this
  version databases contain data sources: schemas and queries belong to the data source, and search lists databases as
  data sources. `notion_database`, `notion_query` and `notion_page_create` accept either id.
- Read over POST (declared read-only): `POST /v1/search` and `POST /v1/data_sources/{id}/query`. No other POST is
  allowed for read tools and dry runs.
- Pagination: `limit` (≤ 100) and `cursor` (Notion's `start_cursor`); results carry `hasMore` and `nextCursor`.
- Notion allows about 3 requests a second per integration; 429 answers and 529 "overloaded" are retried honouring
  `Retry-After` (up to 20 seconds).
- Limits: 2,000 characters per rich-text piece (longer text is split), 100 blocks per create or append call.
- Page updates send only `properties`; Crossdrive never sends `erase_content` or templates.
- Audit entries carry the page id and title, never content: `{"tool":"notion_page_trash","service":"notion","target":"page 1111… \"Team home\"","summary":"moved to Notion's trash (restorable for 30 days)"}`.
