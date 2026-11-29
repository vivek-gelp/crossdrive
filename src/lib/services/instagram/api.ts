/**
 * Instagram professional accounts through the Instagram API with Facebook Login / a Business System User
 * (graph.facebook.com, the same Graph client as the facebook service). One label is bound to one Instagram account:
 * the id from the connect form, or the one Instagram account linked to the Pages the token sees (checked on every
 * call). Media and comments are checked to belong to that account before anything is read or changed.
 * Publishing: container (POST /{ig}/media) -> status_code polling -> POST /{ig}/media_publish, with a bounded wait.
 * https://developers.facebook.com/docs/instagram-platform/content-publishing
 */
import { z } from "zod";
import { providerSleep } from "../../providers/env";
import type { ServiceApi } from "../http";
import { graph, GraphError, NUMERIC_ID, type Obj, type Paged } from "../facebook/graph";

export const IG = "Instagram";

export const mediaIdArg = z.string().trim().regex(NUMERIC_ID, "an Instagram media id (digits)").describe("Media id as instagram_media_list returns it");
export const commentIdArg = z.string().trim().regex(NUMERIC_ID, "an Instagram comment id (digits)").describe("Comment id as instagram_comments returns it");
export const containerIdArg = z.string().trim().regex(NUMERIC_ID, "a container id (digits)");

export const MAX_CAPTION = 2200;
export const MAX_HASHTAGS = 30;
export const captionArg = z.string().max(MAX_CAPTION).optional().describe(`Caption, at most ${MAX_CAPTION} characters and ${MAX_HASHTAGS} hashtags`);

export interface BoundIg {
  id: string;
  username: string | null;
}

interface PageWithIg {
  id: string;
  instagram_business_account?: { id: string; username?: string };
}

/** The Instagram account this label is bound to. */
export async function boundIg(api: ServiceApi, config: Record<string, string>): Promise<BoundIg> {
  if (config.igUserId) return { id: config.igUserId, username: null };
  let found: { id: string; username?: string }[];
  try {
    const r = await graph<Paged<PageWithIg>>(api, IG, "me/accounts", { query: { fields: "id,instagram_business_account{id,username}", limit: 25 }, need: "pages_show_list, instagram_basic", what: "the Instagram accounts this token can reach" });
    found = (r.data ?? []).flatMap((p) => (p.instagram_business_account ? [p.instagram_business_account] : []));
  } catch (e) {
    if (!(e instanceof GraphError && e.code === 100)) throw e;
    const me = await graph<PageWithIg>(api, IG, "me", { query: { fields: "id,instagram_business_account{id,username}" }, need: "instagram_basic" });
    found = me.instagram_business_account ? [me.instagram_business_account] : [];
  }
  const ids = [...new Map(found.map((a) => [a.id, a])).values()];
  if (ids.length === 1) return { id: ids[0]!.id, username: ids[0]!.username ?? null };
  if (ids.length === 0) throw new Error(`${IG}: this token reaches no Instagram professional account. Link the account to a Facebook Page and assign both to the System User, or enter the Instagram account id on /connect.`);
  throw new Error(`${IG}: this token reaches ${ids.length} Instagram accounts, so the label is not bound to one. Reconnect the label on /connect and enter the Instagram account id. Nothing was done.`);
}

export interface IgAccount {
  id: string;
  username?: string;
  name?: string;
  biography?: string;
  website?: string;
  followers_count?: number;
  follows_count?: number;
  media_count?: number;
}

/** The bound account with its username (for messages and ownership checks). */
export async function igAccount(api: ServiceApi, config: Record<string, string>, fields = "id,username"): Promise<IgAccount & { id: string }> {
  const b = await boundIg(api, config);
  const a = await graph<IgAccount>(api, IG, b.id, { query: { fields }, need: "instagram_basic", what: `Instagram account ${b.id}` });
  if (String(a.id) !== b.id) throw new Error(`${IG}: Meta answered for a different account than ${b.id}. Nothing was done.`);
  return { ...a, id: b.id };
}

export function igLabel(a: { id: string; username?: string | null }): string {
  return a.username ? `@${a.username} (Instagram ${a.id})` : `Instagram ${a.id}`;
}

export interface IgMedia {
  id: string;
  caption?: string;
  media_type?: string;
  media_product_type?: string;
  permalink?: string;
  timestamp?: string;
  like_count?: number;
  comments_count?: number;
  username?: string;
  owner?: { id?: string };
  children?: { data?: { id: string; media_type?: string }[] };
}

export const MEDIA_FIELDS = "id,caption,media_type,media_product_type,permalink,timestamp,like_count,comments_count";

/** Fetch a media item and refuse it unless it belongs to the bound account. */
export async function ownMedia(api: ServiceApi, acct: IgAccount & { id: string }, mediaId: string, fields = MEDIA_FIELDS): Promise<IgMedia> {
  const m = await graph<IgMedia>(api, IG, mediaId, { query: { fields: `${fields},owner,username` }, need: "instagram_basic", what: `media ${mediaId}` });
  const mine = m.owner?.id === acct.id || (!!acct.username && m.username === acct.username);
  if (!mine) throw new Error(`${IG}: media ${mediaId} does not belong to ${igLabel(acct)}, the only account this label may act on. Nothing was done.`);
  return m;
}

