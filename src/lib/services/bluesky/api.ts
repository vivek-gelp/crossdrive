/**
 * Bluesky (AT Protocol) helpers: the session made from an app password, hosts, error mapping, grapheme and byte counts,
 * rich-text facets (UTF-8 byte offsets), post references and the shapes tools return. Every call goes to the account's
 * PDS (`/xrpc/<method>`), which proxies app.bsky.* reads to the AppView itself.
 */
import { z } from "zod";
import { ServiceHttpError, type ServiceApi } from "../http";
import type { ServiceCreds, ServiceCtx } from "../types";

export const BSKY = "Bluesky";
export const DEFAULT_PDS = "bsky.social";
export const MAX_GRAPHEMES = 300;
export const MAX_TEXT_BYTES = 3000;
export const MAX_IMAGES = 4;
/** app.bsky.embed.images: each blob at most 2,000,000 bytes (lexicon maxSize). */
export const MAX_IMAGE_BYTES = 2_000_000;
export const MAX_ALT = 2000;
export const SESSION_PATH = "/xrpc/com.atproto.server.createSession";

const LABEL_RE = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/;

/** A public DNS name (not an IP address, no port, not a local or internal name). */
export function publicHost(v: string | undefined): string | undefined {
  const h = (v ?? "").trim().toLowerCase();
  if (!LABEL_RE.test(h)) return undefined;
  if (/\.(local|localhost|internal|lan|home|corp|test|invalid|example)$/.test(h) || h === "localhost") return undefined;
  return h;
}

export const IDENTIFIER_RE = /^(did:(plc|web):[A-Za-z0-9._:%-]{1,200}|@?[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)+)$/;
export const APP_PASSWORD_RE = /^[A-Za-z0-9]{4}(-[A-Za-z0-9]{4}){3}$/;

/** The host the account was entered with (where the session is created). */
export const enteredHost = (config: Record<string, string>) => publicHost(config.pds) ?? DEFAULT_PDS;
/** The host the account's repository lives on (from its DID document), when it differs from the entered one. */
export const apiHost = (config: Record<string, string>) => publicHost(config.pdsHost) ?? enteredHost(config);
export const apiHosts = (config: Record<string, string>) => [...new Set([enteredHost(config), apiHost(config)])];

