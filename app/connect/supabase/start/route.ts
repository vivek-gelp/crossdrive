import { NextResponse } from "next/server";
import { adminEmail, crossSiteStart, htmlError } from "@/lib/http";
import { supabaseConnectStartUrl } from "@/lib/providers/supabase-connect";
import { loadAccounts } from "@/lib/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Begin the Supabase consent flow (BETA) for one labelled organisation (admin only): ?label=<label>[&org=<slug>][&reconnect=1].
 * `org` pre-selects the organisation on Supabase's screen and pins the label to it; without it the token must cover
 * exactly one organisation. An existing label is only replaced when reconnect=1 (the card's Reconnect button).
 */
export async function GET(req: Request) {
  const crossSite = crossSiteStart(req);
  if (crossSite) return crossSite;
  const url = new URL(req.url);
  const label = (url.searchParams.get("label") ?? "").trim().toLowerCase();
  const org = (url.searchParams.get("org") ?? "").trim();
  const reconnect = url.searchParams.get("reconnect") === "1";
  const back = (msg: string) => NextResponse.redirect(new URL(`/connect?error=${encodeURIComponent(msg)}`, url.origin), 303);
  const admin = await adminEmail();
  if (!admin) {
    const next = `/connect/supabase/start?${url.searchParams.toString()}`;
    return NextResponse.redirect(new URL(`/connect/login?next=${encodeURIComponent(next)}`, url.origin), 302);
  }
  try {
    const existing = (await loadAccounts(true)).find((a) => a.label === label);
    if (existing && !reconnect) return back(`"${label}" is already connected. Use Reconnect on its card, or pick another label.`);
    const target = await supabaseConnectStartUrl(label, admin, org || undefined);
    return NextResponse.redirect(target, { status: 302, headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    return htmlError(400, e instanceof Error ? e.message : "Unexpected error");
  }
}
