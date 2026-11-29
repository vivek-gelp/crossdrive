/**
 * Postiz (BETA): the owner's own self-hosted Postiz (open-source social scheduler), one label per Postiz organisation.
 * Crossdrive sits in front of it: the AI prepares posts, the owner approves them on /outbox, and only then does
 * Crossdrive hand them to Postiz, which does the timing, media and platform publishing. Crossdrive talks to Postiz's
 * public HTTP API only (no Postiz code). Token auth: the Postiz address, which becomes the label's ONLY allowed API
 * host, and an API key (Settings, Developers in Postiz), sent as the raw Authorization header. See
 * docs/services/postiz.md and the deploy kit in deploy/postiz/.
 */
import { defineService } from "../types";
import { ADDRESS_FIELD_RE, call, POSTIZ, postizBase, postizHost, PostizError } from "./api";
import { POSTIZ_READ_TOOLS } from "./tools-read";
import { POSTIZ_WRITE_TOOLS } from "./tools-write";

export const postiz = defineService({
  id: "postiz",
  name: POSTIZ,
  category: "Social & messaging",
  blurb: "Your self-hosted Postiz behind Crossdrive: prepare and cross-post to LinkedIn, Instagram, X and more; Postiz publishes on schedule after your approval.",
  beta: true,
  auth: {
    kind: "token",
    fields: [
      {
        name: "address",
        label: "Postiz address",
        secret: false,
        placeholder: "social.example.com",
        pattern: ADDRESS_FIELD_RE,
        patternHint: "the https host name you open Postiz on, such as social.example.com (no IP address, no http://).",
        help: "The address you open Postiz on. A full https URL is fine; only the host is kept, and it is the only host this label may reach.",
        inputType: "text",
      },
      {
        name: "apiKey",
        label: "API key",
        secret: true,
        placeholder: "the key from Settings, Developers",
        pattern: /^[A-Za-z0-9_.-]{16,256}$/,
        patternHint: "paste the whole key Postiz shows under Settings, Developers, without spaces.",
        help: "A key belongs to one Postiz organisation. One label per organisation.",
      },
    ],
    createUrl: "https://docs.postiz.com/general/settings/developers",
    steps: [
      "Run Postiz on your own server with https (Crossdrive's deploy kit: deploy/postiz/README.md in the Crossdrive repository).",
      "In Postiz, open the organisation you want (one organisation per company where you can; otherwise one organisation with a customer per company), then Settings, Developers.",
      "Copy the API key (Postiz shows one key per organisation; rotate it there if it leaks).",
      "Paste the Postiz address and the key here. The label starts at Read only; choose Ask me first to let the AI prepare posts for your approval.",
    ],
    readPermissions: ["The organisation's API key (Postiz keys have no scopes: Crossdrive's level decides what the AI may do)"],
    writePermissions: ["The same key; then set the label to Ask me first (recommended) or Can act directly on /connect"],
    headers: (c) => ({ Authorization: c.secrets.apiKey ?? "" }),
  },
  apiBase: (config) => postizBase(config),
  apiHosts: (config) => [postizHost(config)],
  defaultHeaders: { Accept: "application/json" },
  async verify(api, creds) {
    const host = postizHost(creds.config);
    try {
      const me = await call<{ organization?: { id?: unknown; name?: unknown } }>(api, "GET", "me");
      const org = me?.organization;
      if (org && typeof org.id === "string") {
        const name = typeof org.name === "string" && org.name ? org.name : `organisation ${org.id}`;
        return { identity: name, detail: `Postiz at ${host}`, config: { organizationId: org.id.slice(0, 64) } };
      }
    } catch (e) {
      // Older Postiz versions have no /me; fall back to /is-connected. Anything but a missing route is a real failure.
      if (!(e instanceof PostizError && e.status === 404)) throw e;
    }
    const r = await call<{ connected?: unknown }>(api, "GET", "is-connected");
    if (r?.connected !== true) throw new Error("Postiz says this API key is not connected.");
    return { identity: host, detail: `Postiz at ${host} (this Postiz version does not name the organisation)` };
  },
  levels: {
    read: "Reads the organisation's channels, customers, posts with their state, errors and public URLs, posting rules, free slots, media and analytics.",
    approve: "The AI prepares scheduled posts, drafts and media imports; nothing reaches Postiz until you approve it on the Outbox page. A post whose time has passed by then is refused.",
    write: "Schedules posts, creates drafts, schedules and unschedules drafts and imports media in Postiz directly. Never publishes immediately, never deletes posts, channels or media and never connects channels.",
  },
  defaultRaiseTo: "approve",
  instructions:
    "One label per Postiz organisation (often one per company; otherwise Postiz customers separate the companies, see postiz_customers). Start with postiz_channels and postiz_channel_rules for each platform. postiz_post_schedule cross-posts to several channels in one call with per-channel text, at a time at least 5 minutes ahead or when=\"next_slot\"; Postiz publishes at that time and nothing is ever published immediately. Write plain text: **bold**, __underline__, # headings and - lists are converted, everything else is sent literally. Media goes into Postiz's library first (postiz_media_import with a URL the user gave). Nothing can be deleted.",
  docs: "services/postiz.md",
  tools: [...POSTIZ_READ_TOOLS, ...POSTIZ_WRITE_TOOLS],
});