const b64json = (part: string | undefined): Record<string, unknown> => {
  try {
    return JSON.parse(Buffer.from((part ?? "").replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8")) as Record<string, unknown>;
  } catch {
    return {};
  }
};

/** TokenAuth.session: an app password becomes an access JWT (about two hours); createSession is limited to 30 per 5 minutes and 300 per day per account, so it is cached. */
export async function createSession(api: ServiceApi, creds: ServiceCreds) {
  if (creds.config.pds && !publicHost(creds.config.pds)) throw new Error(`${BSKY}: the PDS host "${creds.config.pds}" is not a public host name. Nothing was done.`);
  const host = enteredHost(creds.config);
  const identifier = (creds.config.identifier ?? "").replace(/^@/, "").toLowerCase();
  let r: { accessJwt?: string; refreshJwt?: string; active?: boolean; status?: string };
  try {
    r = await api.request("POST", `https://${host}${SESSION_PATH}`, { json: { identifier, password: creds.secrets.appPassword ?? "" } });
  } catch (e) {
    if (!(e instanceof ServiceHttpError)) throw e;
    if (e.status === 401 || e.status === 400) throw new Error(`${BSKY}: ${host} refused the handle and app password (${e.status}). Check the handle and create a new app password in Bluesky (Settings, Privacy and security, App passwords); an account password does not work.`);
    if (e.status === 429) throw new Error(`${BSKY}: too many sign-ins for this account (limit: 30 per 5 minutes and 300 per day). Try again later. Nothing was done.`);
    throw e;
  }
  if (!r.accessJwt) throw new Error(`${BSKY}: ${host} returned no session.`);
  if (r.active === false) throw new Error(`${BSKY}: this account is ${r.status ?? "not active"}. Nothing was done.`);
  const exp = Number(b64json(r.accessJwt.split(".")[1]).exp);
  const left = Number.isFinite(exp) ? exp - Date.now() / 1000 - 300 : 1800;
  return { headers: { Authorization: `Bearer ${r.accessJwt}` }, ttlSec: Math.max(60, Math.min(3300, Math.floor(left))), redact: [r.accessJwt, ...(r.refreshJwt ? [r.refreshJwt] : [])] };
}

/** One Bluesky call with its failures put in plain words. */
export async function bsky<T>(p: Promise<T>, what: string): Promise<T> {
  try {
    return await p;
  } catch (e) {
    if (!(e instanceof ServiceHttpError)) throw e;
    const m = e.message;
    if (e.status === 401 || /ExpiredToken|InvalidToken|AuthenticationRequired/.test(m)) throw new Error(`${BSKY}: the sign-in was refused while ${what} (${e.status}). If the app password was revoked, create a new one and Reconnect on /connect. ${m}`);
    if (e.status === 403) throw new Error(`${BSKY}: not allowed while ${what} (403). ${m}`);
    if (e.status === 404) throw new Error(`${BSKY}: not found while ${what} (404). ${m}`);
    if (e.status === 413) throw new Error(`${BSKY}: the file is too large for Bluesky while ${what} (413). Images may be at most ${MAX_IMAGE_BYTES / 1_000_000} MB.`);
    if (e.status === 429) throw new Error(`${BSKY}: rate limit reached while ${what} (429): writes are limited to 5,000 points an hour and 35,000 a day (a post costs 3). Try again later. Nothing was retried.`);
    throw e;
  }
}

export const xrpc = (method: string) => `xrpc/${method}`;

// ---- text: graphemes, bytes, facets -------------------------------------------------

const segmenter = new Intl.Segmenter("und", { granularity: "grapheme" });
export const graphemes = (text: string): number => [...segmenter.segment(text)].length;
export const utf8 = (text: string): number => new TextEncoder().encode(text).length;

export function checkText(text: string, what = "the text"): void {
  const g = graphemes(text);
  if (g > MAX_GRAPHEMES) throw new Error(`${BSKY}: ${what} is ${g} characters (graphemes); Bluesky allows ${MAX_GRAPHEMES}. Shorten it. Nothing was done.`);
  if (utf8(text) > MAX_TEXT_BYTES) throw new Error(`${BSKY}: ${what} is ${utf8(text)} bytes; Bluesky allows ${MAX_TEXT_BYTES}. Shorten it. Nothing was done.`);
}

export interface Detected {
  kind: "mention" | "link" | "tag";
  /** UTF-8 byte offsets into the text (end exclusive). */
  byteStart: number;
  byteEnd: number;
  /** Handle without @, the URL, or the tag without #. */
  value: string;
}

const MENTION_RE = /(^|\s|\()@([a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)+)(?![a-zA-Z0-9-])/g;
const URL_RE = /(^|\s|\()(https?:\/\/[^\s]+)/g;
const TAG_RE = /(^|\s)[#＃](?!️)([^\s­⁠ ​‌‍⃢]*[^\d\s\p{P}­⁠ ​‌‍⃢]+[^\s­⁠ ​‌‍⃢]*)/gu;

const bytesBefore = (text: string, index: number) => utf8(text.slice(0, index));

/** Mentions (@handle.tld), https links and #tags with their UTF-8 byte ranges. Bare domains are not linked. */
export function detectFacets(text: string): Detected[] {
  const out: Detected[] = [];
  for (const m of text.matchAll(MENTION_RE)) {
    const start = m.index! + m[1]!.length;
    const handle = m[2]!;
    out.push({ kind: "mention", byteStart: bytesBefore(text, start), byteEnd: bytesBefore(text, start + 1 + handle.length), value: handle.toLowerCase() });
  }
  for (const m of text.matchAll(URL_RE)) {
    let url = m[2]!;
    const start = m.index! + m[1]!.length;
    url = url.replace(/[.,;:!?]+$/, "");
    while (url.endsWith(")") && (url.match(/\)/g) ?? []).length > (url.match(/\(/g) ?? []).length) url = url.slice(0, -1).replace(/[.,;:!?]+$/, "");
    try {
      if (!/^https?:$/.test(new URL(url).protocol)) continue;
    } catch {
      continue;
    }
    out.push({ kind: "link", byteStart: bytesBefore(text, start), byteEnd: bytesBefore(text, start + url.length), value: url });
  }
  for (const m of text.matchAll(TAG_RE)) {
    const tag = m[2]!.replace(/\p{P}+$/u, "");
    if (!tag || graphemes(tag) > 64) continue;
    const start = m.index! + m[1]!.length;
    const hashLen = text[start]!.length;
    out.push({ kind: "tag", byteStart: bytesBefore(text, start), byteEnd: bytesBefore(text, start + hashLen + tag.length), value: tag });
  }
  return out.sort((a, b) => a.byteStart - b.byteStart);
}

export interface Facet {
  index: { byteStart: number; byteEnd: number };
  features: Array<{ $type: "app.bsky.richtext.facet#mention"; did: string } | { $type: "app.bsky.richtext.facet#link"; uri: string } | { $type: "app.bsky.richtext.facet#tag"; tag: string }>;
}

/** Facets for a text; mentions are resolved to DIDs, and one that does not resolve stays plain text (and is listed). */
export async function buildFacets(api: ServiceApi, text: string): Promise<{ facets: Facet[]; unresolved: string[] }> {
  const facets: Facet[] = [];
  const unresolved: string[] = [];
  const cache = new Map<string, string | undefined>();
  for (const d of detectFacets(text)) {
    const index = { byteStart: d.byteStart, byteEnd: d.byteEnd };
    if (d.kind === "link") facets.push({ index, features: [{ $type: "app.bsky.richtext.facet#link", uri: d.value }] });
    else if (d.kind === "tag") facets.push({ index, features: [{ $type: "app.bsky.richtext.facet#tag", tag: d.value }] });
    else {
      if (!cache.has(d.value)) cache.set(d.value, await resolveHandle(api, d.value));
      const did = cache.get(d.value);
      if (did) facets.push({ index, features: [{ $type: "app.bsky.richtext.facet#mention", did }] });
      else unresolved.push(`@${d.value}`);
    }
  }
  return { facets, unresolved };
}

export async function resolveHandle(api: ServiceApi, handle: string): Promise<string | undefined> {
  try {
    const r = await api.get<{ did?: string }>(xrpc("com.atproto.identity.resolveHandle"), { handle });
    return r.did;
  } catch (e) {
    if (e instanceof ServiceHttpError && (e.status === 400 || e.status === 404)) return undefined;
    return bsky(Promise.reject(e), `resolving @${handle}`);
  }
}

// ---- the account and posts ----------------------------------------------------------

export interface Me {
  did: string;
  handle: string;
}

/** The label's DID and handle (from config at connect time, else one getSession call). */
export async function me(ctx: Pick<ServiceCtx, "api" | "config">): Promise<Me> {
  if (ctx.config.did?.startsWith("did:") && ctx.config.handle) return { did: ctx.config.did, handle: ctx.config.handle };
  const s = await bsky(ctx.api.get<{ did?: string; handle?: string }>(xrpc("com.atproto.server.getSession")), "reading the session");
  if (!s.did) throw new Error(`${BSKY}: the session has no DID.`);
  return { did: s.did, handle: s.handle ?? s.did };
}

export interface StrongRef {
  uri: string;
  cid: string;
}

const AT_URI_RE = /^at:\/\/(did:[a-z0-9:._%-]+|[A-Za-z0-9.-]+)\/app\.bsky\.feed\.post\/[A-Za-z0-9._~-]{1,512}$/;
const WEB_URL_RE = /^https:\/\/bsky\.app\/profile\/([^/\s]+)\/post\/([A-Za-z0-9._~-]{1,512})\/?$/;

export const postRefArg = z
  .string()
  .max(600)
  .refine((v) => AT_URI_RE.test(v) || WEB_URL_RE.test(v), "an at:// post URI or a https://bsky.app/profile/<handle>/post/<id> link")
  .describe("A post: its at:// URI (from bluesky_posts, bluesky_thread or a notification) or its https://bsky.app/profile/<handle>/post/<id> link");

/** The at:// URI of a post reference (a bsky.app link names the author by handle or DID). */
export async function postUri(api: ServiceApi, ref: string): Promise<string> {
  const w = WEB_URL_RE.exec(ref);
  if (!w) return ref;
  const who = w[1]!.replace(/^@/, "");
  const did = who.startsWith("did:") ? who : await resolveHandle(api, who.toLowerCase());
  if (!did) throw new Error(`${BSKY}: could not find the account ${who}. Nothing was done.`);
  return `at://${did}/app.bsky.feed.post/${w[2]}`;
}

type Obj = Record<string, unknown>;
const str = (v: unknown) => (typeof v === "string" ? v : undefined);
const num = (v: unknown) => (typeof v === "number" ? v : undefined);

export function webUrl(uri: string, handle: string): string {
  const rkey = uri.split("/").pop() ?? "";
  return `https://bsky.app/profile/${handle}/post/${rkey}`;
}

export interface PostView {
  uri: string;
  cid: string;
  url: string;
  author: { did: string; handle: string; displayName?: string };
  text: string;
  createdAt?: string;
  replyTo?: string;
  likes?: number;
  reposts?: number;
  replies?: number;
  quotes?: number;
  media?: string;
  viewer?: { liked: boolean; reposted: boolean };
}

export function shapePost(p: Obj): PostView {
  const author = (p.author ?? {}) as Obj;
  const record = (p.record ?? {}) as Obj;
  const handle = str(author.handle) ?? str(author.did) ?? "";
  const uri = str(p.uri) ?? "";
  const embed = p.embed as Obj | undefined;
  const type = str(embed?.$type)?.replace("app.bsky.embed.", "").replace("#view", "");
  const viewer = p.viewer as Obj | undefined;
  const text = str(record.text) ?? "";
  return {
    uri,
    cid: str(p.cid) ?? "",
    url: webUrl(uri, handle),
    author: { did: str(author.did) ?? "", handle, ...(str(author.displayName) ? { displayName: str(author.displayName) } : {}) },
    text: text.length > 3000 ? `${text.slice(0, 3000)}…` : text,
    ...(str(record.createdAt) ? { createdAt: str(record.createdAt) } : {}),
    ...(str((record.reply as Obj | undefined)?.parent && ((record.reply as Obj).parent as Obj).uri) ? { replyTo: str(((record.reply as Obj).parent as Obj).uri) } : {}),
    ...(num(p.likeCount) !== undefined ? { likes: num(p.likeCount) } : {}),
    ...(num(p.repostCount) !== undefined ? { reposts: num(p.repostCount) } : {}),
    ...(num(p.replyCount) !== undefined ? { replies: num(p.replyCount) } : {}),
    ...(num(p.quoteCount) !== undefined ? { quotes: num(p.quoteCount) } : {}),
    ...(type ? { media: type } : {}),
    ...(viewer ? { viewer: { liked: !!viewer.like, reposted: !!viewer.repost } } : {}),
  };
}

/** One post's view (counts, viewer state) by at:// URI. */
export async function getPostView(api: ServiceApi, uri: string): Promise<Obj> {
  const r = await bsky(api.get<{ posts?: Obj[] }>(xrpc("app.bsky.feed.getPosts"), { uris: uri }), `reading ${uri}`);
  const p = r.posts?.[0];
  if (!p || !str(p.cid)) throw new Error(`${BSKY}: the post ${uri} was not found (deleted, or its author blocked this account). Nothing was done.`);
  return p;
}

export const strongRef = (p: Obj): StrongRef => ({ uri: String(p.uri), cid: String(p.cid) });

/** The thread root of a post (itself when it is not a reply), for a reply's `root`. */
export function rootOf(p: Obj): StrongRef {
  const reply = (p.record as Obj | undefined)?.reply as { root?: StrongRef } | undefined;
  return reply?.root?.uri && reply.root.cid ? { uri: reply.root.uri, cid: reply.root.cid } : strongRef(p);
}

export const LANG_RE = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/;
export const CONTENT_LABELS = ["sexual", "nudity", "porn", "graphic-media"] as const;
