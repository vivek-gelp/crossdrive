import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { issueAdminSession } from "./jwt";
import { jwtEnv } from "./config";
import { ADMIN_COOKIE } from "./http";
import { setStore, type TextStore } from "./store";
import { DAYS_PREFIX, EVENTS_PREFIX, type DayAgg } from "./stats";
import { trackPageView } from "./stats-record";
import { compactStats, loadStats, RETAIN_DAYS } from "./stats-store";

const CHROME = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

/** Memory store that counts operations and can be told to yield between calls (to interleave compactions). */
class CountingStore implements TextStore {
  kind: TextStore["kind"] = "memory";
  data = new Map<string, string>();
  ops = { read: 0, write: 0, list: 0, create: 0, remove: 0 };
  async read(p: string) {
    this.ops.read++;
    await tick();
    return this.data.get(p) ?? null;
  }
  async write(p: string, t: string) {
    this.ops.write++;
    await tick();
    this.data.set(p, t);
  }
  async listPaths(prefix: string) {
    this.ops.list++;
    await tick();
    return [...this.data.keys()].filter((k) => k.startsWith(prefix)).sort();
  }
  async createIfAbsent(p: string, t: string) {
    this.ops.create++;
    await tick();
    if (this.data.has(p)) return false;
    this.data.set(p, t);
    return true;
  }
  async remove(p: string) {
    this.ops.remove++;
    await tick();
    this.data.delete(p);
  }
}
const tick = () => new Promise<void>((r) => setTimeout(r, Math.random() * 2));

function req(path: string, headers: Record<string, string> = {}, method = "GET") {
  return { method, url: `http://crossdrive.test${path}`, headers: new Headers({ "user-agent": CHROME, "x-forwarded-for": "203.0.113.9", host: "crossdrive.test", ...headers }) };
}

const saved: Record<string, string | undefined> = {};
beforeEach(() => {
  for (const k of ["VAULT_JWT_SECRET", "VAULT_BASE_URL"]) saved[k] = process.env[k];
  process.env.VAULT_JWT_SECRET = Buffer.alloc(32, 7).toString("base64");
  process.env.VAULT_BASE_URL = "http://crossdrive.test";
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  setStore(undefined);
  vi.useRealTimers();
});

const NOV29 = new Date("2026-11-29T10:00:00Z");

