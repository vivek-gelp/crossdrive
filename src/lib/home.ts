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

