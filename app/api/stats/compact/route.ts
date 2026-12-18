import { NextResponse } from "next/server";
import { cronAuthorised, cronSecret } from "@/lib/services/schedule";
import { getStore } from "@/lib/store";
import { compactStats, statsEnabled } from "@/lib/stats-store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Daily compaction of the visit counter (vercel.json cron). Idempotent and safe to overlap. Exists only when CRON_SECRET
 * is set (404 otherwise; Vercel sends it as a bearer token on cron calls, compared in constant time); returns counts only.
 * Without it, compaction still runs when /stats is opened.
 */
export async function GET(req: Request) {
  const headers = { "Cache-Control": "no-store" };
  const secret = cronSecret();
  if (!secret) return NextResponse.json({ error: "not found" }, { status: 404, headers });
  if (!cronAuthorised(req, secret)) return NextResponse.json({ error: "unauthorized" }, { status: 401, headers });
  const store = getStore();
  if (!statsEnabled(store.kind)) return NextResponse.json({ enabled: false }, { headers });
  try {
    const r = await compactStats({ store, maxDeletes: 20_000 });
    return NextResponse.json({ enabled: true, sealed: r.sealed, deletedEvents: r.deletedEvents, prunedDays: r.prunedDays, pendingDeletes: r.pendingDeletes }, { headers });
  } catch (e) {
    return NextResponse.json({ error: `Compaction failed: ${e instanceof Error ? e.message : String(e)}` }, { status: 500, headers });
  }
}