describe("recording", () => {
  it("records one write per counted view, plus one quota marker per 100 views of an instance", async () => {
    const s = new CountingStore();
    expect(await trackPageView(req("/?utm_source=Reddit&utm_campaign=Launch", { referer: "https://www.reddit.com/r/x" }), { now: NOV29, store: s })).toBe("counted");
    expect(s.ops).toEqual({ read: 0, write: 1, list: 0, create: 1, remove: 0 });
    const path = [...s.data.keys()].find((k) => !k.includes("/quota-"));
    expect(path).toMatch(/^stats\/events\/2026-11-29\/\d{8}T\d{9}Z-[0-9a-f]{8}~home~[0-9a-z]{1,4}~reddit\.com~reddit~~launch$/);
  });

  it("stops recording silently past the daily cap; compaction removes the quota markers with the day", async () => {
    const s = new CountingStore();
    for (let i = 0; i < 250; i++) await trackPageView(req("/"), { now: NOV29, store: s, dailyCap: 200 });
    const events = [...s.data.keys()].filter((k) => k.startsWith(EVENTS_PREFIX) && !k.includes("/quota-"));
    expect(events).toHaveLength(200);
    expect(s.ops.create).toBeLessThanOrEqual(4);
    expect(await trackPageView(req("/"), { now: NOV29, store: s, dailyCap: 200 })).toBe("capped");
    expect([...s.data.keys()].some((k) => k.startsWith("stats/errors/"))).toBe(false);
    // Another instance (fresh state) finds the slots taken and stops too.
    expect(await trackPageView(req("/"), { now: NOV29, store: s, dailyCap: 200, fresh: true })).toBe("capped");
    // The next day counts again.
    const next = new Date(NOV29.getTime() + 86_400_000);
    expect(await trackPageView(req("/"), { now: next, store: s, dailyCap: 200 })).toBe("counted");
    await compactStats({ now: new Date(next.getTime() + 86_400_000), store: s });
    expect([...s.data.keys()].filter((k) => k.startsWith(EVENTS_PREFIX))).toEqual([]);
    expect(JSON.parse(s.data.get(`${DAYS_PREFIX}2026-11-29.json`)!).views).toBe(200);
  });

  it("skips non-public paths, non-GET, prefetches, bots and the admin", async () => {
    const s = new CountingStore();
    const admin = await issueAdminSession(jwtEnv(), { email: "owner@example.com" });
    const cases: [ReturnType<typeof req>, string][] = [
      [req("/connect"), "not-public"],
      [req("/api/mcp"), "not-public"],
      [req("/health"), "not-public"],
      [req("/oauth/authorize"), "not-public"],
      [req("/", {}, "HEAD"), "method"],
      [req("/", { "sec-purpose": "prefetch" }), "prefetch"],
      [req("/setup", { "next-router-prefetch": "1" }), "prefetch"],
      [req("/", { "user-agent": "Twitterbot/1.0" }), "bot"],
      [req("/", { cookie: `${ADMIN_COOKIE}=${admin}` }), "admin"],
    ];
    for (const [r, want] of cases) expect(await trackPageView(r, { now: NOV29, store: s }), r.url).toBe(want);
    expect(s.data.size).toBe(0);
    // An invalid admin cookie is an ordinary visitor.
    expect(await trackPageView(req("/", { cookie: `${ADMIN_COOKIE}=forged` }), { now: NOV29, store: s })).toBe("counted");
  });

  it("is off on Vercel Blob", async () => {
    const s = new CountingStore();
    s.kind = "blob";
    expect(await trackPageView(req("/"), { now: NOV29, store: s })).toBe("disabled");
    expect(s.ops.write).toBe(0);
    const r = await loadStats(30, { now: NOV29, store: s });
    expect(r.enabled).toBe(false);
    expect(r.reason).toMatch(/Vercel Blob/);
    expect(r.guide).toMatch(/setup-supabase\.md$/);
    expect(s.ops).toEqual({ read: 0, write: 0, list: 0, create: 0, remove: 0 });
  });

  it("never throws; a failing store is counted", async () => {
    const s = new CountingStore();
    let calls = 0;
    s.write = async (p, t) => {
      calls++;
      if (calls === 1) throw new Error("boom");
      s.data.set(p, t);
    };
    expect(await trackPageView(req("/"), { now: NOV29, store: s })).toBe("failed");
    expect([...s.data.keys()].filter((k) => !k.includes("/quota-"))[0]).toMatch(/^stats\/errors\/2026-11-29\//);
    const r = await loadStats(7, { now: NOV29, store: s });
    expect(r.health?.recordErrors30d).toBe(1);
  });

  it("same visitor same day = 1 unique, next day counts again; DNT is a view but not a visitor; no address stored", async () => {
    const s = new CountingStore();
    for (let i = 0; i < 5; i++) await trackPageView(req(i % 2 ? "/" : "/setup"), { now: NOV29, store: s });
    await trackPageView(req("/", { "x-forwarded-for": "198.51.100.1", dnt: "1" }), { now: NOV29, store: s });
    await trackPageView(req("/", { "x-forwarded-for": "198.51.100.2", "sec-gpc": "1" }), { now: NOV29, store: s });
    const nov30 = new Date("2026-11-30T09:00:00Z");
    await trackPageView(req("/"), { now: nov30, store: s });
    const r = await loadStats(7, { now: nov30, store: s });
    const d = r.data!;
    expect(d.daily.at(-2)).toEqual({ day: "2026-11-29", views: 7, uniques: 1 });
    expect(d.daily.at(-1)).toEqual({ day: "2026-11-30", views: 1, uniques: 1 });
    expect(d.totals.anonymous).toBe(2);
    const everything = [...s.data.entries()].flat().join("\n");
    expect(everything).not.toMatch(/203\.0\.113|198\.51\.100|Chrome\/131/);
  });
});

async function seedEvents(s: CountingStore, day: string, n: number) {
  for (let i = 0; i < n; i++) {
    await trackPageView(req(i % 3 ? "/" : "/setup", { "x-forwarded-for": `10.1.${i >> 8}.${i & 255}`, referer: i % 2 ? "https://news.ycombinator.com/item" : "" }), {
      now: new Date(`${day}T12:00:00Z`),
      store: s,
    });
  }
}

describe("compaction", () => {
  it("seals closed days only, deletes folded events, keeps totals", async () => {
    const s = new CountingStore();
    await seedEvents(s, "2026-11-28", 40);
    await seedEvents(s, "2026-11-29", 10);
    // 00:10 on the 29th: the 28th is still within the grace period.
    let c = await compactStats({ now: new Date("2026-11-29T00:10:00Z"), store: s });
    expect(c.sealed).toEqual([]);
    c = await compactStats({ now: NOV29, store: s });
    expect(c.sealed).toEqual(["2026-11-28"]);
    expect(c.deletedEvents).toBe(40);
    expect(c.openDays).toEqual(["2026-11-29"]);
    const agg = JSON.parse(s.data.get(`${DAYS_PREFIX}2026-11-28.json`)!) as DayAgg;
    expect(agg.views).toBe(40);
    expect(agg.referrers).toEqual({ direct: 20, "news.ycombinator.com": 20 });
    expect([...s.data.keys()].filter((k) => k.startsWith(`${EVENTS_PREFIX}2026-11-28/`))).toHaveLength(0);
    const again = await compactStats({ now: NOV29, store: s });
    expect(again.sealed).toEqual([]);
    expect(JSON.parse(s.data.get(`${DAYS_PREFIX}2026-11-28.json`)!)).toEqual(agg);
  });

  it("two overlapping compactions give the same totals as one", async () => {
    for (let round = 0; round < 5; round++) {
      const one = new CountingStore();
      const two = new CountingStore();
      for (const s of [one, two]) {
        await seedEvents(s, "2026-11-26", 25);
        await seedEvents(s, "2026-11-27", 31);
        await seedEvents(s, "2026-11-28", 17);
      }
      await compactStats({ now: NOV29, store: one });
      await Promise.all([compactStats({ now: NOV29, store: two, maxDeletes: 10 }), compactStats({ now: NOV29, store: two }), compactStats({ now: NOV29, store: two, maxDeletes: 3 })]);
      for (const day of ["2026-11-26", "2026-11-27", "2026-11-28"]) {
        const a = JSON.parse(one.data.get(`${DAYS_PREFIX}${day}.json`)!) as DayAgg;
        const b = JSON.parse(two.data.get(`${DAYS_PREFIX}${day}.json`)!) as DayAgg;
        expect(b.views).toBe(a.views);
        expect(b.uniques).toBe(a.uniques);
      }
      expect((await loadStats(7, { now: NOV29, store: two })).data!.totals.views).toBe(73);
    }
  });

  it("an interrupted delete (crash after sealing) does not double count", async () => {
    const s = new CountingStore();
    await seedEvents(s, "2026-11-28", 12);
    await compactStats({ now: NOV29, store: s, maxDeletes: 5 });
    expect([...s.data.keys()].filter((k) => k.startsWith(EVENTS_PREFIX) && !k.includes("/quota-"))).toHaveLength(7);
    const r = await loadStats(7, { now: NOV29, store: s });
    expect(r.data!.daily.find((d) => d.day === "2026-11-28")?.views).toBe(12);
    expect([...s.data.keys()].filter((k) => k.startsWith(EVENTS_PREFIX))).toHaveLength(0);
  });

  it("prunes aggregates older than the retention", async () => {
    const s = new CountingStore();
    s.data.set(`${DAYS_PREFIX}2025-01-01.json`, "{}");
    s.data.set(`${DAYS_PREFIX}2026-11-01.json`, "{}");
    const c = await compactStats({ now: NOV29, store: s });
    expect(c.prunedDays).toBe(1);
    expect(RETAIN_DAYS).toBe(400);
    expect(s.data.has(`${DAYS_PREFIX}2026-11-01.json`)).toBe(true);
  });

  it("costs a handful of listings and one read per stored day when viewing", async () => {
    const s = new CountingStore();
    await seedEvents(s, "2026-11-27", 5);
    await seedEvents(s, "2026-11-28", 5);
    await compactStats({ now: NOV29, store: s });
    await seedEvents(s, "2026-11-29", 5);
    s.ops = { read: 0, write: 0, list: 0, create: 0, remove: 0 };
    await loadStats(30, { now: NOV29, store: s });
    expect(s.ops).toEqual({ read: 2, write: 0, list: 5, create: 0, remove: 0 });
  });
});
