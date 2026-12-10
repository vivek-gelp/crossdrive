import { NextResponse } from "next/server";
import { jwtEnv } from "@/lib/config";
import { connectedAccountRecord } from "@/lib/accounts";
import { appendAudit } from "@/lib/audit";
import { driveRedirectUri, exchangeCode, googleConsentUrl, parseGrantedScopes, verifyGoogleIdToken } from "@/lib/google";
import { adminEmail, htmlError } from "@/lib/http";
import { issueState, verifyState } from "@/lib/jwt";
import { chainConsentOpts, chainEmailMismatch, chainSummary, nextInChain } from "@/lib/reconnect-all";
import { loadAccounts, upsertAccount } from "@/lib/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Receives Drive + Gmail consent; stores {label, email, refresh_token, scopes, provider, mode, mail} encrypted. In a
 * "Reconnect all" chain (state.chain) it then sends the browser straight to Google for the next account, and on the
 * last one (or on a failure) back to /connect with a summary of what was and was not reconnected.
 */
export async function GET(req: Request) {
  const url = new URL(req.url);
  const back = (q: string) => NextResponse.redirect(new URL(`/connect?${q}`, url.origin), 302);

  const admin = await adminEmail();
  if (!admin) return htmlError(401, "Admin session expired. Sign in again at /connect.");

  let state;
  try {
    state = await verifyState(jwtEnv(), url.searchParams.get("state") ?? "");
  } catch {
    return back(`error=${encodeURIComponent("Invalid or expired state; try again.")}`);
  }
  if (state.purpose !== "drive") return back(`error=${encodeURIComponent("Unexpected state")}`);
  const chain = state.chain;
  const fail = (reason: string) =>
    back(`error=${encodeURIComponent(chain ? chainSummary(chain, { label: state.label, reason, rest: chain.rest }) : reason)}`);

  const err = url.searchParams.get("error");
  if (err) return fail(`Google consent failed: ${err}`);
  const code = url.searchParams.get("code");
  if (!code) return fail("Missing code from Google");

  try {
    const tokens = await exchangeCode(code, driveRedirectUri());
    if (!tokens.refresh_token) throw new Error("Google did not return a refresh token; remove the app from the Google account's permissions and retry.");
    if (!tokens.id_token) throw new Error("Google did not return an id_token");
    const scopes = parseGrantedScopes(tokens.scope);
    if (!scopes.includes("drive")) throw new Error("Drive scope was not granted");
    const { email } = await verifyGoogleIdToken(tokens.id_token);
    const accounts = await loadAccounts(true);
    const existing = accounts.find((a) => a.label === state.label);
    if (chain) {
      const mismatch = chainEmailMismatch(existing, email);
      if (mismatch) throw new Error(mismatch);
    }
    await upsertAccount(
      connectedAccountRecord({ label: state.label, email, refresh_token: tokens.refresh_token, scopes, provider: "google" }, existing),
    );
    await appendAudit({ tool: existing ? "admin_reconnect" : "admin_connect", account: state.label, actor: admin, email, note: `scopes=${scopes.join(",")}` });
    if (!chain) return back(`connected=${encodeURIComponent(state.label)}`);
    const done = [...chain.done, state.label];
    const next = nextInChain(chain.rest, accounts);
    if (!next) return back(`notice=${encodeURIComponent(chainSummary({ done }))}`);
    const nextState = await issueState(jwtEnv(), { purpose: "drive", label: next.label, chain: { ...chain, rest: next.rest, done } });
    const opts = chainConsentOpts(accounts.find((a) => a.label === next.label), chain);
    return NextResponse.redirect(googleConsentUrl(nextState, opts), { status: 302, headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    return fail(e instanceof Error ? e.message : String(e));
  }
}
