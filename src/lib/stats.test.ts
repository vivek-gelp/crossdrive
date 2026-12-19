import { describe, expect, it } from "vitest";
import { config as middlewareConfig } from "../../middleware";
import { OWNER_ROUTE_MATCHER } from "./public-site";
import {
  addDays,
  buildReport,
  CAPS,
  decodeToken,
  encodeToken,
  estimate,
  eventPath,
  foldDay,
  isBot,
  isoWeek,
  isPrefetch,
  emptyRegisters,
  addToken,
  normalizeReferrer,
  normalizeUtm,
  optedOut,
  pageKey,
  parseEventPath,
  parseRange,
  PUBLIC_PAGES,
  visitorToken,
  weekStart,
  type DayAgg,
  type StatsEvent,
} from "./stats";

const CHROME = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const SAFARI_IOS = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1";

describe("public path allowlist", () => {
  it("counts only the public pages", () => {
    expect(pageKey("/")).toBe("home");
    expect(pageKey("/setup")).toBe("setup");
    expect(pageKey("/setup/")).toBe("setup");
    expect(pageKey("/privacy")).toBe("privacy");
    expect(pageKey("/terms")).toBe("terms");
    for (const p of ["/connect", "/connect/login", "/api/mcp", "/api/stats", "/oauth/authorize", "/health", "/.well-known/oauth-authorization-server", "/stats", "/setupx", "/toString", "/__proto__"]) {
      expect(pageKey(p)).toBeNull();
    }
  });

  it("middleware matches the allowlist plus the public-site owner routes, and records only the allowlist", () => {
    expect([...middlewareConfig.matcher].sort()).toEqual([...new Set([...Object.keys(PUBLIC_PAGES), ...OWNER_ROUTE_MATCHER])].sort());
    expect(middlewareConfig.matcher.filter((m) => !m.includes(":")).every((m) => Object.hasOwn(PUBLIC_PAGES, m) || m === "/health")).toBe(true);
  });
});

describe("who is not counted", () => {
  it("flags bots, preview fetchers and scripts but not browsers", () => {
    expect(isBot(CHROME)).toBe(false);
    expect(isBot(SAFARI_IOS)).toBe(false);
    for (const ua of [
      "",
      null,
      "curl/8.5.0",
      "python-requests/2.32",
      "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
      "Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)",
      "facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)",
      "Twitterbot/1.0",
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_10_1) AppleWebKit/600.2.5 (KHTML, like Gecko) Version/8.0.2 Safari/600.2.5 (Applebot/0.1)",
      "Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)",
      "Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)",
      "WhatsApp/2.23.20.0",
      "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/120.0.0.0 Safari/537.36",
      "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.2; +https://openai.com/gptbot)",
      "Mozilla/5.0 (compatible; LinkedInBot/1.0; +http://www.linkedin.com)",
    ]) {
      expect(isBot(ua), String(ua)).toBe(true);
    }
  });

  it("recognises prefetches and opt-outs", () => {
    expect(isPrefetch(new Headers({ "sec-purpose": "prefetch" }))).toBe(true);
    expect(isPrefetch(new Headers({ "sec-purpose": "prefetch;prerender" }))).toBe(true);
    expect(isPrefetch(new Headers({ purpose: "prefetch" }))).toBe(true);
    expect(isPrefetch(new Headers({ "next-router-prefetch": "1" }))).toBe(true);
    expect(isPrefetch(new Headers({ rsc: "1" }))).toBe(false);
    expect(optedOut(new Headers({ dnt: "1" }))).toBe(true);
    expect(optedOut(new Headers({ "sec-gpc": "1" }))).toBe(true);
    expect(optedOut(new Headers({ dnt: "0" }))).toBe(false);
  });
});

