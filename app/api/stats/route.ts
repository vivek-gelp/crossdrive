import { NextResponse } from "next/server";
import { adminEmail } from "@/lib/http";
import { parseRange } from "@/lib/stats";
import { loadStats } from "@/lib/stats-store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** The /stats numbers as JSON, for the signed-in admin only (same session cookie as /connect). */
export async function GET(req: Request) {
  const headers = { "Cache-Control": "no-store" };
  if (!(await adminEmail())) return NextResponse.json({ error: "Sign in on /connect first." }, { status: 401, headers });
  const range = parseRange(new URL(req.url).searchParams.get("range"));
  try {
    return NextResponse.json(await loadStats(range), { headers });
  } catch (e) {
    return NextResponse.json({ error: `Could not load stats: ${e instanceof Error ? e.message : String(e)}` }, { status: 500, headers });
  }
}
