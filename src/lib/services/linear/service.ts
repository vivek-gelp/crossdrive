/**
 * Linear (BETA): one label per Linear workspace. Token auth: a personal API key (lin_api_…), sent bare in the
 * Authorization header, checked with the viewer + organization query. Linear's API is GraphQL over POST at
 * api.linear.app/graphql: declared in readOnlyPosts, so read tools, plan() and verify may send query operations only;
 * mutations go through the write client. See docs/services/linear.md.
 */
import { defineService } from "../types";
import { gql, GRAPHQL_PATH, LINEAR_API } from "./api";
import { LINEAR_READ_TOOLS } from "./tools-read";
import { LINEAR_WRITE_TOOLS } from "./tools-write";

const VERIFY = `query CrossdriveVerify { viewer { id name email } organization { id name urlKey } }`;

export const linear = defineService({
  id: "linear",
  name: "Linear",
  category: "Work tools",
  blurb: "Read teams, projects, cycles, issues and comments in each Linear workspace; create and update issues, comment and post project updates.",
  beta: true,
  auth: {
    kind: "token",
    fields: [
      {
        name: "apiKey",
        label: "Personal API key",
        secret: true,
        placeholder: "lin_api_…",
        pattern: /^lin_api_[A-Za-z0-9]{20,100}$/,
        patternHint: "a Linear personal API key starts with lin_api_.",
        help: "One key per workspace: create it while signed in to the workspace this label is for.",
      },
    ],
    createUrl: "https://linear.app/settings/account/security",
    steps: [
      "Open Linear in the workspace this label is for, then Settings, Account, Security & access (direct link above).",
      "Under Personal API keys, press New key and give it a name such as Crossdrive.",
      "Permissions: pick Only select permissions and tick the ones below (Read for read only). Team access: All teams, or only the teams the AI should see.",
      "Create, copy the key (lin_api_…, shown once) and paste it here. If members cannot create keys, an admin turns on Settings, Administration, API, Member API keys.",
    ],
    readPermissions: ["Read"],
    writePermissions: ["Read and Write (or Read, Create issues and Create comments if you only want new issues and comments; updates and project updates need Write)"],
    headers: (c) => ({ Authorization: c.secrets.apiKey ?? "" }),
  },
  apiBase: LINEAR_API,
  apiHosts: ["api.linear.app"],
  readOnlyPosts: [{ path: GRAPHQL_PATH, graphql: true }],
  defaultHeaders: { Accept: "application/json" },
  async verify(api) {
    const d = await gql<{ viewer?: { name?: string; email?: string }; organization?: { name?: string; urlKey?: string } }>(api, VERIFY);
    const who = d.viewer?.email || d.viewer?.name;
    if (!who) throw new Error("Linear returned no user for this key");
    const org = d.organization;
    return { identity: who, ...(org?.name ? { detail: `${org.name}${org.urlKey ? ` (linear.app/${org.urlKey})` : ""}` } : {}) };
  },
  levels: {
    read: "Reads teams, workflow states, labels, projects, cycles, initiatives, users, issues and comments.",
    write: "Also creates and updates issues (never to Canceled), comments and posts project updates. Never deletes or archives anything, and never touches settings, workflows, labels or members.",
  },
  instructions:
    "Teams are addressed by key (ENG), issues by identifier (ENG-123). linear_teams lists each team's workflow states and labels; names given to the write tools (state, assignee, labels, project, cycle) are resolved and checked before anything changes. Prefer small limits: Linear meters API use per hour.",
  docs: "services/linear.md",
  tools: [...LINEAR_READ_TOOLS, ...LINEAR_WRITE_TOOLS],
});