describe("referrer and utm normalisation", () => {
  const own = ["crossdrive.example.com"];
  it("keeps the host only", () => {
    expect(normalizeReferrer("https://www.reddit.com/r/mcp/comments/abc?x=1#y", own)).toBe("reddit.com");
    expect(normalizeReferrer("https://news.ycombinator.com:443/item?id=1", own)).toBe("news.ycombinator.com");
    expect(normalizeReferrer("HTTPS://T.CO/abc", own)).toBe("t.co");
  });
  it("direct, same-site and junk", () => {
    expect(normalizeReferrer(null, own)).toBe("direct");
    expect(normalizeReferrer("", own)).toBe("direct");
    expect(normalizeReferrer("https://crossdrive.example.com/setup", own)).toBeNull();
    expect(normalizeReferrer("https://www.crossdrive.example.com/", own)).toBeNull();
    expect(normalizeReferrer("android-app://com.google.android.gm/", own)).toBe("other");
    expect(normalizeReferrer("not a url", own)).toBe("other");
    expect(normalizeReferrer(`https://${"a".repeat(70)}.com/`, own)).toBe("other");
    expect(normalizeReferrer("https://[::1]/", own)).toBe("other");
  });
  it("restricts utm values", () => {
    expect(normalizeUtm("Reddit")).toBe("reddit");
    expect(normalizeUtm(" Launch Week ")).toBe("launch-week");
    expect(normalizeUtm("<script>alert(1)</script>")).toBe("scriptalert1script");
    expect(normalizeUtm("x".repeat(100))).toHaveLength(40);
    expect(normalizeUtm("~/~")).toBeNull();
    expect(normalizeUtm("")).toBeNull();
    expect(normalizeUtm(null)).toBeNull();
  });
});

describe("daily-rotating visitor token", () => {
  const secret = "test-secret-0123456789abcdef";
  it("is stable within a day and rotates the next day", () => {
    const a = visitorToken(secret, "2026-11-29", "203.0.113.7", CHROME);
    expect(visitorToken(secret, "2026-11-29", "203.0.113.7", CHROME)).toEqual(a);
    const tomorrow = Array.from({ length: 8 }, (_, i) => visitorToken(secret, addDays("2026-11-29", i + 1), "203.0.113.7", CHROME));
    expect(tomorrow.some((t) => t.idx !== a.idx)).toBe(true);
    expect(visitorToken("other-secret-xxxxxxxxxxxxxxx", "2026-11-29", "203.0.113.7", CHROME)).not.toEqual(a);
  });
  it("round-trips through the 16-bit token and contains no address", () => {
    const t = visitorToken(secret, "2026-11-29", "203.0.113.7", CHROME);
    const s = encodeToken(t);
    expect(s).toMatch(/^[0-9a-z]{1,4}$/);
    expect(decodeToken(s)).toEqual(t);
    expect(decodeToken("zzzzz")).toBeNull();
  });
  it("same visitor many times counts once; many visitors are estimated closely", () => {
    const r = emptyRegisters();
    for (let i = 0; i < 50; i++) addToken(r, visitorToken(secret, "2026-11-29", "203.0.113.7", CHROME));
    expect(estimate(r)).toBe(1);
    for (let i = 0; i < 2000; i++) addToken(r, visitorToken(secret, "2026-11-29", `10.0.${i >> 8}.${i & 255}`, CHROME));
    expect(Math.abs(estimate(r) - 2001) / 2001).toBeLessThan(0.1);
  });
});

function ev(i: number, over: Partial<StatsEvent> = {}): StatsEvent {
  return { id: `20261129T12${String(i).padStart(5, "0")}00Z-0000000${i % 10}`, page: "home", u: "", ref: "direct", src: "", med: "", camp: "", ...over };
}

