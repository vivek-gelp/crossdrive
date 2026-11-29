/**
 * In-memory fake of the Instagram API with Facebook Login surface the instagram_* tools use (graph.facebook.com/v27.0
 * only, token in `Authorization: Bearer`, Graph-style errors). Containers: POST /{ig}/media creates one whose
 * status_code is IN_PROGRESS for `processingPolls` status reads, then FINISHED; POST /{ig}/media_publish turns a
 * FINISHED container into media. Every request is recorded; writes() counts every non-GET.
 *
 * Account 17841400000000001 @acmecafe (linked to Page 1000000000001). Media ...01 (FEED image) with comments by
 * @dana (with a reply) and by the account itself; ...02 a reel; ...99 belongs to @someoneelse. Container
 * 17950000000000001 is processed and ready to publish.
 */
import { fakeToken } from "../../../testing/fake-token";

type Obj = Record<string, unknown>;

export const IG_TOKEN = fakeToken("", "EAAFake", "InstagramSystemUserTokenForTests", "0011223344556677AbCd");
export const IG_ID = "17841400000000001";
export const IG_PAGE = "1000000000001";
export const MEDIA = "18000000000000001";
export const REEL = "18000000000000002";
export const FOREIGN_MEDIA = "18000000000000099";
export const COMMENT = "17900000000000001";
export const OWN_COMMENT = "17900000000000003";
export const FOREIGN_COMMENT = "17900000000000099";
export const READY_CONTAINER = "17950000000000001";

export interface FakeIgRequest {
  method: string;
  path: string;
  query: Record<string, string>;
  body: Obj;
  token: string;
}

export interface FakeInstagram {
  fetch: typeof fetch;
  requests: FakeIgRequest[];
  hosts: Set<string>;
  writes(): FakeIgRequest[];
  containers: Map<string, Obj>;
  media: Map<string, Obj>;
  comments: Map<string, Obj>;
  /** Accounts the token reaches through /me/accounts. */
  linked: { id: string; username: string }[];
  /** Status reads that answer IN_PROGRESS before a new container is FINISHED. */
  processingPolls: number;
  /** New containers end in this state instead of FINISHED. */
  finalStatus: "FINISHED" | "ERROR";
  quotaUsed: number;
  failNext: { count: number; status: number; error: Obj; headers?: Record<string, string> };
}

const ACCOUNT_METRICS = new Set(["reach", "views", "accounts_engaged", "total_interactions", "likes", "comments", "shares", "saves", "replies", "reposts", "follows_and_unfollows", "profile_links_taps"]);
const MEDIA_METRICS = new Set(["reach", "views", "likes", "comments", "shares", "saved", "total_interactions", "profile_visits", "follows", "ig_reels_avg_watch_time", "ig_reels_video_view_total_time", "replies"]);

