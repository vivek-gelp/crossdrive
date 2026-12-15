/** Builds the guarded ServiceApi for a stored account or for credentials being connected. */
import { createHash } from "node:crypto";
import type { Account } from "../store";
import { ServiceApi } from "./http";
import { defForAccount, isOAuthService, oauthAccessToken } from "./oauth";
import type { ServiceCreds, ServiceDef } from "./types";

export function credsOf(account: Pick<Account, "secrets" | "service">): ServiceCreds {
  return { secrets: { ...account.secrets }, config: { ...account.service?.config } };
}

function resolve<T>(v: T | ((config: Record<string, string>) => T), config: Record<string, string>): T {
  return typeof v === "function" ? (v as (c: Record<string, string>) => T)(config) : v;
}

const sessions = new Map<string, { headers: Record<string, string>; exp: number; redact: string[] }>();

/** Forget cached TokenAuth.session results (tests, and a reconnect with new credentials gets a new key anyway). */
export function clearSessionCache(): void {
  sessions.clear();
}

export interface ApiOpts {
  readOnly: boolean;
  allowDelete?: boolean;
  /** OAuth services: where the access token comes from (default: the stored account's grant). */
  accessToken?: () => Promise<string>;
  /** Extra values to redact from errors. */
  secrets?: string[];
  /** See ServiceApiOptions.onWriteAttempt. */
  onWriteAttempt?: () => void;
}

export function apiFor(def: ServiceDef, creds: ServiceCreds, opts: ApiOpts): ServiceApi {
  const hosts = resolve(def.apiHosts, creds.config).map((h) => h.toLowerCase());
  const auth = def.auth;
  const secretValues = [...Object.values(creds.secrets), ...(opts.secrets ?? [])];
  let token = creds.accessToken;
  const headers = async (): Promise<Record<string, string>> => {
    if (auth.kind === "token" && auth.session) {
      const key = `${def.id}|${createHash("sha256").update(JSON.stringify([creds.secrets, creds.config])).digest("hex")}`;
      let hit = sessions.get(key);
      if (!hit || hit.exp - 60_000 < Date.now()) {
        const boot = new ServiceApi({
          service: { id: def.id, name: def.name },
          baseUrl: resolve(def.apiBase, creds.config),
          hosts,
          headers: () => ({}),
          defaultHeaders: def.defaultHeaders,
          secrets: secretValues,
          readOnly: true,
          allowDelete: false,
          readOnlyPosts: def.readOnlyPosts,
          longRateLimit: def.longRateLimit,
        });
        const s = await auth.session(boot, creds);
        hit = { headers: s.headers, exp: Date.now() + s.ttlSec * 1000, redact: [...(s.redact ?? []), ...Object.values(s.headers).map((v) => v.replace(/^Bearer\s+/i, ""))] };
        sessions.set(key, hit);
      }
      for (const r of hit.redact) if (!secretValues.includes(r)) secretValues.push(r);
      return { ...auth.headers(creds), ...hit.headers };
    }
    if (auth.kind === "token") return auth.headers(creds);
    if (auth.kind === "steps") return {};
    if (!token && opts.accessToken) {
      token = await opts.accessToken();
      secretValues.push(token);
    }
    if (!token) throw new Error(`${def.name}: no access token`);
    const c = { ...creds, accessToken: token };
    return auth.headers ? auth.headers(c) : { Authorization: `Bearer ${token}` };
  };
  return new ServiceApi({
    service: { id: def.id, name: def.name },
    baseUrl: resolve(def.apiBase, creds.config),
    hosts,
    headers,
    defaultHeaders: def.defaultHeaders,
    secrets: secretValues,
    readOnly: opts.readOnly,
    allowDelete: opts.allowDelete === true,
    readOnlyPosts: def.readOnlyPosts,
    longRateLimit: def.longRateLimit,
    ...(auth.kind === "token" && auth.pathSecret ? { pathSecret: auth.pathSecret(creds) } : {}),
    ...(def.retryAfterInBody ? { retryAfterInBody: def.retryAfterInBody } : {}),
    ...(opts.onWriteAttempt ? { onWriteAttempt: opts.onWriteAttempt } : {}),
  });
}

/** The guarded client for a connected account. */
export function apiForAccount(service: ServiceDef, account: Account, opts: Omit<ApiOpts, "accessToken">): ServiceApi {
  // A token service's label that was signed in (ServiceDef.signIn) is called with that sign-in's access token.
  const def = defForAccount(service, account);
  const creds = credsOf(account);
  return apiFor(def, creds, {
    ...opts,
    secrets: [account.refresh_token, ...(opts.secrets ?? [])].filter(Boolean),
    ...(isOAuthService(def) ? { accessToken: () => oauthAccessToken(def, account) } : {}),
  });
}
