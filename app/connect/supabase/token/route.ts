import { NextResponse } from "next/server";
import { baseUrl, env } from "@/lib/config";
import { checkCsrf, cookieValue } from "@/lib/csrf";
import { ADMIN_COOKIE, adminEmail } from "@/lib/http";
import { supabaseConnectWithToken } from "@/lib/providers/supabase-connect";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Connect or reconnect a Supabase organisation label with a personal access token (BETA): POST + admin session + CSRF
 * token + Origin check, like the kit's token forms. The token is read from the body only (or copied from another
 * label with `sameAs`), verified against Supabase, stored encrypted and never echoed back, put in a URL or logged.
 */
export async function POST(req: Request) {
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
    const label = await supabaseConnectWithToken(form, admin);
    return back(`connected=${encodeURIComponent(label)}`);
  } catch (e) {
    return back(`error=${encodeURIComponent(e instanceof Error ? e.message : String(e))}`);
  }
}
