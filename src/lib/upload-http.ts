/**
 * Guards for the browser upload routes (`/upload/action`, `/upload/chunk`): the owner's admin session (the same
 * sign-in as /connect) and the CSRF check the admin forms use, with the token sent in the `X-Csrf-Token` header
 * because these routes are called by the page's script. Answers are JSON, never cached, without CORS headers.
 */
import { NextResponse } from "next/server";
import { AccessError } from "./access";
import { UploadLinkError } from "./browser-upload";
import { baseUrl, env } from "./config";
import { checkCsrf, cookieValue } from "./csrf";
import { ADMIN_COOKIE, adminEmail } from "./http";

export const CSRF_HEADER = "x-csrf-token";

export function uploadJson(data: unknown, status = 200): NextResponse {
  return NextResponse.json(data, { status, headers: { "Cache-Control": "no-store" } });
}

/** The allowed origins for these routes: the configured base URL and the request's own origin. */
export function uploadOrigins(req: Request): string[] {
  return [baseUrl(), new URL(req.url).origin];
}

/** The signed-in owner's e-mail, or the refusal to send back. */
export async function guardUploadRequest(req: Request): Promise<{ admin: string } | { refuse: NextResponse }> {
  const admin = await adminEmail();
  if (!admin) return { refuse: uploadJson({ error: "Your admin session expired. Sign in again on this page, then pick the file again." }, 401) };
  const problem = checkCsrf({
    origin: req.headers.get("origin"),
    secFetchSite: req.headers.get("sec-fetch-site"),
    allowedOrigins: uploadOrigins(req),
    sessionToken: cookieValue(req.headers.get("cookie"), ADMIN_COOKIE),
    formToken: req.headers.get(CSRF_HEADER),
    secret: env("JWT_SECRET") ?? "",
  });
  if (problem) return { refuse: uploadJson({ error: problem.replace("Reload /connect", "Reload this page") }, 403) };
  return { admin };
}

/** Errors as JSON: link and access problems are the user's to fix (400); the rest is reported as it is (502). */
export function uploadError(e: unknown): NextResponse {
  const message = e instanceof Error ? e.message : String(e);
  if (e instanceof UploadLinkError) return uploadJson({ error: message, kind: e.kind }, e.kind === "refused" ? 400 : 410);
  if (e instanceof AccessError) return uploadJson({ error: message, kind: "refused" }, 403);
  return uploadJson({ error: message }, 502);
}
