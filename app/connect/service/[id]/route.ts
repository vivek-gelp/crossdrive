import { NextResponse } from "next/server";
import { baseUrl, env } from "@/lib/config";
import { checkCsrf, cookieValue } from "@/lib/csrf";
import { ADMIN_COOKIE, adminEmail } from "@/lib/http";
import { connectTokenService, requireService, type ConnectNote } from "@/lib/services/connect";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Connect a token service (service kit) from its /connect form: POST + admin session + CSRF token + Origin check,
 * like /connect/action. The pasted secret is read from the body only, verified with the service, stored encrypted,
 * and never echoed back, put in a URL or logged; a failure names the HTTP status, not the value.
 */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const url = new URL(req.url);
  const back = (q: string) => NextResponse.redirect(new URL(`/connect?${q}`, url.origin), { status: 303, headers: { "Cache-Control": "no-store" } });
  const admin = await adminEmail();
  if (!admin) return back(`error=${encodeURIComponent("Admin session expired. Sign in again.")}`);
  const form = new URLSearchParams(await req.text());
  const csrfError = checkCsrf({
    origin: req.headers.get("origin"),
    secFetchSite: req.headers.get("sec-fetch-site"),
    allowedOrigins: [baseUrl(), url.origin],
    sessionToken: cookieValue(req.headers.get("cookie"), ADMIN_COOKIE),
    formToken: form.get("csrf"),
    secret: env("JWT_SECRET") ?? "",
  });
  if (csrfError) return back(`error=${encodeURIComponent(csrfError)}`);
  try {
    const def = requireService((await params).id);
    const note: ConnectNote = {};
    const label = await connectTokenService(def, form, admin, note);
    return back(`connected=${encodeURIComponent(label)}${note.notice ? `&notice=${encodeURIComponent(note.notice)}` : ""}`);
  } catch (e) {
    return back(`error=${encodeURIComponent(e instanceof Error ? e.message : String(e))}`);
  }
}
