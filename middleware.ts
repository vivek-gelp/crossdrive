import { NextResponse, type NextFetchEvent, type NextRequest } from "next/server";
import { publicSiteRedirect } from "@/lib/public-site";
import { pageKey } from "@/lib/stats";
import { trackPageView } from "@/lib/stats-record";

/**
 * Two jobs. On the optional public site (CROSSDRIVE_PUBLIC_SITE, src/lib/public-site.ts) owner, admin and API routes
 * redirect to the same path on CROSSDRIVE_BASE_URL. Otherwise it counts views of the public pages (docs/stats.md):
 * only paths in PUBLIC_PAGES (src/lib/stats.ts) are recorded, after the response via waitUntil, so recording never
 * slows or breaks a page. The matcher is PUBLIC_PAGES plus OWNER_ROUTE_MATCHER (tests keep both in step).
 */
export function middleware(req: NextRequest, event: NextFetchEvent) {
  const to = publicSiteRedirect(req.nextUrl.pathname, req.nextUrl.search, req.headers.get("host"));
  if (to) return NextResponse.redirect(to, { status: 307, headers: { "Cache-Control": "no-store" } });
  if (pageKey(req.nextUrl.pathname)) {
    event.waitUntil(trackPageView({ method: req.method, url: req.url, headers: req.headers }).catch(() => undefined));
  }
  return NextResponse.next();
}

export const config = {
  // Literal strings: Next reads the matcher statically at build time.
  matcher: [
    "/",
    "/setup",
    "/privacy",
    "/terms",
    "/connect/:path*",
    "/outbox/:path*",
    "/upload/:path*",
    "/stats/:path*",
    "/signups/:path*",
    "/oauth/:path*",
    "/.well-known/:path*",
    "/api/stats/:path*",
    "/health",
  ],
  runtime: "nodejs",
};
