/**
 * Notion (BETA): one label per workspace. Token auth with an internal integration's secret (Bearer), checked with
 * GET /v1/users/me, Notion-Version 2026-03-11. Only api.notion.com is reachable. Search and data source queries read
 * over POST and are declared in readOnlyPosts. See docs/services/notion.md.
 */
import { defineService } from "../types";
import { CONNECTIONS_URL, NOTION_API, NOTION_VERSION, SHARE_STEPS, type Obj } from "./api";
import { NOTION_READ_TOOLS } from "./tools-read";
import { NOTION_WRITE_TOOLS } from "./tools-write";

export const notion = defineService({
  id: "notion",
  name: "Notion",
  category: "Work tools",
  blurb: "Search, read and query the pages and databases shared with an integration; create pages and rows, add text, update properties and comment.",
  beta: true,
  auth: {
    kind: "token",
    fields: [
      {
        name: "token",
        label: "Internal integration secret",
        secret: true,
        placeholder: "ntn_…",
        pattern: /^(ntn_|secret_)[A-Za-z0-9]{20,200}$/,
        patternHint: "an integration secret starts with ntn_ (older ones with secret_).",
        help: "Then share pages with the integration in Notion (••• menu, Connections, + Add connection); it sees nothing else.",
      },
    ],
    createUrl: CONNECTIONS_URL,
    steps: [
      `Open Notion's Developer portal (${CONNECTIONS_URL}; formerly notion.so/profile/integrations) and press New connection (or New integration).`,
      "Name it (e.g. Crossdrive), pick the workspace, choose an internal connection with an API token, and create it.",
      "On its Configuration tab, tick only the capabilities below, save, then copy the token (the Internal integration secret) and paste it here.",
      `Important: a new integration sees no pages at all. ${SHARE_STEPS} Anything not shared answers "not found".`,
      "One label per workspace: create one integration in each workspace (work, personal, each client) and connect each under its own label.",
    ],
    readPermissions: ["Read content", "Read comments (for notion_comments)", "User information without email addresses (for notion_users and names of people)"],
    writePermissions: ["Insert content (create pages and rows, add text)", "Update content (properties, trash and restore)", "Insert comments"],
    headers: (c) => ({ Authorization: `Bearer ${c.secrets.token ?? ""}` }),
  },
  apiBase: NOTION_API,
  apiHosts: ["api.notion.com"],
  readOnlyPosts: [{ path: "/v1/search" }, { path: /^\/v1\/data_sources\/[0-9a-f-]{32,36}\/query$/ }],
  defaultHeaders: { "Notion-Version": NOTION_VERSION, Accept: "application/json" },
  async verify(api) {
    const me = await api.get<Obj>("/users/me");
    const bot = (me.bot ?? {}) as Obj;
    if (me.object !== "user") throw new Error("Notion returned no user for this secret");
    return { identity: String(me.name ?? "Notion integration"), ...(bot.workspace_name ? { detail: String(bot.workspace_name) } : {}) };
  },
  levels: {
    read: "Searches and reads the pages and databases shared with the integration, their comments and the member list.",
    write: "Also creates pages and database rows, adds text to pages, updates properties, comments, and moves pages to Notion's trash (restorable). Never deletes permanently, edits existing blocks or changes database schemas.",
  },
  instructions:
    "Each label is one Notion workspace and sees only what was shared with its integration (a 404 usually means not shared). notion_search finds pages and databases by title; databases are queried by data source id (notion_database shows the schema, notion_query the rows); notion_page_content reads a page as text. notion_page_trash is Notion's restorable trash; notion_page_restore undoes it.",
  docs: "services/notion.md",
  tools: [...NOTION_READ_TOOLS, ...NOTION_WRITE_TOOLS],
});
