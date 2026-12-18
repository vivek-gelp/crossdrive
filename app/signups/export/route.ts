import { NextResponse } from "next/server";
import { adminEmail } from "@/lib/http";
import { exportCsv, signupEnabled, signupStoreReady } from "@/lib/signup";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Active subscribers as CSV, for the signed-in owner only. No MCP tool exposes this list. */
export async function GET() {
  const headers = { "Cache-Control": "no-store" };
  if (!signupEnabled()) return new NextResponse("Not found", { status: 404, headers });
  if (!(await adminEmail())) return new NextResponse("Sign in on /connect first.", { status: 401, headers });
  if (!signupStoreReady()) return new NextResponse("Sign-up needs a persistent store.", { status: 503, headers });
  const day = new Date().toISOString().slice(0, 10);
  return new NextResponse(await exportCsv(), {
    headers: { ...headers, "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="crossdrive-signups-${day}.csv"`, "X-Content-Type-Options": "nosniff" },
  });
}
