import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { jwtEnv } from "./config";
import { ADMIN_COOKIE } from "./http";
import { issueAdminSession } from "./jwt";
import { setStore } from "./store";
import { loadStats } from "./stats-store";
import { trackPageView } from "./stats-record";

const jar = new Map<string, string>();
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (jar.has(name) ? { name, value: jar.get(name)! } : undefined) }),
}));

const { GET } = await import("../../app/api/stats/route");
const { GET: COMPACT } = await import("../../app/api/stats/compact/route");
const { default: StatsPage } = await import("../../app/stats/page");
const { StatsView } = await import("../../app/stats/view");

const saved: Record<string, string | undefined> = {};
beforeEach(() => {
  process.env.VAULT_ALLOWED_EMAILS = "owner@example.com,alex@example.com";
  for (const k of ["VAULT_JWT_SECRET", "VAULT_BASE_URL", "CRON_SECRET", "BLOB_READ_WRITE_TOKEN"]) saved[k] = process.env[k];
  process.env.VAULT_JWT_SECRET = Buffer.alloc(32, 9).toString("base64");
  process.env.VAULT_BASE_URL = "http://crossdrive.test";
  delete process.env.CRON_SECRET;
  delete process.env.BLOB_READ_WRITE_TOKEN;
  jar.clear();
  setStore(undefined);
});
afterEach(() => {
  delete process.env.VAULT_ALLOWED_EMAILS;
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  setStore(undefined);
});

async function signIn() {
  jar.set(ADMIN_COOKIE, await issueAdminSession(jwtEnv(), { email: "owner@example.com" }));
}

describe("/api/stats", () => {
  it("refuses without an admin session, or with a forged one", async () => {
    expect((await GET(new Request("http://crossdrive.test/api/stats"))).status).toBe(401);
    jar.set(ADMIN_COOKIE, "forged");
    expect((await GET(new Request("http://crossdrive.test/api/stats"))).status).toBe(401);
  });

  it("returns the report to the admin", async () => {
    await signIn();
    const ua = "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15";
    await trackPageView({ method: "GET", url: "http://crossdrive.test/?utm_campaign=launch", headers: new Headers({ "user-agent": ua, "x-forwarded-for": "192.0.2.1" }) });
    const res = await GET(new Request("http://crossdrive.test/api/stats?range=7"));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = (await res.json()) as Awaited<ReturnType<typeof loadStats>>;
    expect(body.enabled).toBe(true);
    expect(body.data?.range).toBe(7);
    expect(body.data?.campaigns).toEqual([{ key: "launch", views: 1 }]);
  });
});

describe("/stats page", () => {
  it("shows only a sign-in prompt to visitors", async () => {
    const html = renderToStaticMarkup((await StatsPage({ searchParams: Promise.resolve({}) })) as ReactElement);
    expect(html).toContain("/connect/login?next=/stats");
    expect(html).not.toContain("12 weeks");
  });

  it("renders the dashboard for the admin", async () => {
    await signIn();
    const html = renderToStaticMarkup((await StatsPage({ searchParams: Promise.resolve({ range: "90" }) })) as ReactElement);
    expect(html).toContain("12 weeks");
    expect(html).toContain("Last 90 days");
    expect(html).toContain('aria-current="page"');
  });

  it("says why it is off on Blob", () => {
    const html = renderToStaticMarkup(
      createElement(StatsView, { report: { enabled: false, storage: "blob", generatedAt: "", reason: "Visit counting is off because the store is Vercel Blob", guide: "https://x/setup-supabase.md" } }),
    );
    expect(html).toContain("Vercel Blob");
    expect(html).toContain("setup-supabase.md");
  });
});

describe("/api/stats/compact", () => {
  it("does not exist without CRON_SECRET", async () => {
    expect((await COMPACT(new Request("http://crossdrive.test/api/stats/compact"))).status).toBe(404);
  });
  it("refuses a wrong bearer of any length", async () => {
    process.env.CRON_SECRET = "cron-secret-value";
    for (const auth of ["Bearer cron-secret-valuX", "Bearer x", "cron-secret-value"]) {
      expect((await COMPACT(new Request("http://crossdrive.test/api/stats/compact", { headers: { authorization: auth } }))).status).toBe(401);
    }
  });
  it("requires the cron bearer when CRON_SECRET is set", async () => {
    process.env.CRON_SECRET = "cron-secret-value";
    expect((await COMPACT(new Request("http://crossdrive.test/api/stats/compact"))).status).toBe(401);
    const ok = await COMPACT(new Request("http://crossdrive.test/api/stats/compact", { headers: { authorization: "Bearer cron-secret-value" } }));
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ enabled: true, sealed: [] });
  });
});