describe("event paths and fold", () => {
  it("round-trips an event path and refuses junk", () => {
    const e = ev(1, { u: "1ekf", ref: "reddit.com", src: "reddit", camp: "launch" });
    const p = eventPath("2026-11-29", e);
    expect(parseEventPath(p)).toEqual({ day: "2026-11-29", event: e });
    expect(parseEventPath("stats/events/2026-11-29/x~home~~~~~")).toBeNull();
    expect(parseEventPath(`stats/events/2026-11-29/${e.id}~home~~a/b~~~`)).toBeNull();
  });

  it("is deterministic whatever the input order", () => {
    const events = Array.from({ length: 30 }, (_, i) => ev(i, { page: i % 3 ? "home" : "setup", ref: `r${i % 7}.com`, u: encodeToken({ idx: i, rank: 1 }) }));
    expect(foldDay("2026-11-29", [...events].reverse())).toEqual(foldDay("2026-11-29", events));
  });

  it("counts views, uniques per page, sources and anonymous views", () => {
    const t = encodeToken({ idx: 5, rank: 2 });
    const a = foldDay("2026-11-29", [ev(1, { u: t }), ev(2, { u: t, page: "setup", ref: "" }), ev(3, { ref: "reddit.com", src: "reddit", camp: "launch" })]);
    expect(a.views).toBe(3);
    expect(a.uniques).toBe(1);
    expect(a.anonymous).toBe(1);
    expect(a.pages.home).toMatchObject({ views: 2, uniques: 1 });
    expect(a.pages.setup).toMatchObject({ views: 1, uniques: 1 });
    expect(a.referrers).toEqual({ direct: 1, "reddit.com": 1 });
    expect(a.sources).toEqual({ reddit: 1 });
    expect(a.campaigns).toEqual({ launch: 1 });
  });

  it("caps distinct referrers and campaigns, overflow goes to other", () => {
    const events = Array.from({ length: 300 }, (_, i) => ev(i, { ref: `site${i}.com`, camp: `c${i}` }));
    const a = foldDay("2026-11-29", events);
    expect(Object.keys(a.referrers)).toHaveLength(CAPS.referrers + 1);
    expect(a.referrers.other).toBe(300 - CAPS.referrers);
    expect(Object.keys(a.campaigns)).toHaveLength(CAPS.campaigns + 1);
    expect(a.campaigns.other).toBe(300 - CAPS.campaigns);
    expect(Object.values(a.referrers).reduce((x, y) => x + y, 0)).toBe(300);
  });
});

describe("ISO weeks", () => {
  it("starts on Monday and handles year boundaries", () => {
    expect(weekStart("2026-11-29")).toBe("2026-11-23"); // Sunday
    expect(weekStart("2026-11-30")).toBe("2026-11-30"); // Monday
    expect(isoWeek("2026-11-30")).toBe("2026-W49");
    expect(isoWeek("2026-12-31")).toBe("2026-W53");
    expect(isoWeek("2027-01-01")).toBe("2026-W53");
    expect(isoWeek("2027-01-04")).toBe("2027-W01");
    expect(isoWeek("2025-12-29")).toBe("2026-W01");
    expect(weekStart("2027-01-03")).toBe("2026-12-28");
  });

  it("rolls days up into weeks across the new year", () => {
    const days = new Map<string, DayAgg>();
    const put = (day: string, views: number) => days.set(day, { ...foldDay(day, []), views, uniques: views });
    put("2026-12-27", 5); // Sunday of 2026-W52
    put("2026-12-28", 1); // Monday of 2026-W53
    put("2027-01-01", 2);
    put("2027-01-03", 3); // Sunday, still 2026-W53
    put("2027-01-04", 7); // 2027-W01
    const r = buildReport(days, "2027-01-05", 7);
    expect(r.thisWeek).toMatchObject({ week: "2027-W01", start: "2027-01-04", views: 7 });
    expect(r.lastWeek).toMatchObject({ week: "2026-W53", start: "2026-12-28", views: 6, uniques: 6 });
    expect(r.weeks[2]).toMatchObject({ week: "2026-W52", views: 5 });
    expect(r.weeks).toHaveLength(12);
    expect(r.change.views).toBe(17);
    expect(r.daily).toHaveLength(30);
    expect(r.daily.at(-1)?.day).toBe("2027-01-05");
    expect(r.totals.views).toBe(12);
  });

  it("parses ranges", () => {
    expect(parseRange("7")).toBe(7);
    expect(parseRange("90")).toBe(90);
    expect(parseRange("365")).toBe(30);
    expect(parseRange(null)).toBe(30);
  });
});
