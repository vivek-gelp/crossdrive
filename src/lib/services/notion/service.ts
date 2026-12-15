/**
 * Notion (BETA): one label per workspace, connected one of three ways: an internal integration's secret, a personal
 * access token (both Bearer, pasted), or "Sign in with Notion" (signIn: a public connection's OAuth, for workspaces
 * the owner belongs to without owning them). Checked with GET /v1/users/me, Notion-Version 2026-03-11. Only
 * api.notion.com is reachable. Search and data source queries read over POST and are declared in readOnlyPosts.
 * See docs/services/notion.md.
 */
import { defineService } from "../types";
import { CONNECTIONS_URL, NOTION_API, NOTION_OAUTH_AUTHORIZE, NOTION_OAUTH_REVOKE, NOTION_OAUTH_TOKEN, NOTION_VERSION, SHARE_STEPS, type Obj } from "./api";
import { NOTION_READ_TOOLS } from "./tools-read";
import { NOTION_WRITE_TOOLS } from "./tools-write";

export const notion = defineService({
  id: "notion",
  name: "Notion",
  category: "Work tools",
  blurb: "Search, read and query Notion pages and databases, one workspace per label; create pages and rows, add text, update properties and comment.",
  beta: true,
  auth: {
    kind: "token",
    fields: [
      {
        name: "token",
        label: "Integration secret or personal access token",
        secret: true,
        placeholder: "ntn_…",
        // Integration secrets start ntn_ (older ones secret_); Notion does not document a personal access token's
        // prefix, so any long token without spaces is accepted and /users/me decides.
        pattern: /^[A-Za-z0-9_-]{20,300}$/,
        patternHint: "paste the whole secret or token, without spaces.",
        help: "An integration sees only the pages you share with it (••• menu, Connections, + Add connection). A personal access token sees everything you can see in that workspace; new labels still start read only.",
      },
    ],
    createUrl: CONNECTIONS_URL,
    steps: [
      `Open Notion's Developer portal (${CONNECTIONS_URL}; formerly notion.so/profile/integrations) and press New connection (or New integration).`,
      "Name it (e.g. Crossdrive), pick the workspace, choose an internal connection with an API token, and create it.",
      "On its Configuration tab, tick only the capabilities below, save, then copy the token (the Internal integration secret) and paste it here.",
      `Important: a new integration sees no pages at all. ${SHARE_STEPS} Anything not shared answers "not found".`,
      "One label per workspace: create one integration in each workspace (work, personal, each client) and connect each under its own label.",
      "Not an owner of the workspace (a client's)? Create a personal access token there instead (Developer portal, Personal access tokens; it lasts up to a year). It sees everything you can see and acts as you.",
    ],
    readPermissions: ["Read content", "Read comments (for notion_comments)", "User information without email addresses (for notion_users and names of people)"],
    writePermissions: ["Insert content (create pages and rows, add text)", "Update content (properties, trash and restore)", "Insert comments"],
    headers: (c) => ({ Authorization: `Bearer ${c.secrets.token ?? ""}` }),
  },
  signIn: {
    kind: "oauth",
    authorizeUrl: NOTION_OAUTH_AUTHORIZE,
    tokenUrl: NOTION_OAUTH_TOKEN,
    // Capabilities are set on the connection in Notion's Developer portal, not requested as scopes.
    scopes: [],
    pkce: false,
    clientAuth: "basic",
    tokenBody: "json",
    tokenHeaders: { "Notion-Version": NOTION_VERSION },
    // POST /v1/oauth/revoke takes an access token (JSON body, HTTP Basic, Notion-Version), so disconnect ends the grant.
    revokeUrl: NOTION_OAUTH_REVOKE,
    revokeBody: "json",
    revokeToken: "access",
    // Notion's older public connections issued a non-expiring access token and no refresh token: keep that token.
    allowNoRefreshToken: true,
    authorizeParams: { owner: "user" },
    env: { clientId: "NOTION_CLIENT_ID", clientSecret: "NOTION_CLIENT_SECRET" },
    createUrl: CONNECTIONS_URL,
    steps: [
      `Once per server: in Notion's Developer portal (${CONNECTIONS_URL}) create a public connection (OAuth, any workspace), name it (e.g. Crossdrive) and tick the capabilities below.`,
      "Add the redirect URI shown in the setup guide (this server's address followed by /connect/service/notion/callback).",
      "Copy its OAuth client id and secret into CROSSDRIVE_NOTION_CLIENT_ID and CROSSDRIVE_NOTION_CLIENT_SECRET and redeploy.",
      "Then, per workspace: Sign in with Notion, pick the workspace at the top of Notion's screen and the pages to share, and allow.",
    ],
    readPermissions: ["Read content", "Read comments", "User information without email addresses"],
    writePermissions: ["Insert content", "Update content", "Insert comments"],
    async onConnect(_api, { tokens }): Promise<Record<string, string>> {
      // The token response names the workspace this sign-in reached; kept so each label shows which one it is.
      const id = typeof tokens.workspace_id === "string" ? tokens.workspace_id : "";
      return /^[0-9a-f-]{32,36}$/i.test(id) ? { workspaceId: id } : {};
    },
  },
  // A label is one workspace: a reconnect may not move it to another, and a change of credential resets its level.
  workspaceKey: "workspaceId",
  apiBase: NOTION_API,
  apiHosts: ["api.notion.com"],
  readOnlyPosts: [{ path: "/v1/search" }, { path: /^\/v1\/data_sources\/[0-9a-f-]{32,36}\/query$/ }],
  defaultHeaders: { "Notion-Version": NOTION_VERSION, Accept: "application/json" },
  async verify(api) {
    const me = await api.get<Obj>("/users/me");
    const bot = (me.bot ?? {}) as Obj;
    if (me.object !== "user") throw new Error("Notion returned no user for this secret");
    // An integration or a sign-in answers as its bot (with the workspace); a personal access token may answer as you.
    const config: Record<string, string> = { credentialKind: me.type === "person" ? "person" : "bot" };
    const ws = typeof bot.workspace_id === "string" ? bot.workspace_id : "";
    if (/^[0-9a-f-]{32,36}$/i.test(ws)) config.workspaceId = ws;
    return { identity: String(me.name ?? "Notion integration"), ...(bot.workspace_name ? { detail: String(bot.workspace_name) } : {}), config };
  },
  levels: {
    read: "Searches and reads the pages and databases this label can see (shared with its integration or sign-in, or everything you can see with a personal access token), their comments and the member list.",
    write: "Also creates pages and database rows, adds text to pages, updates properties, comments, and moves pages to Notion's trash (restorable for 30 days). Never deletes permanently, edits existing blocks or changes database schemas. With a personal access token, pages and comments appear as written by you.",
  },
  instructions:
    "Each label is one Notion workspace. A label connected with an integration or Sign in with Notion sees only the pages shared with it (a 404 usually means not shared); one connected with a personal access token sees what its owner sees, and notion_users is not available to it. notion_search finds pages and databases by title; databases are queried by data source id (notion_database shows the schema, notion_query the rows); notion_page_content reads a page as text. notion_page_trash is Notion's restorable trash; notion_page_restore undoes it.",
  docs: "services/notion.md",
  tools: [...NOTION_READ_TOOLS, ...NOTION_WRITE_TOOLS],
});
