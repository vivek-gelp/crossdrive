/**
 * Facebook Pages (BETA): one label per Page. Token auth: a System User access token from the owner's Meta business
 * portfolio (non-expiring, assigned the Page as an asset), or any user/Page token with the same permissions. Standard
 * Access covers Pages the app's business owns or manages, so no App Review or Business Verification is needed for the
 * owner's own Pages. Only graph.facebook.com is reachable; the token goes in the Authorization header. Every write but
 * hiding a comment publishes, so "Ask me first" is suggested. See docs/services/facebook.md.
 */
import { defineService } from "../types";
import { boundPage, FB, pageAccess, pageLabel } from "./api";
import { GRAPH_BASE, GRAPH_HOST, graph, META_TOKEN_RE, NUMERIC_ID } from "./graph";
import { FACEBOOK_READ_TOOLS } from "./tools-read";
import { FACEBOOK_WRITE_TOOLS } from "./tools-write";

export const facebook = defineService({
  id: "facebook",
  name: FB,
  category: "Social & messaging",
  blurb: "Read your Pages' posts, comments and insights; prepare posts, scheduled posts and comment replies that go out after your approval.",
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
        help: "A System User token from Meta Business settings (set it to never expire). One label per Page.",
      },
      {
        name: "pageId",
        label: "Page id",
        secret: false,
        optional: true,
        placeholder: "123456789012345",
        pattern: NUMERIC_ID,
        patternHint: "digits only: the Page id from the Page's About section (Page transparency) or Business settings, Pages.",
        help: "Leave empty when the token sees exactly one Page; required when it sees several.",
      },
    ],
    createUrl: "https://business.facebook.com/latest/settings/system_users",
    steps: [
      "In Meta for Developers (developers.facebook.com, My Apps, Create app) create an app of type Business and connect it to your business portfolio. Leave it in Development mode: for Pages you own, Standard Access is enough and no App Review is needed.",
      "In Meta Business settings (business.facebook.com/settings), Users, System users: Add a system user (role Admin or Employee).",
      "On that system user: Assign assets, Pages, pick the Page, allow full control (or at least Content, Messages and Community activity, Insights). Then Add assets, Apps, pick your app.",
      "Generate token: choose the app, set Token expiration to Never, tick the permissions below for the level you want, Generate. Copy the token now: Meta shows it once.",
      "Paste the token here (and the Page id if the system user has several Pages). The label starts at Read only.",
    ],
    readPermissions: ["pages_show_list", "pages_read_engagement", "pages_read_user_content", "read_insights"],
    writePermissions: ["pages_manage_posts (posts, scheduled posts)", "pages_manage_engagement (replies, likes, hiding comments)"],
    headers: (c) => ({ Authorization: `Bearer ${c.secrets.token ?? ""}` }),
  },
  apiBase: GRAPH_BASE,
  apiHosts: [GRAPH_HOST],
  async verify(api, creds) {
    const page = await boundPage(api, creds.config);
    const access = await pageAccess({ api, config: { ...creds.config, pageId: page.id } });
    const p = await graph<{ id: string; name?: string; category?: string }>(api, FB, page.id, { query: { fields: "id,name,category" }, token: access.token, need: "pages_read_engagement", what: "the Page" });
    const label = pageLabel({ id: page.id, name: p.name ?? access.name });
    // Store the Page found now, so the label stays bound to it even if the token later sees more Pages.
    return { identity: p.name ?? `Page ${page.id}`, detail: `${label}${creds.config.pageId ? "" : ", the only Page this token sees"}${p.category ? `, ${p.category}` : ""}`, config: { pageId: page.id } };
  },
  levels: {
    read: "Reads the Page's details, published and scheduled posts, comments with replies, and Page and post insights.",
    approve: "The AI prepares posts, scheduled posts, changes to scheduled posts, comment replies and likes; nothing goes out until you approve it on the Outbox page. Hiding a comment is queued too.",
    write: "Posts, schedules, replies, likes and hides comments as the Page directly, without asking you. Never deletes posts or comments and never touches ads, roles or Page settings.",
  },
  defaultRaiseTo: "approve",
  instructions:
    "One label per Facebook Page; every facebook_* tool acts only on that Page, as the Page. Post ids look like <pageId>_<postId>; comment tools need the post id and the comment id. facebook_post_create with schedule creates an unpublished scheduled post the owner can see and cancel in Meta Business Suite. Photos are passed by an https URL that Facebook fetches; use only URLs the user gave. Nothing can be deleted.",
  docs: "services/facebook.md",
  tools: [...FACEBOOK_READ_TOOLS, ...FACEBOOK_WRITE_TOOLS],
});
