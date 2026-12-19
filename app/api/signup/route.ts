import { NextResponse } from "next/server";
import { readForm } from "@/lib/http";
import { formOrigin, signupEnabled, submitSignup, type SignupOutcome } from "@/lib/signup";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const notFound = () => new NextResponse("Not found", { status: 404, headers: { "Cache-Control": "no-store" } });

/** The home page's launch news form (docs/signup.md). 404 unless CROSSDRIVE_SIGNUP=on. Never logs the address. */
export async function POST(req: Request) {
  if (!signupEnabled()) return notFound();
  // The answer goes back to the page the form was posted from: the base URL or the public site, never another origin.
  const origin = formOrigin(req.headers);
  if (!origin) return new NextResponse("Request came from another site.", { status: 403, headers: { "Cache-Control": "no-store" } });
  let outcome: SignupOutcome;
  try {
    outcome = await submitSignup(await readForm(req), req.headers);
  } catch {
    outcome = "unavailable";
  }
  return NextResponse.redirect(`${origin}/?signup=${outcome}#news`, { status: 303, headers: { "Cache-Control": "no-store" } });
}

export function GET() {
  return notFound();
}
