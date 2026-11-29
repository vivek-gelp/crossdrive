import { NextResponse } from "next/server";
import { getStore } from "@/lib/store";
import { compactStats, statsEnabled } from "@/lib/stats-store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Daily compaction of the visit counter (vercel.json cron). Idempotent and safe to overlap. When CRON_SECRET is set
 * (Vercel then sends it as a bearer token on cron calls) any other caller is refused; returns counts only.
 */
export async function GET(req: Request) {
  const headers = { "Cache-Control": "no-store" };
  const secret = process.env.CRON_SECRET;
  if (secret && req.headers.get("authorization") !== `Bearer ${secret}`) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401, headers });
  }
  const store = getStore();
  if (!statsEnabled(store.kind)) return NextResponse.json({ enabled: false }, { headers });
  try {
    const r = await compactStats({ store, maxDeletes: 20_000 });
    return NextResponse.json({ enabled: true, sealed: r.sealed, deletedEvents: r.deletedEvents, prunedDays: r.prunedDays, pendingDeletes: r.pendingDeletes }, { headers });
  } catch (e) {
    return NextResponse.json({ error: `Compaction failed: ${e instanceof Error ? e.message : String(e)}` }, { status: 500, headers });
  }
}
