import { NextResponse } from "next/server";
import { jwtEnv } from "@/lib/config";
import { googleLoginUrl } from "@/lib/google";
import { googleConfigError, htmlError } from "@/lib/http";
import { issueState } from "@/lib/jwt";
import { safeNext } from "@/lib/safe-next";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Admin login for /connect: Google Sign-In (openid email) with a signed state. */
export async function GET(req: Request) {
  const misconfigured = googleConfigError();
  if (misconfigured) return misconfigured;
  try {
    const url = new URL(req.url);
    const state = await issueState(jwtEnv(), { purpose: "admin", next: safeNext(url.searchParams.get("next"), url.origin) });
    return NextResponse.redirect(googleLoginUrl(state), { status: 302, headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    return htmlError(500, e instanceof Error ? e.message : "Unexpected error");
  }
}
