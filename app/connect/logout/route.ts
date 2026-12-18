import { NextResponse } from "next/server";
import { baseUrl, env } from "@/lib/config";
import { checkCsrf, cookieValue } from "@/lib/csrf";
import { ADMIN_COOKIE, clearAdminCookieHeader } from "@/lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Sign out of /connect: POST with the admin session and its CSRF token; clears the admin cookie. */
export async function POST(req: Request) {
  const url = new URL(req.url);
  const form = new URLSearchParams(await req.text());
  const csrfError = checkCsrf({
    origin: req.headers.get("origin"),
    secFetchSite: req.headers.get("sec-fetch-site"),
    allowedOrigins: [baseUrl(), url.origin],
    sessionToken: cookieValue(req.headers.get("cookie"), ADMIN_COOKIE),
    formToken: form.get("csrf"),
    secret: env("JWT_SECRET") ?? "",
  });
  if (csrfError) {
    return NextResponse.redirect(new URL(`/connect?error=${encodeURIComponent(csrfError)}`, url.origin), { status: 303, headers: { "Cache-Control": "no-store" } });
  }
  return NextResponse.redirect(new URL("/connect", url.origin), { status: 303, headers: { "Set-Cookie": clearAdminCookieHeader(), "Cache-Control": "no-store" } });
}
