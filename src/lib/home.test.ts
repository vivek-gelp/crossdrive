import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HomeView } from "../../app/home-view";
import { NewsSignupForm } from "../../app/news-signup";
import { DESCRIPTION } from "./brand";
import { HERO_SENTENCE, HERO_WORDS, HOME_SERVICES, SCREENSHOTS } from "./home";

let host = "crossdrive.test";
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ host }),
  cookies: async () => ({ get: () => undefined }),
}));
const { default: Home } = await import("../../app/page");

const html = () => renderToStaticMarkup(createElement(HomeView, { site: false, endpoint: "https://crossdrive.test/api/mcp", news: null }));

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

describe("public site", () => {
  const site = (news = true) =>
    renderToStaticMarkup(createElement(HomeView, { site: true, endpoint: "https://crossdrive.test/api/mcp", news: news ? createElement(NewsSignupForm, { status: null, source: null, ready: true }) : null }));

  afterEach(() => {
    delete process.env.VAULT_PUBLIC_SITE;
    host = "crossdrive.test";
  });

  it("puts the sign-up under the hero, then the screenshots, and hides the instance's own links and endpoint", () => {
    const h = site();
    expect(h).toContain("Self-host it (GitHub)");
    expect(h).toContain('href="#news"');
    expect(h).not.toContain("Set up this instance");
    expect(h).not.toContain('href="/connect"');
    expect(h).not.toContain('href="/setup"');
    expect(h).not.toContain("/api/mcp");
    const news = h.indexOf('id="news"');
    const see = h.indexOf('id="see"');
    expect(h.indexOf("hero-title")).toBeLessThan(news);
    expect(news).toBeLessThan(see);
    expect(see).toBeLessThan(h.indexOf("What your AI can and cannot do"));
    for (const s of SCREENSHOTS) expect(h).toContain(`src="${s.src}"`);
    expect(site(false)).not.toContain('href="#news"');
  });

  it("is chosen by the Host header; the instance's own host keeps the instance page", async () => {
    process.env.VAULT_PUBLIC_SITE = "https://site.crossdrive.test";
    host = "site.crossdrive.test";
    const pub = renderToStaticMarkup(await Home({}));
    expect(pub).toContain("Self-host it (GitHub)");
    expect(pub).not.toContain("/api/mcp");
    host = "crossdrive.test";
    const own = renderToStaticMarkup(await Home({}));
    expect(own).toContain("Set up this instance");
    expect(own).toContain("/api/mcp");
  });

  it("ships screenshots that exist, match their stated size and carry alt text and captions", () => {
    expect(SCREENSHOTS.length).toBeGreaterThanOrEqual(3);
    for (const s of SCREENSHOTS) {
      expect(s.src).toMatch(/^\/screenshots\/[a-z0-9-]+\.webp$/);
      const img = readFileSync(join(__dirname, "..", "..", "public", s.src));
      expect(img.length, s.src).toBeLessThan(260_000);
      // Lossless WebP (RIFF....WEBPVP8L): width-1 and height-1 as two 14-bit fields after the 0x2f signature byte.
      expect(img.toString("latin1", 0, 4) + img.toString("latin1", 8, 16), s.src).toBe("RIFFWEBPVP8L");
      const bits = img.readUInt32LE(21);
      expect([(bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1], s.src).toEqual([s.width, s.height]);
      expect(s.alt.length, s.src).toBeGreaterThan(20);
      expect(s.caption, s.src).toMatch(/^[A-Z]/);
    }
  });
});
