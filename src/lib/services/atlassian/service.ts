/**
 * Jira & Confluence (BETA): Atlassian Cloud, one label per site. Token auth: the account e-mail and a classic API
 * token (id.atlassian.com, Security, API tokens) as HTTP Basic on `https://<site>.atlassian.net`, which is the only
 * host a label may reach. Scoped API tokens need the api.atlassian.com gateway and are not supported yet.
 * See docs/services/atlassian.md.
 */
import type { ServiceApi } from "../http";
import { defineService } from "../types";
import { AtlassianError, get, SITE_FIELD_RE, siteHost } from "./api";
import { ATLASSIAN_READ_TOOLS } from "./tools-read";
import { ATLASSIAN_WRITE_TOOLS } from "./tools-write";

type Obj = Record<string, unknown>;

/** true when the product answers, false when it is missing (404) or closed to this account (403). Other errors throw. */
async function probe(api: ServiceApi, path: string, query: Record<string, string | number>): Promise<boolean> {
  try {
    await get(api, path, query);
    return true;
  } catch (e) {
    if (e instanceof AtlassianError && (e.status === 404 || e.status === 403)) return false;
    throw e;
  }
}

export const atlassian = defineService({
  id: "atlassian",
  name: "Jira & Confluence",
  category: "Work tools",
  blurb: "Search and read Jira issues and Confluence pages on an Atlassian Cloud site; draft issues, comments, transitions and pages.",
  beta: true,
  auth: {
    kind: "token",
    fields: [
      {
        name: "site",
        label: "Atlassian site",
        secret: false,
        placeholder: "acme.atlassian.net",
        pattern: SITE_FIELD_RE,
        patternHint: "the site's address, e.g. acme.atlassian.net (Atlassian Cloud only).",
        help: "The address you open Jira or Confluence on. A full URL is fine; only the host is kept.",
        inputType: "text",
      },
      {
        name: "email",
        label: "Atlassian account e-mail",
        secret: false,
        placeholder: "you@company.com",
        pattern: /^[^\s@]{1,64}@[^\s@]{1,255}\.[^\s@]{2,63}$/,
        patternHint: "the e-mail you sign in to Atlassian with.",
        help: "The account that created the token. Crossdrive acts as this person.",
        inputType: "email",
      },
      {
        name: "token",
        label: "API token",
        secret: true,
        placeholder: "ATATT…",
        pattern: /^[A-Za-z0-9_=+/.-]{16,512}$/,
        patternHint: "paste the whole token Atlassian showed you, without spaces.",
        help: "Use Create API token (not the one with scopes).",
      },
    ],
    createUrl: "https://id.atlassian.com/manage-profile/security/api-tokens",
    steps: [
      "Sign in to Atlassian as the person Crossdrive should act as, open id.atlassian.com, Security, Create and manage API tokens.",
      "Press Create API token (not Create API token with scopes), name it Crossdrive, pick an expiry, Create, and copy it.",
      "Paste the site address (acme.atlassian.net), that account's e-mail and the token here.",
      "A token can do whatever its account can: for read only, use an account with view access only, or keep the label read only.",
    ],
    readPermissions: ["Jira: Browse projects in the projects to read", "Confluence: View in the spaces to read", "(API tokens have no scopes of their own; the account's permissions apply)"],
    writePermissions: ["Jira: Create issues, Edit issues, Add comments, Transition issues, Assign issues", "Confluence: Add page and Add comment in the spaces to write", "Then set the label to Read and write on /connect"],
    headers: (c) => ({ Authorization: `Basic ${Buffer.from(`${c.config.email ?? ""}:${c.secrets.token ?? ""}`).toString("base64")}` }),
  },
  apiBase: (config) => `https://${siteHost(config)}`,
  apiHosts: (config) => [siteHost(config)],
  defaultHeaders: { Accept: "application/json" },
  async verify(api, creds) {
    const host = siteHost(creds.config);
    let me: Obj | undefined;
    try {
      me = await get(api, "/rest/api/3/myself");
    } catch (e) {
      if (!(e instanceof AtlassianError) || e.status !== 404) throw e;
    }
    const jira = me ? await probe(api, "/rest/api/3/project/search", { maxResults: 1 }) : false;
    const confluence = await probe(api, "/wiki/api/v2/spaces", { limit: 1 });
    if (!jira && !confluence) throw new Error(`neither Jira nor Confluence answered on ${host} for this account`);
    const who: Obj = me ?? (await get(api, "/wiki/rest/api/user/current"));
    const products = [jira ? "Jira" : "", confluence ? "Confluence" : ""].filter(Boolean);
    const name = String(who.displayName ?? who.publicName ?? "");
    return {
      identity: String(who.emailAddress ?? who.email ?? creds.config.email ?? who.accountId ?? ""),
      detail: `${host} · ${products.join(" and ")}${name ? ` · ${name}` : ""}`,
      scopes: products.map((p) => p.toLowerCase()),
    };
  },
  levels: {
    read: "Searches and reads Jira issues, projects and people, and Confluence spaces, pages and comments.",
    write: "Also creates and edits issues, comments on them and moves them through the workflow, and creates and updates Confluence pages and comments. Never deletes anything.",
  },
  instructions:
    "Each label is one Atlassian site (Jira and/or Confluence). Jira: find issues with atlassian_jira_search (JQL, always restricted, e.g. by project) and read one with atlassian_jira_issue, which lists its available transitions; assignees are accountIds from atlassian_jira_users. Confluence: atlassian_confluence_search (CQL) or atlassian_confluence_spaces, then atlassian_confluence_page, whose version number atlassian_confluence_page_update needs. Bodies are written as plain markdown-ish text.",
  docs: "services/atlassian.md",
  tools: [...ATLASSIAN_READ_TOOLS, ...ATLASSIAN_WRITE_TOOLS],
});
