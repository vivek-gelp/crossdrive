import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import Home from "../../app/page";
import { DESCRIPTION } from "./brand";
import { HERO_SENTENCE, HERO_WORDS, HOME_SERVICES } from "./home";

const html = () => renderToStaticMarkup(createElement(Home));

describe("home page hero", () => {
  it("gives screen readers and search engines the whole sentence and hides the animation from them", () => {
    const h = html();
    expect(HERO_SENTENCE).toBe(
      "Multiple accounts across Gmail, Google Drive, Outlook, OneDrive, Dropbox, Slack, GitHub, Notion, Linear, Jira, HubSpot, Stripe, Xero, QuickBooks, Telegram, WhatsApp Business, Instagram, Facebook Pages, YouTube, LinkedIn, Postiz, Bluesky, Mastodon, Threads and Supabase, all connected to any AI of your choice.",
    );
    expect(h).toContain(`<span class="visually-hidden">${HERO_SENTENCE}</span>`);
    expect(h).toMatch(/<span aria-hidden="true"><span class="hero-line">Multiple accounts across <span class="rot"/);
    expect(h).toContain('<span class="rot-static">Gmail, Drive, Outlook, Slack, GitHub and more</span>');
    expect(h).toContain("all connected to any AI of your choice.");
    expect(h).toContain("Self-hosted MCP server · Source-available");
    expect(h).toContain("Your AI can read everything and draft anything. It can&#x27;t delete, and it can&#x27;t send unless you allow it.");
    expect(h).toContain("Works with AI clients that support MCP connectors. Tested with Claude.");
    expect(h).not.toContain("One connector for all your accounts");
  });

  it("rotates through every word once per cycle; the CSS keyframes are written for exactly this many words", () => {
    expect(HERO_WORDS).toHaveLength(25);
    const css = readFileSync(join(__dirname, "..", "..", "app", "ui.css"), "utf8");
    // One step = 100% / 25 words = 4%.
    expect(css).toMatch(/@keyframes rot-cycle \{[\s\S]*?4%,\s*100% \{/);
    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\) \{\s*\.rot \{\s*display: none;/);
    const h = html();
    for (const w of HERO_WORDS) expect(h).toContain(`>${w}</span>`);
  });

  it("lists the new social and messaging services as beta chips, and every hero word has a chip", () => {
    for (const n of ["Telegram", "WhatsApp Business", "Facebook Pages", "Instagram", "YouTube"]) expect(HOME_SERVICES).toContainEqual({ name: n, state: "beta" });
    const chips = HOME_SERVICES.map((s) => s.name).join(" ");
    for (const w of HERO_WORDS) expect(chips).toContain(w);
  });

  it("uses the same wording in the site description", () => {
    expect(DESCRIPTION).toMatch(/^Multiple accounts across Gmail, Drive, Outlook, Slack, GitHub, HubSpot and more, all connected to any AI of your choice\./);
  });
});
