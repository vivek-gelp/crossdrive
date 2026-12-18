import { NextResponse } from "next/server";
import { baseUrl } from "@/lib/config";
import { readForm } from "@/lib/http";
import { sameOrigin, signupEnabled, submitSignup, type SignupOutcome } from "@/lib/signup";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const notFound = () => new NextResponse("Not found", { status: 404, headers: { "Cache-Control": "no-store" } });

/** The home page's launch news form (docs/signup.md). 404 unless CROSSDRIVE_SIGNUP=on. Never logs the address. */
export async function POST(req: Request) {
  if (!signupEnabled()) return notFound();
  if (!sameOrigin(req.headers)) return new NextResponse("Request came from another site.", { status: 403, headers: { "Cache-Control": "no-store" } });
  let outcome: SignupOutcome;
  try {
    outcome = await submitSignup(await readForm(req), req.headers);
  } catch {
    outcome = "unavailable";
  }
  return NextResponse.redirect(`${baseUrl()}/?signup=${outcome}#news`, { status: 303, headers: { "Cache-Control": "no-store" } });
}

export function GET() {
  return notFound();
}
