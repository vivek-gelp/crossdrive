/**
 * Slack (BETA): one label per workspace. Token auth: the User OAuth Token (xoxp-, acts as the person; needed for
 * search and scheduling) or the Bot User OAuth Token (xoxb-, sees only conversations the app was added to) of an
 * internal app the person creates in their workspace, checked with auth.test. Only slack.com is reachable. See
 * docs/services/slack.md.
 */
import { defineService } from "../types";
import { identityFor, SLACK_API, slackGet, tokenKind } from "./api";
import { SLACK_READ_TOOLS } from "./tools-read";
import { SLACK_WRITE_TOOLS } from "./tools-write";

const READ_SCOPES = "channels:read, groups:read, im:read, mpim:read, channels:history, groups:history, im:history, mpim:history, users:read, files:read, pins:read";

export const slack = defineService({
  id: "slack",
  name: "Slack",
  category: "Work tools",
  blurb: "Read channels, DMs, threads, people and files across several workspaces; search; post, schedule and react.",
  beta: true,
  auth: {
    kind: "token",
    fields: [
      {
        name: "token",
        label: "User or bot OAuth token",
        secret: true,
        placeholder: "xoxp-… or xoxb-…",
        pattern: /^xox[pb]-[A-Za-z0-9-]{10,250}$/,
        patternHint: "a User OAuth Token starts with xoxp-, a Bot User OAuth Token with xoxb-.",
        help: "The user token acts as you and can search; the bot token sees only channels the app was invited to.",
      },
    ],
    createUrl: "https://api.slack.com/apps?new_app=1",
    steps: [
      "Open api.slack.com/apps, Create New App, From scratch; name it (e.g. Crossdrive) and pick the workspace.",
      "Open OAuth & Permissions. Under User Token Scopes (to act as you, needed for search and scheduling) or Bot Token Scopes (a separate bot), add the scopes below.",
      "Press Install to Workspace (top of the same page) and allow. Your workspace may need an admin to approve the app.",
      "Copy the User OAuth Token (xoxp-…) or the Bot User OAuth Token (xoxb-…) from that page and paste it here. One label per workspace.",
      "Bot token only: in Slack, invite the app to each channel it should read or post in (/invite @Crossdrive).",
    ],
    readPermissions: [
      `User token: ${READ_SCOPES}, search:read`,
      `Bot token: ${READ_SCOPES}`,
      "Optional, both: users:read.email (show e-mail addresses, look people up by e-mail)",
    ],
    writePermissions: ["User token: also chat:write, reactions:write", "Bot token: also chat:write, reactions:write", "After adding scopes, reinstall the app and paste the token again (Replace token…)"],
    headers: (c) => ({ Authorization: `Bearer ${c.secrets.token ?? ""}` }),
  },
  apiBase: SLACK_API,
  apiHosts: ["slack.com"],
  async verify(api, creds) {
    const kind = tokenKind(creds.secrets.token ?? "");
    if (!kind) throw new Error("not a Slack user (xoxp-) or bot (xoxb-) token");
    const me = await slackGet<{ team?: string; team_id?: string; user?: string; user_id?: string; url?: string }>(api, "auth.test");
    if (!me.user_id || !me.team_id) throw new Error("Slack returned no user or workspace for this token");
    const host = typeof me.url === "string" ? me.url.replace(/^https?:\/\//, "").replace(/\/+$/, "") : "";
    return { identity: identityFor(me.user ?? me.user_id, kind), detail: `${me.team ?? "workspace"} (${me.team_id}${host ? `, ${host}` : ""})`, scopes: [`slack-${kind}`] };
  },
  levels: {
    read: "Reads channels, direct messages, threads, people, pinned items and file details; searches (user token).",
    write: "Also posts messages and thread replies, schedules messages and adds reactions. Never edits or deletes messages, uploads files, or changes channels, members or settings.",
  },
  instructions:
    "One label per Slack workspace. Conversations are addressed by id (C…, G…, D…): slack_conversations lists them, slack_history and slack_thread read them (user names resolved), slack_search needs a user token. Posting refuses @channel/@here/@everyone unless allowBroadcast=true; prefer slack_message_schedule (the person can cancel it in Slack) when unsure.",
  docs: "services/slack.md",
  tools: [...SLACK_READ_TOOLS, ...SLACK_WRITE_TOOLS],
});