export function fakeInstagram(): FakeInstagram {
  const requests: FakeIgRequest[] = [];
  const hosts = new Set<string>();
  let nextId = 17950000000000100n;
  const media = new Map<string, Obj>([
    [MEDIA, { id: MEDIA, caption: "Winter menu #soup", media_type: "IMAGE", media_product_type: "FEED", permalink: "https://www.instagram.com/p/AAA111/", timestamp: "2026-11-20T09:00:00+0000", like_count: 120, comments_count: 3, owner: IG_ID, username: "acmecafe" }],
    [REEL, { id: REEL, caption: "Behind the counter", media_type: "VIDEO", media_product_type: "REELS", permalink: "https://www.instagram.com/reel/BBB222/", timestamp: "2026-11-22T09:00:00+0000", like_count: 340, comments_count: 0, owner: IG_ID, username: "acmecafe" }],
    [FOREIGN_MEDIA, { id: FOREIGN_MEDIA, caption: "Not yours", media_type: "IMAGE", media_product_type: "FEED", permalink: "https://www.instagram.com/p/ZZZ999/", owner: "17841400000000999", username: "someoneelse" }],
  ]);
  const comments = new Map<string, Obj>([
    [COMMENT, { id: COMMENT, media: MEDIA, text: "Is the soup vegan?", username: "dana", timestamp: "2026-11-20T10:00:00+0000", like_count: 2, hidden: false }],
    ["17900000000000002", { id: "17900000000000002", media: MEDIA, parent: COMMENT, text: "Yes!", username: "acmecafe", timestamp: "2026-11-20T10:05:00+0000", like_count: 0, hidden: false }],
    [OWN_COMMENT, { id: OWN_COMMENT, media: MEDIA, text: "Thanks all", username: "acmecafe", timestamp: "2026-11-20T11:00:00+0000", like_count: 0, hidden: false }],
    [FOREIGN_COMMENT, { id: FOREIGN_COMMENT, media: FOREIGN_MEDIA, text: "elsewhere", username: "x", hidden: false }],
  ]);
  const containers = new Map<string, Obj>([[READY_CONTAINER, { id: READY_CONTAINER, status: "FINISHED", polls: 0, body: { image_url: "https://images.example.com/ready.jpg" } }]]);

  const json = (status: number, body: unknown, headers?: Record<string, string>) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
  const gerr = (status: number, code: number, message: string, sub?: number) => json(status, { error: { message, type: "OAuthException", code, ...(sub ? { error_subcode: sub } : {}), fbtrace_id: "AFakeIgTrace" } });
  const shapeComment = (c: Obj, withReplies: boolean): Obj => ({
    id: c.id,
    text: c.text,
    username: c.username,
    timestamp: c.timestamp,
    like_count: c.like_count,
    hidden: c.hidden,
    ...(withReplies ? { replies: { data: [...comments.values()].filter((r) => r.parent === c.id).map((r) => shapeComment(r, false)) } } : {}),
  });

  const f: FakeInstagram = {
    requests,
    hosts,
    containers,
    media,
    comments,
    linked: [{ id: IG_ID, username: "acmecafe" }],
    processingPolls: 0,
    finalStatus: "FINISHED",
    quotaUsed: 2,
    failNext: { count: 0, status: 400, error: {} },
    writes: () => requests.filter((r) => r.method !== "GET" && r.method !== "HEAD"),
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
      hosts.add(u.hostname);
      const method = (init?.method ?? "GET").toUpperCase();
      const auth = new Headers(init?.headers).get("authorization") ?? "";
      const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
      const body = typeof init?.body === "string" && init.body ? (JSON.parse(init.body) as Obj) : {};
      const query = Object.fromEntries(u.searchParams.entries());
      const path = u.pathname.replace(/^\/v27\.0\//, "");
      requests.push({ method, path, query, body, token });
      if (u.hostname !== "graph.facebook.com" || !u.pathname.startsWith("/v27.0/")) return gerr(404, 803, "Unknown path");
      if (query.access_token) return gerr(400, 100, "test: the token must not be in the query string");
      if (f.failNext.count > 0) {
        f.failNext.count--;
        return json(f.failNext.status, { error: f.failNext.error }, f.failNext.headers);
      }
      if (token !== IG_TOKEN) return gerr(400, 190, "Error validating access token: The session has been invalidated", 460);
      const fields = query.fields ?? "";
      const [id, edge] = path.split("/") as [string, string | undefined];

      if (id === "me" && edge === "accounts") return json(200, { data: f.linked.map((a, i) => ({ id: String(Number(IG_PAGE) + i), instagram_business_account: a })) });
      if (id === IG_ID) {
        if (!edge) return json(200, { id: IG_ID, username: "acmecafe", name: "Acme Cafe", biography: "Coffee and soup", website: "https://acme.example.com", followers_count: 2400, follows_count: 180, media_count: 2 });
        if (edge === "media" && method === "GET") {
          const list = [...media.values()].filter((m) => m.owner === IG_ID);
          const limit = Number(query.limit ?? 25);
          const start = query.after ? Number(query.after) : 0;
          return json(200, { data: list.slice(start, start + limit).map((m) => Object.fromEntries(Object.entries(m).filter(([k]) => k !== "owner"))), paging: start + limit < list.length ? { cursors: { after: String(start + limit) }, next: "https://graph.facebook.com/next" } : { cursors: {} } });
        }
        if (edge === "media" && method === "POST") {
          if (body.media_type === "CAROUSEL") {
            const kids = String(body.children ?? "").split(",").filter(Boolean);
            if (kids.length < 2 || kids.some((k) => containers.get(k)?.status !== "FINISHED")) return gerr(400, 9007, "Media ID is not available", 2207027);
          } else if (!body.image_url && !body.video_url) return gerr(400, 100, "(#100) image_url or video_url required");
          else if (body.image_url && !/\.jpe?g$/i.test(new URL(String(body.image_url)).pathname)) return gerr(400, 36003, "Only JPEG images are supported", 2207009);
          const cid = String(nextId++);
          containers.set(cid, { id: cid, status: "IN_PROGRESS", polls: f.processingPolls, body });
          return json(200, { id: cid });
        }
        if (edge === "media_publish" && method === "POST") {
          const c = containers.get(String(body.creation_id));
          if (!c) return gerr(400, 100, "Unsupported post request", 33);
          if (c.status !== "FINISHED") return gerr(400, 9007, "Media ID is not available", 2207027);
          c.status = "PUBLISHED";
          f.quotaUsed++;
          const mid = String(18000000000000100n + BigInt(media.size));
          media.set(mid, { id: mid, media_type: "IMAGE", media_product_type: "FEED", permalink: `https://www.instagram.com/p/NEW${media.size}/`, owner: IG_ID, username: "acmecafe" });
          return json(200, { id: mid });
        }
        if (edge === "content_publishing_limit") return json(200, { data: [{ quota_usage: f.quotaUsed, config: { quota_total: 50, quota_duration: 86400 } }] });
        if (edge === "insights") {
          const metrics = (query.metric ?? "").split(",");
          for (const m of metrics) if (!ACCOUNT_METRICS.has(m)) return gerr(400, 100, `(#100) metric[0] must be one of the following values: ${[...ACCOUNT_METRICS].join(", ")}`);
          if (query.metric_type !== "total_value" || query.period !== "day") return gerr(400, 100, "(#100) total_value and day are required here");
          if (Number(query.until) - Number(query.since) > 30 * 86400 + 86400) return gerr(400, 100, "(#100) The since and until range is too long");
          return json(200, { data: metrics.map((m) => ({ name: m, period: "day", title: m, total_value: { value: 77 } })) });
        }
        if (edge === "stories") return json(200, { data: [{ id: "18100000000000001", media_type: "IMAGE", media_product_type: "STORY", permalink: "https://www.instagram.com/stories/acmecafe/1/", timestamp: "2026-11-29T08:00:00+0000" }] });
        if (edge === "tags") return json(200, { data: [{ id: "18200000000000001", username: "dana", caption: "Lunch at @acmecafe", media_type: "IMAGE", permalink: "https://www.instagram.com/p/TAG1/", timestamp: "2026-11-25T12:00:00+0000" }], paging: {} });
        return gerr(400, 100, "test: unsupported account edge");
      }
      const m = media.get(id);
      if (m) {
        if (!edge) {
          const out: Obj = { ...m };
          delete out.owner;
          if (fields.includes("owner") && m.owner === IG_ID) out.owner = { id: IG_ID };
          return json(200, out);
        }
        if (m.owner !== IG_ID) return gerr(400, 10, "(#10) Application does not have permission for this action");
        if (edge === "comments") return json(200, { data: [...comments.values()].filter((c) => c.media === id && !c.parent).map((c) => shapeComment(c, fields.includes("replies"))), paging: {} });
        if (edge === "insights") {
          const metrics = (query.metric ?? "").split(",");
          for (const x of metrics) if (!MEDIA_METRICS.has(x)) return gerr(400, 100, `(#100) metric ${x} is not supported`);
          return json(200, { data: metrics.map((x) => ({ name: x, period: "lifetime", title: x, values: [{ value: 5 }] })) });
        }
      }
      const c = comments.get(id);
      if (c) {
        if (!edge && method === "GET") return json(200, { id, media: { id: c.media }, hidden: c.hidden, username: c.username });
        if (!edge && method === "POST") {
          if (typeof body.hide !== "boolean") return gerr(400, 100, "(#100) hide is required");
          c.hidden = body.hide;
          return json(200, { success: true });
        }
        if (edge === "replies" && method === "POST") {
          if (!body.message) return gerr(400, 100, "(#100) message is required");
          const rid = String(17900000000000100n + BigInt(comments.size));
          comments.set(rid, { id: rid, media: c.media, parent: id, text: body.message, username: "acmecafe", hidden: false });
          return json(200, { id: rid });
        }
      }
      const k = containers.get(id);
      if (k && !edge) {
        if (k.status === "IN_PROGRESS") {
          if ((k.polls as number) > 0) k.polls = (k.polls as number) - 1;
          else k.status = f.finalStatus;
        }
        return json(200, { id, status_code: k.status, ...(k.status === "ERROR" ? { status: "Error: media could not be fetched from URI" } : {}) });
      }
      return gerr(400, 100, "Unsupported get request. Object does not exist or cannot be loaded due to missing permissions", 33);
    }) as typeof fetch,
  };
  return f;
}
