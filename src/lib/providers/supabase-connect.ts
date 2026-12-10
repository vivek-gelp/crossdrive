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
import { accountProvider, loadAccounts, upsertAccount, type Account } from "../store";
import { assertLabelFree } from "./connect";
import { isValidLabel } from "./env";
import { SupabaseApi } from "./supabase-api";
import { clearSupabaseTokens, exchangeSupabaseCode, ORG_SLUG_RE, revokeSupabaseToken, SUPABASE_PAT_RE, supabaseConsentUrl, supabasePat } from "./supabase-auth";
import { issueProviderState, verifyProviderState } from "./state";
import { ProviderError } from "./types";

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

/**
 * Connect (or reconnect) a label with a Supabase personal access token instead of OAuth, from the /connect form
 * (POST /connect/supabase/token). Supabase keeps one OAuth authorisation per user and app, so a second organisation
 * connected through OAuth ends the first label's refresh token; a personal access token reaches every organisation of
 * its user and stays valid. The token comes from the form (`token`) or is copied from another label connected with one
 * (`sameAs`), so it is pasted once for all organisations. The label is still bound to exactly one organisation (`org`,
 * or the only one the token sees) and every supabase_* tool checks projects against it. The token is never echoed,
 * logged or audited. Returns the label.
 */
export async function supabaseConnectWithToken(form: URLSearchParams, admin: string): Promise<string> {
  const label = (form.get("label") ?? "").trim().toLowerCase();
  const slug = (form.get("org") ?? "").trim();
  const reconnect = form.get("reconnect") === "1";
  const sameAs = (form.get("sameAs") ?? "").trim().toLowerCase();
  if (!isValidLabel(label)) throw new Error("label must match ^[a-z][a-z0-9-]{0,23}$ (lower-case letters, digits, dashes; starts with a letter)");
  if (slug && !ORG_SLUG_RE.test(slug)) throw new Error("The organisation slug may contain only letters, digits, _ and - (see the organisation's URL in the Supabase dashboard).");
  const existing = await assertLabelFree(label, "supabase");
  if (existing && !reconnect) throw new Error(`"${label}" is already connected. Use Reconnect on its card, or pick another label.`);

  let token = (form.get("token") ?? "").trim();
  if (!token && sameAs) {
    const src = (await loadAccounts(true)).find((a) => a.label === sameAs && accountProvider(a) === "supabase");
    const pat = src ? supabasePat(src) : undefined;
    if (!pat) throw new Error(`"${sameAs}" is not a Supabase label connected with an access token.`);
    token = pat;
  }
  if (!token) throw new Error("Paste a Supabase access token, or pick a label whose token to use.");
  if (!SUPABASE_PAT_RE.test(token)) throw new Error("That does not look like a Supabase personal access token (it starts with sbp_). Nothing was connected.");

  const api = new SupabaseApi(async () => token);
  const orgs = await api.listOrganizations().catch((e: unknown) => {
    const status = e instanceof ProviderError ? ` (HTTP ${e.status})` : "";
    throw new Error(`Supabase did not accept the access token${status}. Nothing was connected.`);
  });
  const pinned = slug || existing?.supabaseOrg?.slug;
  const found = pinned ? orgs.find((o) => o.slug === pinned) : orgs.length === 1 ? orgs[0] : undefined;
  if (!found) {
    if (orgs.length === 0) throw new Error("The access token reaches no organisation. Nothing was connected.");
    if (pinned) throw new Error(`The access token does not reach organisation ${pinned} (it reaches ${orgs.map((o) => o.slug).join(", ")}). Nothing was connected.`);
    throw new Error(`The access token reaches ${orgs.length} organisations (${orgs.map((o) => `${o.name} = ${o.slug}`).join(", ")}); give the organisation slug so the label is bound to exactly one. Nothing was connected.`);
  }
  if (existing?.supabaseOrg && existing.supabaseOrg.slug !== found.slug) {
    throw new Error(`"${label}" is bound to organisation ${existing.supabaseOrg.slug}; disconnect it first to bind the label to another organisation.`);
  }
  const email = ((await api.profile().catch(() => null))?.primary_email ?? "").toLowerCase();

  // Switching a label from OAuth: end its old authorisation (best effort; it may already be gone).
  if (existing?.refresh_token && !supabasePat(existing)) await revokeSupabaseToken(existing.refresh_token).catch(() => false);
  const record = connectedAccountRecord(
    { label, email, refresh_token: "", scopes: ["access-token"], provider: "supabase", supabaseOrg: { slug: found.slug, name: found.name } },
    existing,
  );
  await upsertAccount({ ...record, secrets: { accessToken: token } });
  await appendAudit({
    tool: existing ? "admin_reconnect" : "admin_connect",
    account: label,
    actor: admin,
    ...(email ? { email } : {}),
    note: `provider=supabase; org=${found.slug}; auth=access-token${sameAs && !form.get("token") ? `; token of ${sameAs}` : ""}`,
  }).catch(() => undefined);
  clearSupabaseTokens(label);
  return label;
}
