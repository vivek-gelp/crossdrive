import { env, envName, resolveBaseUrl, type EnvSource } from "./config";

/**
 * Optional public website (docs/signup.md): CROSSDRIVE_PUBLIC_SITE names a second domain of the same deployment, such
 * as https://crossdrive.example.com. On that host the home page is the product site (sign-up, screenshots) and every
 * owner, admin and API route redirects to CROSSDRIVE_BASE_URL, which stays the OAuth issuer and the MCP address.
 */

/** Why CROSSDRIVE_PUBLIC_SITE cannot be used as set (names only), or null when it is unset or fine. */
export function publicSiteProblem(src: EnvSource = process.env): string | null {
  const raw = env("PUBLIC_SITE", src)?.trim();
  if (!raw) return null;
  const name = envName("PUBLIC_SITE");
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return `${name} is not a valid URL; use an https origin such as https://crossdrive.example.com`;
  }
  if (u.protocol !== "https:") return `${name} must use https`;
  if (u.username || u.password || u.search || u.hash || (u.pathname !== "/" && u.pathname !== "")) {
    return `${name} must be an origin only (https://host), without a path, query or credentials`;
  }
  let base: string | null = null;
  try {
    base = new URL(resolveBaseUrl(src).url).host;
  } catch {
    /* an unparsable base URL is reported elsewhere */
  }
  if (base === u.host) return `${name} must be a different host from ${envName("BASE_URL")}`;
  return null;
}

/** The validated public-site origin (no trailing slash), or null when unset or invalid. */
export function publicSiteOrigin(src: EnvSource = process.env): string | null {
  const raw = env("PUBLIC_SITE", src)?.trim();
  if (!raw || publicSiteProblem(src)) return null;
  return new URL(raw).origin;
}

/** True when `host` (a Host header value) is the public site's host. */
export function isPublicSiteHost(host: string | null | undefined): boolean {
  const site = publicSiteOrigin();
  if (!site || !host) return false;
  return host.trim().toLowerCase().replace(/:443$/, "") === new URL(site).host;
}

/** True when the request was addressed to the public site. Vercel sets Host to the domain the visitor used. */
export function isPublicSiteRequest(h: Headers): boolean {
  return isPublicSiteHost(h.get("host"));
}

const OWNER_PREFIXES = ["/connect", "/outbox", "/upload", "/stats", "/signups", "/oauth", "/.well-known", "/api/stats"];
const OWNER_PAGES = new Set(["/setup", "/health"]);
const SITE_API = new Set(["/api/signup"]);

/** Paths for the middleware matcher: every owner route above, so the public host can send it to the instance. */
export const OWNER_ROUTE_MATCHER = [...OWNER_PREFIXES.map((p) => `${p}/:path*`), ...OWNER_PAGES];

function isOwnerPath(pathname: string): boolean {
  const p = pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
  if (SITE_API.has(p)) return false;
  return OWNER_PAGES.has(p) || OWNER_PREFIXES.some((x) => p === x || p.startsWith(`${x}/`));
}

/** Where an owner route requested on the public host belongs (same path on the base URL), else null. */
export function publicSiteRedirect(pathname: string, search: string, host: string | null): string | null {
  if (!isPublicSiteHost(host) || !isOwnerPath(pathname)) return null;
  return `${resolveBaseUrl().url}${pathname}${search}`;
}
