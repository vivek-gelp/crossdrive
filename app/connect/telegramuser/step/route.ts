import { NextResponse } from "next/server";
import { baseUrl, env, isValidLabel } from "@/lib/config";
import { checkCsrf, cookieValue } from "@/lib/csrf";
import { ADMIN_COOKIE, adminEmail } from "@/lib/http";
import { cancelLogin, finishLogin, startLogin } from "@/lib/services/telegramuser/login";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * The steps of the Telegram personal-account sign-in (service kit, BETA): POST + admin session + CSRF token + Origin
 * check, like /connect/action. `action` is start (label, api_id, api_hash, phone), finish (code and/or two-step
 * password) or cancel. Secrets (api_hash, code, password) are read from the body only, never put in a URL, echoed or
 * logged; the redirect carries the label and the next step only.
 */
export async function POST(req: Request) {
  const url = new URL(req.url);
  const go = (path: string) => NextResponse.redirect(new URL(path, url.origin), { status: 303, headers: { "Cache-Control": "no-store" } });
  const admin = await adminEmail();
  if (!admin) return go(`/connect?error=${encodeURIComponent("Admin session expired. Sign in again.")}`);
  const form = new URLSearchParams(await req.text());
  const csrfError = checkCsrf({
    origin: req.headers.get("origin"),
    secFetchSite: req.headers.get("sec-fetch-site"),
    allowedOrigins: [baseUrl(), url.origin],
    sessionToken: cookieValue(req.headers.get("cookie"), ADMIN_COOKIE),
    formToken: form.get("csrf"),
    secret: env("JWT_SECRET") ?? "",
  });
  const label = (form.get("label") ?? "").trim().toLowerCase();
  const reconnect = form.get("reconnect") === "1";
  const page = (q: Record<string, string>) =>
    go(`/connect/telegramuser?${new URLSearchParams({ ...(isValidLabel(label) ? { label } : {}), ...(reconnect ? { reconnect: "1" } : {}), ...q }).toString()}`);
  if (csrfError) return page({ error: csrfError });
  const action = form.get("action");
  try {
    if (action === "cancel") {
      if (isValidLabel(label)) await cancelLogin(label);
      return go("/connect");
    }
    if (action === "start") {
      const r = await startLogin({ label, apiId: form.get("apiId") ?? "", apiHash: form.get("apiHash") ?? "", phone: form.get("phone") ?? "", reconnect }, admin);
      return page({ step: r.step, ...(r.step === "code" ? { via: r.via.slice(0, 20) } : {}) });
    }
    if (action === "finish") {
      const password = form.get("password") ?? "";
      const r = await finishLogin({ label, code: form.get("code") ?? "", ...(password ? { password } : {}) }, admin);
      if (r.step === "done") return go(`/connect?connected=${encodeURIComponent(r.label)}`);
      return page({ step: r.step });
    }
    return page({ error: "Unknown step." });
  } catch (e) {
    const step = form.get("step");
    return page({ ...(action === "finish" && (step === "code" || step === "password") ? { step } : {}), error: (e instanceof Error ? e.message : String(e)).slice(0, 400) });
  }
}
