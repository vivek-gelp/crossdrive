import { NextResponse } from "next/server";
import { isValidLabel, jwtEnv } from "@/lib/config";
import { googleConsentUrl } from "@/lib/google";
import { adminEmail, crossSiteStart, googleConfigError, htmlError } from "@/lib/http";
import { issueState } from "@/lib/jwt";
import { chainConsentOpts, chainLabels, extrasFrom } from "@/lib/reconnect-all";
import { accountProvider, calendarGranted, contactsGranted, loadAccounts, mailSettingsGranted } from "@/lib/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,190}$/;

/**
 * Begin the Google Drive + Gmail consent flow for one labelled account (admin only). Nothing is stored here; the
 * callback stores the account only when the signed state comes back. `email` (optional) becomes Google's
 * `login_hint`; a reconnect always hints the stored e-mail. `calendar=1` also asks for Google Calendar (events only);
 * `contacts=1` asks for the read-only contacts scopes; `mailsettings=1` asks for gmail.settings.basic (filters,
 * vacation responder). A reconnect of a label that already has one of them asks again, so the grant is kept.
 *
 * `all=1` reconnects every connected Google account in one go: it starts with the first label and the callback sends
 * the browser on to each next one (see reconnect-all.ts). `calendar`, `contacts` and `mailsettings` then apply to all.
 */
export async function GET(req: Request) {
  const crossSite = crossSiteStart(req);
  if (crossSite) return crossSite;
  const url = new URL(req.url);
  const label = (url.searchParams.get("label") ?? "").trim().toLowerCase();
  const reconnect = url.searchParams.get("reconnect") === "1";
  const email = (url.searchParams.get("email") ?? "").trim();
  const back = (msg: string) => NextResponse.redirect(new URL(`/connect?error=${encodeURIComponent(msg)}`, url.origin), 303);

  if (!(await adminEmail())) {
    const next = `/connect/start?${url.searchParams.toString()}`;
    return NextResponse.redirect(new URL(`/connect/login?next=${encodeURIComponent(next)}`, url.origin), 302);
  }
  if (url.searchParams.get("all") === "1") return reconnectAll(url, back);
  if (!isValidLabel(label)) {
    return back("Label must start with a letter and use only a-z, 0-9 and hyphens (max 24 characters).");
  }
  if (email && !EMAIL_RE.test(email)) return back("That e-mail address does not look valid.");
  const misconfigured = googleConfigError();
  if (misconfigured) return misconfigured;
  try {
    const existing = (await loadAccounts(true)).find((a) => a.label === label);
    if (existing && !reconnect) return back(`"${label}" is already connected. Use Reconnect on its card, or pick another label.`);
    if (existing && accountProvider(existing) !== "google") return back(`"${label}" is not a Google account; reconnect it with its own provider.`);
    const state = await issueState(jwtEnv(), { purpose: "drive", label });
    const loginHint = existing?.email ?? (email || undefined);
    const calendar = url.searchParams.get("calendar") === "1" || (!!existing && calendarGranted(existing));
    const contacts = url.searchParams.get("contacts") === "1" || (!!existing && contactsGranted(existing));
    const mailSettings = url.searchParams.get("mailsettings") === "1" || (!!existing && mailSettingsGranted(existing));
    return NextResponse.redirect(googleConsentUrl(state, { loginHint, calendar, contacts, mailSettings }), { status: 302, headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    return htmlError(500, e instanceof Error ? e.message : "Unexpected error");
  }
}

async function reconnectAll(url: URL, back: (msg: string) => NextResponse) {
  const misconfigured = googleConfigError();
  if (misconfigured) return misconfigured;
  try {
    const accounts = await loadAccounts(true);
    const [first, ...rest] = chainLabels(accounts);
    if (!first) return back("No Google accounts are connected, so there is nothing to reconnect.");
    const extras = extrasFrom(url.searchParams);
    const state = await issueState(jwtEnv(), { purpose: "drive", label: first, chain: { ...extras, rest, done: [] } });
    const existing = accounts.find((a) => a.label === first);
    return NextResponse.redirect(googleConsentUrl(state, chainConsentOpts(existing, extras)), { status: 302, headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    return htmlError(500, e instanceof Error ? e.message : "Unexpected error");
  }
}
