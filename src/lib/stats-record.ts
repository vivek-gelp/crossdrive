import { baseUrl, env, jwtEnv } from "./config";
import { cookieValue } from "./csrf";
import { ADMIN_COOKIE } from "./http";
import { verifyAdminSession } from "./jwt";
import { getStore, type TextStore } from "./store";
import { isBot, isPrefetch, normalizeReferrer, normalizeUtm, optedOut, pageKey, utcDay, visitorToken, encodeToken } from "./stats";
import { claimEventQuota, noteRecordFailure, statsEnabled, writeEvent } from "./stats-store";

export type TrackOutcome = "counted" | "disabled" | "not-public" | "method" | "prefetch" | "bot" | "admin" | "capped" | "failed";

export interface TrackRequest {
  method: string;
  url: string;
  headers: Headers;
}

/** First address in X-Forwarded-For (set by Vercel), else X-Real-IP. Used for the daily token only, never stored. */
function clientAddress(h: Headers): string | null {
  const xff = h.get("x-forwarded-for")?.split(",")[0]?.trim();
  return xff || h.get("x-real-ip")?.trim() || null;
}

async function isAdmin(h: Headers): Promise<boolean> {
  const token = cookieValue(h.get("cookie"), ADMIN_COOKIE);
  if (!token) return false;
  try {
    await verifyAdminSession(jwtEnv(), token);
    return true;
  } catch {
    return false;
  }
}

/** Decide whether a request is a counted view and, if so, write its event. Never throws. */
/** `dailyCap` and `fresh` (forget this instance's quota state) are for tests. */
export async function trackPageView(req: TrackRequest, opts: { now?: Date; store?: TextStore; dailyCap?: number; fresh?: boolean } = {}): Promise<TrackOutcome> {
  const now = opts.now ?? new Date();
  let store: TextStore | undefined = opts.store;
  try {
    store ??= getStore();
    if (!statsEnabled(store.kind)) return "disabled";
    const url = new URL(req.url);
    const page = pageKey(url.pathname);
    if (!page) return "not-public";
    if (req.method !== "GET") return "method";
    const h = req.headers;
    if (isPrefetch(h)) return "prefetch";
    const ua = h.get("user-agent") ?? "";
    if (isBot(ua)) return "bot";
    if (await isAdmin(h)) return "admin";

    const ownHosts = [url.host, h.get("host") ?? "", h.get("x-forwarded-host") ?? "", new URL(baseUrl()).host].filter(Boolean);
    const ref = normalizeReferrer(h.get("referer"), ownHosts) ?? "";
    const secret = env("JWT_SECRET");
    const ip = clientAddress(h);
    const u = !optedOut(h) && secret && ip ? encodeToken(visitorToken(secret, utcDay(now), ip, ua)) : "";
    if (!(await claimEventQuota(store, utcDay(now), opts.dailyCap, opts.fresh))) return "capped";
    const q = url.searchParams;
    await writeEvent(
      { page, u, ref, src: normalizeUtm(q.get("utm_source")) ?? "", med: normalizeUtm(q.get("utm_medium")) ?? "", camp: normalizeUtm(q.get("utm_campaign")) ?? "" },
      now,
      store,
    );
    return "counted";
  } catch {
    await noteRecordFailure("record", now, store);
    return "failed";
  }
}
