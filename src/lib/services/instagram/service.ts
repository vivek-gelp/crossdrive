/**
 * Instagram professional accounts (BETA): one label per Business or Creator account. Token auth with the same kind of
 * token as the facebook service: a non-expiring System User token from the owner's business portfolio with the
 * Instagram account (and its linked Page) assigned. Standard Access covers accounts the business owns or manages, so
 * no App Review is needed. Only graph.facebook.com (Instagram API with Facebook Login) is reachable; the token goes in
 * the Authorization header. Every write but hiding a comment publishes. See docs/services/instagram.md.
 */
import { GRAPH_BASE, GRAPH_HOST, META_TOKEN_RE, NUMERIC_ID } from "../facebook/graph";
import { defineService } from "../types";
import { IG, igAccount, igLabel } from "./api";
import { INSTAGRAM_READ_TOOLS } from "./tools-read";
import { INSTAGRAM_WRITE_TOOLS } from "./tools-write";

export const instagram = defineService({
  id: "instagram",
  name: "Instagram",
  category: "Social & messaging",
  blurb: "Read your business accounts' posts, comments and insights; prepare photos, carousels, reels and replies that go out after your approval.",
  beta: true,
  auth: {
    kind: "token",
    fields: [
      {
        name: "token",
        label: "Access token",
        secret: true,
        placeholder: "EAA…",
        pattern: META_TOKEN_RE,
        patternHint: "the long token Meta shows once after Generate token (letters and digits, usually starting with EAA).",
        help: "A System User token from Meta Business settings (set it to never expire). One label per Instagram account.",
      },
      {
        name: "igUserId",
        label: "Instagram account id",
        secret: false,
        optional: true,
        placeholder: "17841400000000000",
        pattern: NUMERIC_ID,
        patternHint: "digits only: the Instagram account id shown in Business settings, Accounts, Instagram accounts.",
        help: "Leave empty when the token reaches exactly one Instagram account; required when it reaches several.",
      },
    ],
    createUrl: "https://business.facebook.com/latest/settings/system_users",
    steps: [
      "Make sure the Instagram account is a professional (Business or Creator) account linked to a Facebook Page, and that both are in your business portfolio (Business settings, Accounts, Instagram accounts and Pages).",
      "In Meta for Developers (developers.facebook.com, My Apps, Create app) create an app of type Business connected to that portfolio. Leave it in Development mode: for accounts you own, Standard Access is enough and no App Review is needed.",
      "In Business settings, Users, System users: add a system user, then Assign assets: the Instagram account and its Page (full control, or at least content, community activity and insights), and Add assets, Apps: your app.",
      "Generate token: choose the app, Token expiration Never, tick the permissions below for the level you want, Generate. Copy the token now: Meta shows it once.",
      "Paste it here (and the Instagram account id if the system user reaches several). The label starts at Read only.",
    ],
    readPermissions: ["instagram_basic", "instagram_manage_comments", "instagram_manage_insights", "pages_show_list", "pages_read_engagement", "ads_read (Meta asks for it when the Page is in a business portfolio)"],
    writePermissions: ["instagram_content_publish (photos, carousels, reels)", "instagram_manage_comments (replies, hiding; already in read)"],
    headers: (c) => ({ Authorization: `Bearer ${c.secrets.token ?? ""}` }),
  },
  apiBase: GRAPH_BASE,
  apiHosts: [GRAPH_HOST],
  async verify(api, creds) {
    const a = await igAccount(api, creds.config, "id,username,name");
    // Store the account found now, so the label stays bound to it even if the token later reaches more accounts.
    return { identity: a.username ? `@${a.username}` : `Instagram ${a.id}`, detail: `${igLabel(a)}${a.name ? `, ${a.name}` : ""}${creds.config.igUserId ? "" : ", the only Instagram account this token reaches"}`, config: { igUserId: a.id } };
  },
  levels: {
    read: "Reads the account's details, posts and reels, comments with replies, account and media insights, current stories and media it is tagged in.",
    approve: "The AI prepares photos, carousels, reels and comment replies; nothing is published until you approve it on the Outbox page (Instagram has no drafts or scheduling through the API, so the outbox is the draft). Hiding a comment is queued too.",
    write: "Publishes, replies and hides comments as the account directly, without asking you. Never deletes media or comments and never touches DMs, ads or settings.",
  },
  defaultRaiseTo: "approve",
  instructions: `One label per ${IG} professional account; every instagram_* tool acts only on that account. Instagram posts need media: photos (JPEG), carousels and reels are published from public https URLs that Meta downloads; use only URLs the user gave. If a publish result says "still processing", call instagram_media_publish_finish later with the ids it gives. No text-only posts, no scheduling, nothing can be deleted.`,
  docs: "services/instagram.md",
  tools: [...INSTAGRAM_READ_TOOLS, ...INSTAGRAM_WRITE_TOOLS],
});
