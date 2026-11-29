/**
 * LinkedIn REST helpers (Community Management API, learn.microsoft.com/linkedin/marketing): the pinned version,
 * error mapping, "little" text escaping, the bound author and the pages the member administers.
 */
import { z } from "zod";
import { ServiceHttpError, type ServiceApi } from "../http";
import type { ServiceCtx } from "../types";

export const LI = "LinkedIn";
export const LI_API_HOST = "api.linkedin.com";
/** initializeUpload hands back upload URLs on this host (images and documents: www.linkedin.com/dms-uploads/...). */
export const LI_UPLOAD_HOST = "www.linkedin.com";
export const LI_API = `https://${LI_API_HOST}/rest`;
export const LI_AUTHORIZE = "https://www.linkedin.com/oauth/v2/authorization";
export const LI_TOKEN = "https://www.linkedin.com/oauth/v2/accessToken";

/**
 * The Marketing API version every call sends (LinkedIn-Version: YYYYMM). LinkedIn ships a version a month and supports
 * each for at least a year, then answers 426 NONEXISTENT_VERSION. Bump this to the current month (and re-run the
 * tests against the changelog at learn.microsoft.com/linkedin/marketing/integrations/recent-changes) at least every
 * 10 months; linkedin.test.ts fails once it is older than that.
 */
export const LI_VERSION = "202611";

/** Months between the pinned version and `now`. */
export function versionAgeMonths(now = new Date(), version = LI_VERSION): number {
  const y = Number(version.slice(0, 4));
  const m = Number(version.slice(4, 6));
  return (now.getUTCFullYear() - y) * 12 + (now.getUTCMonth() + 1 - m);
}

export const LI_HEADERS = { "LinkedIn-Version": LI_VERSION, "X-Restli-Protocol-Version": "2.0.0", Accept: "application/json" };

/** Development tier: 500 calls per app and 100 per member, per 24 hours. */
export const DAILY_LIMIT_WORDS =
  "LinkedIn's daily call limit is used up: the app's (500 calls a day on the Development tier) or this member's (100 a day); LinkedIn's answer does not say which. It resets at midnight UTC. Nothing was retried";

/** One LinkedIn call with LinkedIn's failures put in plain words. */
export async function li<T>(p: Promise<T>, what: string, need?: string): Promise<T> {
  try {
    return await p;
  } catch (e) {
    if (!(e instanceof ServiceHttpError)) throw e;
    const m = e.message;
    if (e.status === 401) throw new Error(`${LI}: the sign-in was refused while ${what} (401). Reconnect LinkedIn on /connect (Reconnect on the label's card). Nothing more was done.`);
    if (e.status === 403) throw new Error(`${LI}: not allowed while ${what} (403)${need ? `: this needs the ${need} permission (Community Management API product on the app) and an admin role on the page` : ""}. ${m}`);
    if (e.status === 429) throw new Error(`${LI}: ${DAILY_LIMIT_WORDS}. (${what})`);
    if (e.status === 426 || /NONEXISTENT_VERSION|VERSION_MISSING/.test(m)) {
      throw new Error(`${LI}: LinkedIn no longer accepts API version ${LI_VERSION}, which this Crossdrive release pins. Update Crossdrive (the maintainer bumps LI_VERSION in src/lib/services/linkedin/api.ts). Nothing was done.`);
    }
    if (e.status === 404) throw new Error(`${LI}: not found while ${what} (404). ${m}`);
    throw e;
  }
}

export const enc = (urn: string) => encodeURIComponent(urn);

export const POST_URN_RE = /^urn:li:(share|ugcPost):\d{1,30}$/;
export const postUrnArg = z.string().regex(POST_URN_RE, "a post URN like urn:li:share:7123... or urn:li:ugcPost:7123...").describe("Post URN (urn:li:share:… or urn:li:ugcPost:…), from linkedin_posts or a create result");

export const shareUrl = (urn: string) => `https://www.linkedin.com/feed/update/${urn}/`;

// ---- little text format ------------------------------------------------------------

