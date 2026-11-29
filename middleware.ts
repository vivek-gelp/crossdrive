import { NextResponse, type NextFetchEvent, type NextRequest } from "next/server";
import { trackPageView } from "@/lib/stats-record";

/**
 * Counts views of the public pages (docs/stats.md). The matcher lists exactly PUBLIC_PAGES in src/lib/stats.ts (a
 * test keeps them equal). Recording runs after the response via waitUntil, so it never slows or breaks a page.
 */
export function middleware(req: NextRequest, event: NextFetchEvent) {
  event.waitUntil(trackPageView({ method: req.method, url: req.url, headers: req.headers }).catch(() => undefined));
  return NextResponse.next();
}

export const config = {
  matcher: ["/", "/setup", "/privacy", "/terms"],
  runtime: "nodejs",
};
