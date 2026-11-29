/**
 * HubSpot (BETA): one label per HubSpot account (portal). Token auth: a service key (HubSpot's replacement for
 * private apps) or an existing legacy private app token, sent as a bearer token to api.hubapi.com only. CRM search is
 * HTTP POST but reads, so the search endpoints of the supported object types are declared in `readOnlyPosts`.
 * See docs/services/hubspot.md.
 */
import { ServiceHttpError } from "../http";
import { defineService } from "../types";
import { API_VERSION, hs, HUBSPOT_API, isNotFound, SEARCH_PATH_RE } from "./api";
import { HUBSPOT_READ_TOOLS } from "./tools-read";
import { HUBSPOT_WRITE_TOOLS } from "./tools-write";

interface AccountDetails {
  portalId?: number;
  accountType?: string;
  uiDomain?: string;
  dataHostingLocation?: string;
  timeZone?: string;
  companyCurrency?: string;
}

export const hubspot = defineService({
  id: "hubspot",
  name: "HubSpot",
  category: "Work tools",
  blurb: "Read contacts, companies, deals, tickets, pipelines and activity; create and update records, add notes and tasks.",
  beta: true,
  auth: {
    kind: "token",
    fields: [
      {
        name: "token",
        label: "Service key (or legacy private app token)",
        secret: true,
        placeholder: "pat-na1-…",
        pattern: /^[A-Za-z0-9][A-Za-z0-9._~+/=-]{19,511}$/,
        patternHint: "paste the whole key without spaces; it usually starts with pat- (e.g. pat-na1-…).",
        help: "One key per HubSpot account. Give it only the scopes listed for the level you want.",
      },
    ],
    createUrl: "https://developers.hubspot.com/docs/apps/developer-platform/build-apps/authentication/account-service-keys",
    steps: [
      "Sign in to the HubSpot account you want to connect as a super admin (or a user with Developer tools access).",
      "Open Development, Keys, Service keys (also reachable as Settings, Integrations, Service keys) and click Create service key.",
      "Name it (e.g. Crossdrive), click Add new scope, tick the scopes below, click Update, then Create and confirm.",
      "Copy the key (pat-…) and paste it here. An existing legacy private app token (Development, Legacy apps, the app, Auth, Show token) works too.",
    ],
    readPermissions: [
      "crm.objects.contacts.read",
      "crm.objects.companies.read",
      "crm.objects.deals.read",
      "crm.objects.tickets.read",
      "crm.objects.owners.read",
      "crm.schemas.contacts.read, crm.schemas.companies.read, crm.schemas.deals.read, crm.schemas.tickets.read (properties)",
      "crm.objects.notes.read, crm.objects.calls.read, crm.objects.meetings.read, crm.objects.tasks.read, crm.objects.emails.read (activity)",
    ],
    writePermissions: ["crm.objects.contacts.write", "crm.objects.companies.write", "crm.objects.deals.write", "crm.objects.tickets.write", "crm.objects.notes.write", "crm.objects.tasks.write"],
    headers: (c) => ({ Authorization: `Bearer ${c.secrets.token ?? ""}` }),
  },
  apiBase: HUBSPOT_API,
  apiHosts: ["api.hubapi.com"],
  readOnlyPosts: [{ path: SEARCH_PATH_RE }],
  defaultHeaders: { Accept: "application/json" },
  async verify(api) {
    try {
      const d = await hs<AccountDetails>(api, "GET", `/account-info/${API_VERSION}/details`);
      if (!d?.portalId) throw new Error("HubSpot returned no portal id for this key");
      const detail = [d.uiDomain, d.dataHostingLocation, d.accountType && d.accountType !== "STANDARD" ? d.accountType.toLowerCase() : undefined].filter(Boolean).join(", ");
      return { identity: `portal ${d.portalId}`, ...(detail ? { detail } : {}) };
    } catch (e) {
      // Some keys cannot read account details; the owners list still proves the key works for the CRM.
      if (!(e instanceof ServiceHttpError && (e.status === 403 || isNotFound(e)))) throw e;
      await hs(api, "GET", `/crm/owners/${API_VERSION}`, { query: { limit: 1 }, need: "crm.objects.owners.read" });
      return { identity: "HubSpot account (portal id not readable with this key)" };
    }
  },
  levels: {
    read: "Reads contacts, companies, deals, tickets, their properties, pipelines, owners and activity (notes, calls, meetings, tasks, e-mail metadata).",
    write: "Also creates contacts, companies, deals and tickets, updates record properties and stages, adds notes and tasks and associates records. Never deletes, archives or merges.",
  },
  instructions:
    "One label is one HubSpot account. Find records with hubspot_records (query, filters, sort; follow nextAfter), read one with hubspot_record. Property names are internal names: look them up with hubspot_properties before filtering or writing; stages and pipelines come from hubspot_pipelines (names or ids are accepted); owners from hubspot_owners.",
  docs: "services/hubspot.md",
  tools: [...HUBSPOT_READ_TOOLS, ...HUBSPOT_WRITE_TOOLS],
});
