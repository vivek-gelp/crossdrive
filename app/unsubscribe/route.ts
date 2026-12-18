import { NextResponse } from "next/server";
import { escapeHtml } from "@/lib/consent";
import { readForm } from "@/lib/http";
import { signupEnabled, unsubscribe, unsubTokenValid } from "@/lib/signup";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const HEADERS = { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "strict-origin" };

function page(status: number, body: string): NextResponse {
  return new NextResponse(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>Unsubscribe</title></head><body style="font-family:system-ui;max-width:560px;margin:48px auto;padding:0 16px;line-height:1.5"><h1>Crossdrive news</h1>${body}<p><a href="/">Home</a></p></body></html>`,
    { status, headers: HEADERS },
  );
}

const INVALID = "<p>This unsubscribe link is not valid. Use the link from the most recent message, or reply to it and ask to be removed.</p>";
const DONE = "<p>You are unsubscribed. You will get no more Crossdrive news at this address.</p>";

/** Shows a confirm button only: link scanners that open the URL must not unsubscribe anyone. */
export async function GET(req: Request) {
  if (!signupEnabled()) return new NextResponse("Not found", { status: 404 });
  const t = new URL(req.url).searchParams.get("t");
  if (!(await unsubTokenValid(t))) return page(400, INVALID);
  return page(
    200,
    `<p>Stop getting Crossdrive release news and product updates at this address?</p><form method="post" action="/unsubscribe?t=${escapeHtml(encodeURIComponent(t ?? ""))}"><input type="hidden" name="confirm" value="yes"><button type="submit" style="min-height:44px;padding:8px 16px">Unsubscribe</button></form>`,
  );
}

/** The confirm button, and RFC 8058 one-click (body `List-Unsubscribe=One-Click`, sent by mail providers). */
export async function POST(req: Request) {
  if (!signupEnabled()) return new NextResponse("Not found", { status: 404 });
  const form = await readForm(req).catch(() => new URLSearchParams());
  if (form.get("List-Unsubscribe") !== "One-Click" && form.get("confirm") !== "yes") return page(400, INVALID);
  const outcome = await unsubscribe(new URL(req.url).searchParams.get("t")).catch(() => "error" as const);
  if (outcome === "invalid") return page(400, INVALID);
  if (outcome === "error") return page(503, "<p>Could not unsubscribe right now. Try the link again in a few minutes.</p>");
  return page(200, DONE);
}
