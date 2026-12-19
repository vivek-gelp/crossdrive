/** The home page's service chips and its rotating headline (app/page.tsx), kept together so they list the same services. */
export const HOME_SERVICES: { name: string; state?: string }[] = [
  { name: "Google Drive" },
  { name: "Gmail" },
  { name: "Outlook", state: "beta" },
  { name: "OneDrive", state: "beta" },
  { name: "Dropbox", state: "beta" },
  { name: "Supabase", state: "beta" },
  ...["GitHub", "Slack", "Notion", "Linear", "Jira & Confluence", "HubSpot", "Stripe", "Xero", "QuickBooks"].map((name) => ({ name, state: "beta" })),
  ...["Telegram", "WhatsApp Business", "Facebook Pages", "Instagram", "YouTube", "LinkedIn", "Postiz", "Bluesky", "Mastodon", "Threads"].map((name) => ({ name, state: "beta" })),
];

/** The rotating word of the headline, in this order (kept next to the chips so both list the same services). */
export const HERO_WORDS = [
  "Gmail",
  "Google Drive",
  "Outlook",
  "OneDrive",
  "Dropbox",
  "Slack",
  "GitHub",
  "Notion",
  "Linear",
  "Jira",
  "HubSpot",
  "Stripe",
  "Xero",
  "QuickBooks",
  "Telegram",
  "WhatsApp Business",
  "Instagram",
  "Facebook Pages",
  "YouTube",
  "LinkedIn",
  "Postiz",
  "Bluesky",
  "Mastodon",
  "Threads",
  "Supabase",
];
export const HERO_SENTENCE = `Multiple accounts across ${HERO_WORDS.slice(0, -1).join(", ")} and ${HERO_WORDS[HERO_WORDS.length - 1]}, all connected to any AI of your choice.`;
export const HERO_STATIC = "Gmail, Drive, Outlook, Slack, GitHub and more";
/** Seconds each word stays (the CSS animation reads the count and step from the style attribute). */
export const HERO_STEP = 2;


/** The public site's "See it" section (app/home-view.tsx): files in public/screenshots/, demo data only. */
export const SCREENSHOTS: { src: string; width: number; height: number; alt: string; caption: string }[] = [
  {
    src: "/screenshots/connect.webp",
    width: 1128,
    height: 1180,
    alt: "The Connections page: five connected accounts across Google, GitHub and Slack, two items waiting for approval, health and storage status, and service cards to connect more",
    caption: "Every account in one place, with its health and what is waiting for you.",
  },
  {
    src: "/screenshots/outbox.webp",
    width: 1128,
    height: 1150,
    alt: "The Outbox page: a GitHub issue and a Slack announcement drafted by the AI client, each showing exactly what would be sent, with Approve and send and Reject buttons",
    caption: "Ask me first: posts and changes wait in your outbox until you approve them.",
  },
  {
    src: "/screenshots/accounts.webp",
    width: 1128,
    height: 1060,
    alt: "Two connected Google accounts, work and personal, with per-account switches: files read only or read and edit, mail off, drafts only or can send",
    caption: "Rules per account: read only, drafts only or can send, enforced by the server.",
  },
  {
    src: "/screenshots/setup.webp",
    width: 1128,
    height: 955,
    alt: "The Setup page: a checklist of this deployment's configuration with every required check passing and the Supabase store in use",
    caption: "A setup checklist that checks your own deployment, without showing any secret.",
  },
];