/** Characters little reserves; each is escaped with a backslash to be plain text (little-text-format, "Text"). */
export const LITTLE_RESERVED = ["\\", "|", "{", "}", "@", "[", "]", "(", ")", "<", ">", "#", "*", "_", "~"];
const RESERVED_RE = /[\\|{}@[\]()<>#*_~]/g;

export function escapeLittle(text: string): string {
  return text.replace(RESERVED_RE, (c) => `\\${c}`);
}

/**
 * Plain text to little: everything escaped, so nothing turns into a mention by accident; `#word` (at the start or after
 * a space) becomes a real hashtag via the hashtag template. Mentions are not supported in this release.
 */
export function toLittle(text: string): string {
  const out: string[] = [];
  let last = 0;
  for (const m of text.matchAll(/(^|\s)#([\p{L}\p{N}_]{1,100})/gu)) {
    const start = m.index! + m[1]!.length;
    out.push(escapeLittle(text.slice(last, start)), `{hashtag|\\#|${escapeLittle(m[2]!)}}`);
    last = start + 1 + m[2]!.length;
  }
  out.push(escapeLittle(text.slice(last)));
  return out.join("");
}

/** little back to readable text for results (templates and escapes undone). */
export function fromLittle(text: string): string {
  return text.replace(/\{hashtag\|\\?[#＃]\|([^}]*)\}/g, "#$1").replace(/@\[([^\]]*)\]\([^)]*\)/g, "@$1").replace(/\\([\\|{}@[\]()<>#*_~])/g, "$1");
}

// ---- who posts ---------------------------------------------------------------------

export interface Author {
  urn: string;
  kind: "organization" | "person";
  name: string;
  vanityName?: string;
}

export interface Page {
  id: string;
  urn: string;
  name: string;
  vanityName?: string;
}

type Obj = Record<string, unknown>;
const str = (v: unknown) => (typeof v === "string" ? v : undefined);

export async function me(api: ServiceApi): Promise<{ id: string; name: string; vanityName?: string }> {
  const r = await li(api.get<Obj>(`https://${LI_API_HOST}/v2/me`), "reading the signed-in member", "r_basicprofile");
  const id = str(r.id);
  if (!id) throw new Error(`${LI}: the member profile has no id.`);
  const name = [str(r.localizedFirstName), str(r.localizedLastName)].filter(Boolean).join(" ") || id;
  return { id, name, ...(str(r.vanityName) ? { vanityName: str(r.vanityName) } : {}) };
}

/** Pages the signed-in member administers (ADMINISTRATOR, APPROVED), at most 10, each looked up singly (no BATCH_GET on the Development tier). */
export async function adminPages(api: ServiceApi): Promise<Page[]> {
  const acl = await li(api.get<{ elements?: Obj[] }>("organizationAcls", { q: "roleAssignee", role: "ADMINISTRATOR", state: "APPROVED", count: 20 }), "listing the pages you administer", "rw_organization_admin");
  const urns = [...new Set((acl.elements ?? []).map((e) => str(e.organization) ?? str(e.organizationTarget)).filter((u): u is string => !!u && /^urn:li:organization:\d+$/.test(u)))].slice(0, 10);
  const out: Page[] = [];
  for (const urn of urns) {
    const id = urn.split(":").pop()!;
    const o = await li(api.get<Obj>(`organizations/${id}`), `reading page ${id}`, "rw_organization_admin");
    out.push({ id, urn, name: str(o.localizedName) ?? id, ...(str(o.vanityName) ? { vanityName: str(o.vanityName) } : {}) });
  }
  return out;
}

export function pageNames(pages: Page[]): string {
  return pages.map((p) => `${p.name} (page:${p.vanityName ?? p.id})`).join(", ") || "none";
}

/** Resolve the connect-time choice: "me", "page:<vanity or id>", or nothing (the only administered page). */
export async function resolveTarget(api: ServiceApi, target?: string): Promise<Author & { memberUrn: string }> {
  const member = await me(api);
  const memberUrn = `urn:li:person:${member.id}`;
  if (target === "me") return { urn: memberUrn, kind: "person", name: member.name, ...(member.vanityName ? { vanityName: member.vanityName } : {}), memberUrn };
  const pages = await adminPages(api);
  const want = target?.startsWith("page:") ? target.slice(5).toLowerCase() : undefined;
  const pick = want ? pages.filter((p) => p.id === want || p.vanityName?.toLowerCase() === want) : pages;
  if (want && pick.length === 0) throw new Error(`${member.name} does not administer a page "${want}". Pages you administer: ${pageNames(pages)}. Use page:<vanity name or id>, or "me" for your own profile`);
  if (!want && pick.length === 0) throw new Error(`${member.name} administers no LinkedIn page. To post as yourself, connect again with "me" as the page`);
  if (pick.length > 1) throw new Error(`${member.name} administers several pages: ${pageNames(pages)}. Connect again and name the page (page:<vanity name or id>), one label per page`);
  const p = pick[0]!;
  return { urn: p.urn, kind: "organization", name: p.name, ...(p.vanityName ? { vanityName: p.vanityName } : {}), memberUrn };
}

/** The author this label is bound to (config from connect time; an unbound grant falls back to its only page). */
export async function boundAuthor(ctx: Pick<ServiceCtx, "api" | "config">): Promise<Author> {
  const c = ctx.config;
  if (c.authorUrn && (c.authorKind === "organization" || c.authorKind === "person")) return { urn: c.authorUrn, kind: c.authorKind, name: c.authorName ?? c.authorUrn, ...(c.vanityName ? { vanityName: c.vanityName } : {}) };
  const a = await resolveTarget(ctx.api);
  return { urn: a.urn, kind: a.kind, name: a.name, ...(a.vanityName ? { vanityName: a.vanityName } : {}) };
}

export function assertAuthor(author: Author, postAuthor: string | undefined, urn: string): void {
  // LinkedIn may return urn:li:company:<id> for an organization's posts.
  const norm = (u?: string) => (u ?? "").replace(/^urn:li:company:/, "urn:li:organization:");
  if (norm(postAuthor) !== norm(author.urn)) throw new Error(`${LI}: ${urn} was not posted by ${author.name} (the author this label is bound to); this label only works on its own posts. Nothing was done.`);
}

export interface LiPost {
  urn: string;
  author: string;
  text: string;
  visibility?: string;
  lifecycleState?: string;
  createdAt?: string;
  publishedAt?: string;
  url: string;
  content?: string;
  reshareOf?: string;
}

const iso = (v: unknown) => (typeof v === "number" ? new Date(v).toISOString() : undefined);

export function shapePost(p: Obj): LiPost {
  const urn = str(p.id) ?? "";
  const content = p.content as Obj | undefined;
  const kind = content ? (content.multiImage ? "images" : content.article ? "article" : content.media ? (String((content.media as Obj).id ?? "").includes(":document:") ? "document" : String((content.media as Obj).id ?? "").includes(":video:") ? "video" : "image") : Object.keys(content)[0]) : undefined;
  const text = fromLittle(str(p.commentary) ?? "");
  return {
    urn,
    author: str(p.author) ?? "",
    text: text.length > 3000 ? `${text.slice(0, 3000)}…` : text,
    ...(str(p.visibility) ? { visibility: str(p.visibility) } : {}),
    ...(str(p.lifecycleState) ? { lifecycleState: str(p.lifecycleState) } : {}),
    ...(iso(p.createdAt) ? { createdAt: iso(p.createdAt) } : {}),
    ...(iso(p.publishedAt) ? { publishedAt: iso(p.publishedAt) } : {}),
    url: shareUrl(urn),
    ...(kind ? { content: kind } : {}),
    ...(str((p.reshareContext as Obj | undefined)?.parent) ? { reshareOf: str((p.reshareContext as Obj).parent) } : {}),
  };
}

export async function getPost(api: ServiceApi, urn: string, view: "AUTHOR" | "READER" = "AUTHOR"): Promise<Obj> {
  return li(api.get<Obj>(`posts/${enc(urn)}`, { viewContext: view }), `reading post ${urn}`, "r_organization_social");
}
