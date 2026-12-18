/**
 * SSRF guard for `put sourceUrl`: only https, never loopback, private,
 * link-local, CGNAT, multicast or otherwise reserved addresses, whether given
 * as an IP literal, as a local hostname or reached through DNS or a redirect.
 * Redirects are followed by hand (at most MAX_REDIRECTS) so every hop is
 * checked. A DNS answer that changes between the check and the connection
 * (rebinding) is not covered; the server also sends no credentials to the
 * source, so the exposure is limited to what an anonymous GET can reach.
 */
import { isIP } from "node:net";
import { lookup } from "node:dns/promises";

export const MAX_REDIRECTS = 5;

export type HostResolver = (host: string) => Promise<string[]>;

const dnsResolver: HostResolver = async (host) => (await lookup(host, { all: true, verbatim: true })).map((r) => r.address);
// Tests run without DNS: the default resolver is a no-op under Vitest; resolver tests install their own.
let resolver: HostResolver = process.env.VITEST ? async () => [] : dnsResolver;

/** Test seam (undefined restores the default). */
export function setHostResolver(r: HostResolver | undefined) {
  resolver = r ?? (process.env.VITEST ? async () => [] : dnsResolver);
}

function v4Blocked(ip: string): boolean {
  const p = ip.split(".").map(Number);
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = p as [number, number, number, number];
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && p[2] === 0) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
}

/** The eight 16-bit groups of an IPv6 address (`::`, a trailing dotted IPv4 and a zone id allowed), or null. */
function v6Groups(ip: string): number[] | null {
  let x = ip.toLowerCase().replace(/%.*$/, "");
  const dotted = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(x);
  if (dotted) {
    const p = dotted[2]!.split(".").map(Number);
    if (p.some((n) => !Number.isInteger(n) || n > 255)) return null;
    x = `${dotted[1]}${((p[0]! << 8) | p[1]!).toString(16)}:${((p[2]! << 8) | p[3]!).toString(16)}`;
  }
  const halves = x.split("::");
  if (halves.length > 2) return null;
  const part = (s: string) => (s ? s.split(":") : []);
  const head = part(halves[0]!);
  const tail = halves.length === 2 ? part(halves[1]!) : [];
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
  if (fill < 0 || (halves.length === 1 && head.length !== 8)) return null;
  const all = [...head, ...Array<string>(fill).fill("0"), ...tail];
  if (all.length !== 8 || all.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return null;
  return all.map((g) => parseInt(g, 16));
}

const embeddedV4 = (hi: number, lo: number) => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;

function v6Blocked(ip: string): boolean {
  const g = v6Groups(ip);
  if (!g) return true;
  const [a, b] = g as [number, number];
  const zeroTo = (n: number) => g.slice(0, n).every((v) => v === 0);
  // ::/96 (unspecified, loopback, IPv4-compatible): never a public destination.
  if (zeroTo(6)) return true;
  // ::ffff:0:0/96 (IPv4-mapped, in any spelling): as the IPv4 address it carries.
  if (zeroTo(5) && g[5] === 0xffff) return v4Blocked(embeddedV4(g[6]!, g[7]!));
  // 64:ff9b::/96 and 64:ff9b:1::/48 (NAT64) reach any IPv4 address through a translator; 2002::/16 (6to4) and
  // 2001::/32 (Teredo) embed one. 100::/64 discard, 2001:db8::/32 documentation.
  if (a === 0x64 && b === 0xff9b) return true;
  if (a === 0x2002 || (a === 0x2001 && b === 0) || (a === 0x2001 && b === 0xdb8) || (a === 0x100 && zeroTo(4))) return true;
  return (a & 0xfe00) === 0xfc00 || (a & 0xffc0) === 0xfe80 || (a & 0xff00) === 0xff00;
}

/** True for addresses a server-side fetch must never reach. */
export function isBlockedAddress(ip: string): boolean {
  const kind = isIP(ip);
  if (kind === 4) return v4Blocked(ip);
  if (kind === 6) return v6Blocked(ip);
  return true;
}

const LOCAL_SUFFIXES = [".localhost", ".local", ".internal", ".localdomain", ".home.arpa"];

/** Validate one URL (scheme, host name, IP literal, DNS answers); throws with a clear reason. */
export async function assertPublicHttpsUrl(raw: string | URL): Promise<URL> {
  let url: URL;
  try {
    url = new URL(String(raw));
  } catch {
    throw new Error(`sourceUrl is not a valid URL: ${String(raw)}`);
  }
  if (url.protocol !== "https:") throw new Error("sourceUrl must use https");
  if (url.username || url.password) throw new Error("sourceUrl must not contain credentials");
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!host || host === "localhost" || LOCAL_SUFFIXES.some((s) => host.endsWith(s)) || (!host.includes(".") && isIP(host) === 0)) {
    throw new Error(`sourceUrl host ${host || "(empty)"} is not a public internet host`);
  }
  if (isIP(host)) {
    if (isBlockedAddress(host)) throw new Error(`sourceUrl points at a private, loopback or reserved address (${host}); refused`);
    return url;
  }
  let addrs: string[];
  try {
    addrs = await resolver(host);
  } catch {
    throw new Error(`sourceUrl host ${host} does not resolve`);
  }
  const bad = addrs.find(isBlockedAddress);
  if (bad) throw new Error(`sourceUrl host ${host} resolves to a private, loopback or reserved address (${bad}); refused`);
  return url;
}

/**
 * Wrap `fetchImpl` for the source download of uploadFromUrl: every hop is checked, with manual redirects. Only the
 * source goes through it (whatever its host, googleapis.com included); the upload session uses the plain fetch.
 */
export function guardedSourceFetch(fetchImpl: typeof fetch): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const first = new URL(input instanceof Request ? input.url : String(input));
    let url = await assertPublicHttpsUrl(first);
    for (let hop = 0; ; hop++) {
      const res = await fetchImpl(url, { ...init, redirect: "manual" });
      const location = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
      if (!location) return res;
      if (hop >= MAX_REDIRECTS) throw new Error(`sourceUrl redirected more than ${MAX_REDIRECTS} times`);
      url = await assertPublicHttpsUrl(new URL(location, url));
    }
  }) as typeof fetch;
}