/** Fetch a comment and refuse it unless it is on the bound account's media. */
export async function ownComment(api: ServiceApi, acct: IgAccount & { id: string }, commentId: string): Promise<{ id: string; mediaId: string; hidden: boolean | null; username: string | null; permalink: string | null }> {
  const c = await graph<{ id: string; media?: { id: string }; hidden?: boolean; username?: string }>(api, IG, commentId, { query: { fields: "id,media{id},hidden,username" }, need: "instagram_manage_comments", what: `comment ${commentId}` });
  if (!c.media?.id) throw new Error(`${IG}: Meta did not say which media comment ${commentId} is on. Nothing was done.`);
  const m = await ownMedia(api, acct, c.media.id, "id,permalink");
  return { id: c.id, mediaId: c.media.id, hidden: c.hidden ?? null, username: c.username ?? null, permalink: m.permalink ?? null };
}

export function checkCaption(caption: string | undefined): void {
  const tags = (caption ?? "").match(/(^|\s)#[^\s#]+/g) ?? [];
  if (tags.length > MAX_HASHTAGS) throw new Error(`${IG}: the caption has ${tags.length} hashtags; Instagram allows at most ${MAX_HASHTAGS}. Nothing was done.`);
}

/** JPEG is the only image format Instagram publishes; warn when the URL does not look like one. */
export function jpegWarning(urls: string[]): string | undefined {
  const odd = urls.filter((u) => !/\.jpe?g$/i.test(new URL(u).pathname));
  return odd.length ? `${odd.length} image URL(s) do not end in .jpg or .jpeg; Instagram publishes JPEG images only and refuses other formats.` : undefined;
}

/** The content publishing limit (`GET /{ig}/content_publishing_limit`): refuse when the 24-hour quota is used up. */
export async function checkQuota(api: ServiceApi, igId: string): Promise<{ used: number; total: number }> {
  const r = await graph<Paged<{ quota_usage?: number; config?: { quota_total?: number; quota_duration?: number } }>>(api, IG, `${igId}/content_publishing_limit`, {
    query: { fields: "quota_usage,config" },
    need: "instagram_basic, instagram_content_publish",
    what: "the content publishing limit",
  });
  const d = r.data?.[0] ?? {};
  const used = d.quota_usage ?? 0;
  const total = d.config?.quota_total ?? 50;
  if (used >= total) throw new Error(`${IG}: this account has used its publishing limit (${used} of ${total} posts in the last 24 hours, counted by Meta). Try again later. Nothing was done.`);
  return { used, total };
}

export type ContainerStatus = "EXPIRED" | "ERROR" | "FINISHED" | "IN_PROGRESS" | "PUBLISHED";

export async function containerStatus(api: ServiceApi, id: string): Promise<{ status: ContainerStatus; detail: string | null }> {
  const r = await graph<{ id: string; status_code?: ContainerStatus; status?: string }>(api, IG, id, { query: { fields: "id,status_code,status" }, need: "instagram_content_publish", what: `container ${id}` });
  return { status: r.status_code ?? "IN_PROGRESS", detail: r.status ?? null };
}

/** The longest a publishing tool waits for Meta to process media (the route stops a slice at 240 s). */
export const MAX_WAIT_MS = 90_000;

/** Wait until every container is FINISHED, or the budget is spent. Throws on ERROR/EXPIRED/PUBLISHED. */
export async function waitFinished(api: ServiceApi, ids: string[], opts: { intervalMs: number; budgetMs?: number }): Promise<boolean> {
  const budget = opts.budgetMs ?? MAX_WAIT_MS;
  const started = Date.now();
  const pending = new Set(ids);
  for (let waited = 0; ; waited += opts.intervalMs) {
    for (const id of [...pending]) {
      const s = await containerStatus(api, id);
      if (s.status === "FINISHED") pending.delete(id);
      else if (s.status === "ERROR" || s.status === "EXPIRED") throw new Error(`${IG}: Meta could not process the media of container ${id} (${s.status}${s.detail ? `: ${s.detail}` : ""}). Check that the URL is public, https and in a supported format. Nothing was published.`);
      else if (s.status === "PUBLISHED") throw new Error(`${IG}: container ${id} is already published. Nothing was done.`);
    }
    if (!pending.size) return true;
    if (waited + opts.intervalMs > budget || Date.now() - started + opts.intervalMs > budget) return false;
    await providerSleep(opts.intervalMs);
  }
}

export interface PublishResult {
  account: string;
  published: boolean;
  mediaId: string | null;
  permalink: string | null;
  containerId: string | null;
  childContainerIds?: string[];
  note: string;
}

/** POST /{ig}/media_publish and read back the permalink. */
export async function publishContainer(api: ServiceApi, acct: IgAccount & { id: string }, containerId: string): Promise<PublishResult> {
  const r = await graph<{ id: string }>(api, IG, `${acct.id}/media_publish`, { method: "POST", body: { creation_id: containerId }, need: "instagram_content_publish", what: "publishing" });
  const m = await graph<IgMedia>(api, IG, r.id, { query: { fields: "id,permalink" } }).catch(() => undefined);
  return { account: igLabel(acct), published: true, mediaId: r.id, permalink: m?.permalink ?? null, containerId, note: "Published." };
}

export function stillProcessing(acct: IgAccount & { id: string }, containerId: string): PublishResult {
  return {
    account: igLabel(acct),
    published: false,
    mediaId: null,
    permalink: null,
    containerId,
    note: `Still processing; call instagram_media_publish_finish with containerId ${containerId} in a minute or two (Meta keeps the container for 24 hours). Nothing is visible yet.`,
  };
}

/** Create one media container. */
export async function createContainer(api: ServiceApi, igId: string, body: Obj): Promise<string> {
  const r = await graph<{ id: string }>(api, IG, `${igId}/media`, { method: "POST", body, need: "instagram_content_publish", what: "the media container" });
  return r.id;
}

export type { Obj };
