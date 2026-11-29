/**
 * Logic behind /connect/supabase/{start,callback} (BETA): one label per Supabase organisation. Admin-only, like the
 * other connect flows; the caller passes the admin email from the session cookie.
 *
 * Binding: Supabase's authorise screen lets the user pick the organisation (`organization_slug` pre-selects it). After
 * the code exchange the callback lists the organisations the token can see (GET /v1/organizations) and binds the label
 * to the one asked for (`org`), or to the only one when no slug was given. Anything else is refused and the fresh
 * grant is revoked, so a label never ends up with a token that reaches more than it is bound to without a record of it.
 */
import { connectedAccountRecord } from "../accounts";
import { appendAudit } from "../audit";
import { upsertAccount, type Account } from "../store";
import { assertLabelFree } from "./connect";
import { isValidLabel } from "./env";
import { SupabaseApi } from "./supabase-api";
import { clearSupabaseTokens, exchangeSupabaseCode, ORG_SLUG_RE, revokeSupabaseToken, supabaseConsentUrl } from "./supabase-auth";
import { issueProviderState, verifyProviderState } from "./state";

/** URL of Supabase's authorise screen for `label`. `org` (an organisation slug) pre-selects and pins the organisation. */
export async function supabaseConnectStartUrl(label: string, admin: string, org?: string): Promise<string> {
  if (!isValidLabel(label)) throw new Error("label must match ^[a-z][a-z0-9-]{0,23}$ (lower-case letters, digits, dashes; starts with a letter)");
  if (org && !ORG_SLUG_RE.test(org)) throw new Error("The organisation slug may contain only letters, digits, _ and - (see the organisation's URL in the Supabase dashboard).");
  const existing = await assertLabelFree(label, "supabase");
  const pinned = org || existing?.supabaseOrg?.slug;
  if (existing?.supabaseOrg && org && org !== existing.supabaseOrg.slug) {
    throw new Error(`"${label}" is bound to organisation ${existing.supabaseOrg.slug}; disconnect it first to bind the label to another organisation.`);
  }
  const { state, challenge } = await issueProviderState({ provider: "supabase", label, admin, ...(pinned ? { org: pinned } : {}) });
  return supabaseConsentUrl(state, challenge, pinned);
}

/** Handle Supabase's redirect: verify state, exchange the code, bind the organisation, store the account. Returns the label. */
export async function supabaseConnectCallback(params: URLSearchParams, admin: string): Promise<string> {
  const st = await verifyProviderState(params.get("state") ?? "", "supabase").catch(() => {
    throw new Error("Invalid or expired state; start again from /connect.");
  });
  if (st.admin !== admin) throw new Error("This consent was started by a different admin session.");
  const err = params.get("error");
  if (err) throw new Error(`Supabase consent failed: ${params.get("error_description") ?? err}`.slice(0, 300));
  const code = params.get("code");
  if (!code) throw new Error("Missing code from Supabase");
  const existing = await assertLabelFree(st.label, "supabase");

  const tokens = await exchangeSupabaseCode(code, st.verifier);
  if (!tokens.refresh_token) throw new Error("Supabase returned no refresh token");
  const refreshToken = tokens.refresh_token;
  const fail = async (msg: string): Promise<never> => {
    await revokeSupabaseToken(refreshToken).catch(() => false);
    throw new Error(`${msg} Nothing was connected and the new authorisation was revoked.`);
  };

  const api = new SupabaseApi(async () => tokens.access_token);
  const orgs = (await api.listOrganizations().catch(async (e: unknown) => fail(`Could not list the token's organisations (${e instanceof Error ? e.message : String(e)}).`))) ?? [];
  let org = st.org ? orgs.find((o) => o.slug === st.org) : orgs.length === 1 ? orgs[0] : undefined;
  if (!org) {
    if (orgs.length === 0) return fail("The authorisation covers no organisation.");
    if (st.org) return fail(`The authorisation does not cover organisation ${st.org} (it covers ${orgs.map((o) => o.slug).join(", ")}).`);
    return fail(
      `The authorisation covers ${orgs.length} organisations (${orgs.map((o) => o.slug).join(", ")}); start again with the organisation's slug in the Organisation field, so the label is bound to exactly one.`,
    );
  }
  if (existing?.supabaseOrg && existing.supabaseOrg.slug !== org.slug) {
    return fail(`"${st.label}" is bound to organisation ${existing.supabaseOrg.slug}, but this authorisation was for ${org.slug}.`);
  }
  org = { slug: org.slug, name: org.name };
  const email = ((await api.profile().catch(() => null))?.primary_email ?? "").toLowerCase();
  const scopes = (tokens.scope ?? "").split(/\s+/).filter(Boolean);

  await upsertAccount(
    connectedAccountRecord(
      { label: st.label as Account["label"], email, refresh_token: refreshToken, scopes: scopes.length ? scopes : ["supabase"], provider: "supabase", supabaseOrg: { slug: org.slug, name: org.name } },
      existing,
    ),
  );
  await appendAudit({ tool: existing ? "admin_reconnect" : "admin_connect", account: st.label, actor: admin, ...(email ? { email } : {}), note: `provider=supabase; org=${org.slug}` }).catch(() => undefined);
  clearSupabaseTokens(st.label);
  return st.label;
}
