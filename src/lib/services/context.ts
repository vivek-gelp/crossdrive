/** Builds the guarded ServiceApi for a stored account or for credentials being connected. */
import type { Account } from "../store";
import { ServiceApi } from "./http";
import { isOAuthService, oauthAccessToken } from "./oauth";
import type { ServiceCreds, ServiceDef } from "./types";

export function credsOf(account: Pick<Account, "secrets" | "service">): ServiceCreds {
  return { secrets: { ...account.secrets }, config: { ...account.service?.config } };
}

function resolve<T>(v: T | ((config: Record<string, string>) => T), config: Record<string, string>): T {
  return typeof v === "function" ? (v as (c: Record<string, string>) => T)(config) : v;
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
export function apiForAccount(def: ServiceDef, account: Account, opts: Omit<ApiOpts, "accessToken">): ServiceApi {
  const creds = credsOf(account);
  return apiFor(def, creds, {
    ...opts,
    secrets: [account.refresh_token, ...(opts.secrets ?? [])].filter(Boolean),
    ...(isOAuthService(def) ? { accessToken: () => oauthAccessToken(def, account) } : {}),
  });
}
