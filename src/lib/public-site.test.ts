import { NextRequest, type NextFetchEvent } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { configWarnings } from "./status";
import { isPublicSiteHost, isPublicSiteRequest, publicSiteOrigin, publicSiteProblem, publicSiteRedirect } from "./public-site";

const tracked: string[] = [];
vi.mock("./stats-record", () => ({
  trackPageView: async (r: { url: string }) => {
    tracked.push(new URL(r.url).pathname);
    return "counted";
  },
}));
const { middleware } = await import("../../middleware");

const BASE = "https://crossdrive.owner.test";
const SITE = "https://crossdrive.example.com";

beforeEach(() => {
  process.env.VAULT_BASE_URL = BASE;
  process.env.VAULT_PUBLIC_SITE = SITE;
});
afterEach(() => {
  delete process.env.VAULT_PUBLIC_SITE;
});

describe("CROSSDRIVE_PUBLIC_SITE", () => {
  it("accepts an https origin, with or without a trailing slash", () => {
    expect(publicSiteOrigin()).toBe(SITE);
    expect(publicSiteOrigin({ CROSSDRIVE_PUBLIC_SITE: `${SITE}/`, CROSSDRIVE_BASE_URL: BASE })).toBe(SITE);
    expect(publicSiteProblem()).toBeNull();
  });

  it("is off when unset and refuses anything but a bare https origin", () => {
    expect(publicSiteOrigin({ CROSSDRIVE_BASE_URL: BASE })).toBeNull();
    expect(publicSiteProblem({ CROSSDRIVE_BASE_URL: BASE })).toBeNull();
    for (const bad of ["http://crossdrive.example.com", "https://crossdrive.example.com/site", "https://crossdrive.example.com/?a=1", "https://u:p@crossdrive.example.com", "crossdrive.example.com", "not a url", BASE]) {
      const src = { CROSSDRIVE_PUBLIC_SITE: bad, CROSSDRIVE_BASE_URL: BASE };
      expect(publicSiteOrigin(src), bad).toBeNull();
      expect(publicSiteProblem(src), bad).toMatch(/CROSSDRIVE_PUBLIC_SITE/);
    }
  });

  it("is reported as a configuration warning when set wrongly", () => {
    expect(configWarnings({ CROSSDRIVE_PUBLIC_SITE: "http://crossdrive.example.com", CROSSDRIVE_BASE_URL: BASE }).join(" ")).toMatch(/CROSSDRIVE_PUBLIC_SITE must use https/);
    expect(configWarnings({ CROSSDRIVE_PUBLIC_SITE: SITE, CROSSDRIVE_BASE_URL: BASE }).join(" ")).not.toMatch(/PUBLIC_SITE/);
  });

  it("recognises the public host from the Host header only", () => {
    expect(isPublicSiteHost("crossdrive.example.com")).toBe(true);
    expect(isPublicSiteHost("CROSSDRIVE.example.com:443")).toBe(true);
    expect(isPublicSiteHost("crossdrive.owner.test")).toBe(false);
    expect(isPublicSiteHost(null)).toBe(false);
    expect(isPublicSiteRequest(new Headers({ host: "crossdrive.example.com" }))).toBe(true);
    expect(isPublicSiteRequest(new Headers({ host: "crossdrive.owner.test", "x-forwarded-host": "crossdrive.example.com" }))).toBe(false);
    delete process.env.VAULT_PUBLIC_SITE;
    expect(isPublicSiteRequest(new Headers({ host: "crossdrive.example.com" }))).toBe(false);
  });
});

describe("owner routes on the public host", () => {
  const owner = [
    "/connect",
    "/connect/service/slack/start",
    "/outbox",
    "/outbox/action",
    "/upload",
    "/upload/abc",
    "/stats",
    "/signups",
    "/signups/export",
    "/setup",
    "/health",
    "/oauth/authorize",
    "/.well-known/oauth-authorization-server",
    "/api/stats",
    "/api/stats/compact",
  ];

  // /api/mcp, the hooks and cron stay outside the middleware matcher (no extra function call per MCP request); they
  // need a bearer, signature or secret on either host.
  it("sends every owner and admin route to the instance", () => {
    for (const p of owner) expect(publicSiteRedirect(p, "", "crossdrive.example.com"), p).toBe(`${BASE}${p}`);
    expect(publicSiteRedirect("/oauth/authorize", "?client_id=x", "crossdrive.example.com")).toBe(`${BASE}/oauth/authorize?client_id=x`);
  });

  it("keeps the site pages, the sign-up post and assets on the public host", () => {
    for (const p of ["/", "/privacy", "/terms", "/unsubscribe", "/api/signup", "/api/mcp", "/api/hooks/whatsapp/acme", "/api/cron/dispatch", "/screenshots/connect.png", "/favicon.ico", "/_next/static/x.js", "/connector", "/setupx", "/apix"]) {
      expect(publicSiteRedirect(p, "", "crossdrive.example.com"), p).toBeNull();
    }
  });

  it("does nothing on the instance's own host or while the public site is off", () => {
    for (const p of owner) expect(publicSiteRedirect(p, "", "crossdrive.owner.test"), p).toBeNull();
    delete process.env.VAULT_PUBLIC_SITE;
    for (const p of owner) expect(publicSiteRedirect(p, "", "crossdrive.example.com"), p).toBeNull();
  });
});

describe("middleware", () => {
  async function run(path: string, host: string) {
    const waits: Promise<unknown>[] = [];
    const event = { waitUntil: (p: Promise<unknown>) => waits.push(p) } as unknown as NextFetchEvent;
    const res = middleware(new NextRequest(`http://${host}${path}`, { headers: { host } }), event);
    await Promise.all(waits);
    return res;
  }

  beforeEach(() => {
    tracked.length = 0;
  });

  it("redirects owner routes on the public host with 307 and records nothing", async () => {
    const res = await run("/connect?x=1", "crossdrive.example.com");
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toBe(`${BASE}/connect?x=1`);
    expect((await run("/api/stats", "crossdrive.example.com")).headers.get("location")).toBe(`${BASE}/api/stats`);
    expect((await run("/setup", "crossdrive.example.com")).headers.get("location")).toBe(`${BASE}/setup`);
    expect(tracked).toEqual([]);
  });

  it("serves the site pages on the public host and counts them", async () => {
    for (const p of ["/", "/privacy", "/terms"]) expect((await run(p, "crossdrive.example.com")).headers.get("location"), p).toBeNull();
    expect((await run("/api/signup", "crossdrive.example.com")).headers.get("location")).toBeNull();
    expect(tracked).toEqual(["/", "/privacy", "/terms"]);
  });

  it("passes owner routes through on the instance host and counts only public pages", async () => {
    for (const p of ["/connect", "/api/stats", "/oauth/authorize", "/health"]) expect((await run(p, "crossdrive.owner.test")).headers.get("location"), p).toBeNull();
    await run("/setup", "crossdrive.owner.test");
    expect(tracked).toEqual(["/setup"]);
  });
});
