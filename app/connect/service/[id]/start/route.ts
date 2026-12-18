import { NextResponse } from "next/server";
import { adminEmail, crossSiteStart } from "@/lib/http";
import { oauthStartUrl, requireService } from "@/lib/services/connect";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Begin an oauth service's consent (service kit, admin only): ?label=<label>[&reconnect=1][&target=<choice>]. */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const crossSite = crossSiteStart(req);
  if (crossSite) return crossSite;
  const url = new URL(req.url);
  const id = (await params).id;
  const label = (url.searchParams.get("label") ?? "").trim().toLowerCase();
  const admin = await adminEmail();
  if (!admin) {
    const next = `/connect/service/${encodeURIComponent(id)}/start?${url.searchParams.toString()}`;
    return NextResponse.redirect(new URL(`/connect/login?next=${encodeURIComponent(next)}`, url.origin), 302);
  }
  try {
    const choice = url.searchParams.get("target") ?? undefined;
    const target = await oauthStartUrl(requireService(id), label, admin, url.searchParams.get("reconnect") === "1", choice || undefined);
    return NextResponse.redirect(target, { status: 302, headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    return NextResponse.redirect(new URL(`/connect?error=${encodeURIComponent(e instanceof Error ? e.message : "Unexpected error")}`, url.origin), 303);
  }
}
