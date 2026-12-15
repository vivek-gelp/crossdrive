import { NextResponse } from "next/server";
import { adminEmail, htmlError } from "@/lib/http";
import { oauthCallback, requireService, type ConnectNote } from "@/lib/services/connect";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Receives an oauth service's consent (service kit); stores the refresh token encrypted at level "read". */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const url = new URL(req.url);
  const back = (q: string) => NextResponse.redirect(new URL(`/connect?${q}`, url.origin), 302);
  const admin = await adminEmail();
  if (!admin) return htmlError(401, "Admin session expired. Sign in again at /connect.");
  try {
    const note: ConnectNote = {};
    const label = await oauthCallback(requireService((await params).id), url.searchParams, admin, note);
    return back(`connected=${encodeURIComponent(label)}${note.notice ? `&notice=${encodeURIComponent(note.notice)}` : ""}`);
  } catch (e) {
    return back(`error=${encodeURIComponent(e instanceof Error ? e.message : String(e))}`);
  }
}
