/**
 * In-memory fake of the Graph API surface the facebook_* tools use (graph.facebook.com/v27.0 only). Like Meta it takes
 * the token in `Authorization: Bearer`, answers errors as `{ error: { message, type, code, error_subcode, fbtrace_id } }`,
 * and needs a Page access token for Page-scoped edges (code 190/2069032 otherwise). The System User token gets the
 * Page token from `GET /{page}?fields=access_token`. Every request is recorded; writes() counts every non-GET.
 *
 * Page 1000000000001 "Acme Cafe" (System User assigned). Post ..._2000000000001 published with two comments (one with
 * a reply); post ..._2000000000009 scheduled two days ahead. Page 1000000000999 belongs to someone else.
 */
import { fakeToken } from "../../../testing/fake-token";

type Obj = Record<string, unknown>;

export const SU_TOKEN = fakeToken("", "EAAFake", "SystemUserTokenForCrossdriveTests", "0123456789abcdefABCDEF");
export const PAGE_TOKEN = fakeToken("", "EAAFake", "PageTokenDerivedForCrossdriveTests", "fedcba9876543210ZYXW");
export const PAGE = "1000000000001";
export const OTHER_PAGE = "1000000000999";
export const POST = `${PAGE}_2000000000001`;
export const SCHEDULED = `${PAGE}_2000000000009`;
export const COMMENT = "2000000000001_3000000000001";
export const COMMENT2 = "2000000000001_3000000000003";
export const REPLY = "2000000000001_3000000000002";

export interface FakeFbRequest {
  method: string;
  path: string;
  query: Record<string, string>;
  body: Obj;
  token: string;
  url: string;
}

export interface FakeFacebook {
  fetch: typeof fetch;
  requests: FakeFbRequest[];
  hosts: Set<string>;
  writes(): FakeFbRequest[];
  /** Pages the System User token sees. */
  pages: { id: string; name: string }[];
  posts: Map<string, Obj>;
  comments: Map<string, Obj>;
  /** Answer the next N requests with this Graph error. */
  failNext: { count: number; status: number; error: Obj; headers?: Record<string, string> };
  /** Answer the next N requests with HTTP 429 and this Retry-After. */
  throttle: { count: number; retryAfter: number };
}

const PAGE_METRICS = new Set([
  "page_media_view",
  "page_total_media_view_unique",
  "page_post_engagements",
  "page_follows",
  "page_daily_follows_unique",
  "page_daily_unfollows_unique",
  "page_views_total",
  "page_total_actions",
  "page_video_views",
  "page_actions_post_reactions_total",
]);
const DAY_ONLY = new Set(["page_follows", "page_actions_post_reactions_total"]);
const POST_METRICS = new Set(["post_media_view", "post_total_media_view_unique", "post_clicks", "post_reactions_by_type_total", "post_video_views", "post_video_avg_time_watched"]);

export function fakeFacebook(): FakeFacebook {
  const requests: FakeFbRequest[] = [];
  const hosts = new Set<string>();
  let nextId = 2000000000100;
  const now = Math.floor(Date.now() / 1000);
  const posts = new Map<string, Obj>([
    [POST, { id: POST, message: "Our winter menu is here", created_time: "2026-11-20T09:00:00+0000", permalink_url: `https://www.facebook.com/${PAGE}/posts/2000000000001`, status_type: "mobile_status_update", is_published: true, shares: { count: 4 }, reactions: 12 }],
    [SCHEDULED, { id: SCHEDULED, message: "Opening hours over the holidays", created_time: "2026-11-28T09:00:00+0000", is_published: false, scheduled_publish_time: now + 2 * 86400 }],
  ]);
  const comments = new Map<string, Obj>([
    [COMMENT, { id: COMMENT, post: POST, message: "Is the soup vegan?", from: { id: "555", name: "Dana" }, created_time: "2026-11-20T10:00:00+0000", like_count: 1, is_hidden: false, can_hide: true, can_comment: true }],
    [REPLY, { id: REPLY, post: POST, parent: COMMENT, message: "Yes it is!", from: { id: PAGE, name: "Acme Cafe" }, created_time: "2026-11-20T10:05:00+0000", like_count: 0, is_hidden: false, can_hide: false, can_comment: true }],
    [COMMENT2, { id: COMMENT2, post: POST, message: "Buy followers at spam.example", from: { id: "666", name: "Spammer" }, created_time: "2026-11-20T11:00:00+0000", like_count: 0, is_hidden: false, can_hide: true, can_comment: true }],
  ]);

  const json = (status: number, body: unknown, headers?: Record<string, string>) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
  const gerr = (status: number, code: number, message: string, sub?: number) => json(status, { error: { message, type: "OAuthException", code, ...(sub ? { error_subcode: sub } : {}), fbtrace_id: "AFakeTrace01" } });
  const needPage = () => gerr(400, 190, "(#190) This method must be called with a Page Access Token", 2069032);

  const commentShape = (c: Obj, fields: string): Obj => {
    const out: Obj = { id: c.id, message: c.message, from: c.from, created_time: c.created_time, like_count: c.like_count, is_hidden: c.is_hidden, can_hide: c.can_hide, can_comment: c.can_comment, comment_count: [...comments.values()].filter((x) => x.parent === c.id).length };
    const m = /comments\.limit\((\d+)\)/.exec(fields);
    if (m) {
      const kids = [...comments.values()].filter((x) => x.parent === c.id);
      out.comments = { data: kids.slice(0, Number(m[1])).map((k) => commentShape(k, "")), paging: kids.length > Number(m[1]) ? { cursors: { after: "r1" }, next: "https://graph.facebook.com/next" } : {} };
    }
    return out;
  };
  const postShape = (p: Obj): Obj => ({
    ...p,
    reactions: { data: [], summary: { total_count: (p.reactions as number | undefined) ?? 0 } },
    comments: { data: [], summary: { total_count: [...comments.values()].filter((c) => c.post === p.id && !c.parent).length } },
  });

  const f: FakeFacebook = {
    requests,
    hosts,
    pages: [{ id: PAGE, name: "Acme Cafe" }],
    posts,
    comments,
    failNext: { count: 0, status: 400, error: {} },
    throttle: { count: 0, retryAfter: 1 },
    writes: () => requests.filter((r) => r.method !== "GET" && r.method !== "HEAD"),
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
      hosts.add(u.hostname);
      const method = (init?.method ?? "GET").toUpperCase();
      const h = new Headers(init?.headers);
      const auth = h.get("authorization") ?? "";
      const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
      const body = typeof init?.body === "string" && init.body ? (JSON.parse(init.body) as Obj) : {};
      const query = Object.fromEntries(u.searchParams.entries());
      const path = u.pathname.replace(/^\/v27\.0\//, "");
      requests.push({ method, path, query, body, token, url: u.toString() });
      if (u.hostname !== "graph.facebook.com" || !u.pathname.startsWith("/v27.0/")) return gerr(404, 803, "Unknown path");
      if (query.access_token) return gerr(400, 100, "test: the token must not be in the query string");
      if (f.throttle.count > 0) {
        f.throttle.count--;
        return new Response("", { status: 429, headers: { "retry-after": String(f.throttle.retryAfter) } });
      }
      if (f.failNext.count > 0) {
        f.failNext.count--;
        return json(f.failNext.status, { error: f.failNext.error }, f.failNext.headers);
      }
      if (token !== SU_TOKEN && token !== PAGE_TOKEN) return gerr(400, 190, "Error validating access token: Session has expired", 463);
      const isPage = token === PAGE_TOKEN;
      const fields = query.fields ?? "";
      const seg = path.split("/");
      const [id, edge] = [seg[0]!, seg[1]];

      if (id === "me") {
        if (edge === "accounts") return isPage ? gerr(400, 100, "(#100) Tried accessing nonexisting field (accounts) on node type (Page)") : json(200, { data: f.pages, paging: {} });
        return json(200, isPage ? { id: PAGE, name: "Acme Cafe" } : { id: "61550000000001", name: "Crossdrive system user" });
      }
      if (id === PAGE || id === OTHER_PAGE) {
        if (id === OTHER_PAGE || (!isPage && !f.pages.some((p) => p.id === id))) return gerr(400, 100, "Unsupported get request. Object does not exist or cannot be loaded due to missing permissions", 33);
        if (!edge && method === "GET") {
          const page: Obj = { id, name: "Acme Cafe", username: "acmecafe", category: "Cafe", about: "Coffee and soup", website: "https://acme.example.com", link: "https://www.facebook.com/acmecafe", followers_count: 1520, fan_count: 1480 };
          if (fields.includes("access_token") && !isPage) page.access_token = PAGE_TOKEN;
          return json(200, page);
        }
        if (!isPage) return needPage();
        if (edge === "published_posts" || edge === "scheduled_posts") {
          const want = edge === "published_posts";
          const list = [...posts.values()].filter((p) => (p.is_published === true) === want).map(postShape);
          const limit = Number(query.limit ?? 25);
          const start = query.after ? Number(query.after) : 0;
          const page = list.slice(start, start + limit);
          return json(200, { data: page, paging: start + limit < list.length ? { cursors: { after: String(start + limit) }, next: "https://graph.facebook.com/next" } : { cursors: {} } });
        }
        if (edge === "insights") {
          const metrics = (query.metric ?? "").split(",");
          for (const m of metrics) if (!PAGE_METRICS.has(m)) return gerr(400, 100, `(#100) The value must be a valid insights metric: ${m}`);
          if (query.period !== "day" && metrics.some((m) => DAY_ONLY.has(m))) return gerr(400, 100, "(#100) Invalid period for metric");
          const s = Number(query.since);
          const e = Number(query.until);
          if (!(e > s) || e - s > 93 * 86400) return gerr(400, 100, "(#100) There cannot be more than 93 days between since and until");
          return json(200, { data: metrics.map((m) => ({ name: m, period: query.period, title: m, values: [{ value: 42, end_time: "2026-11-21T08:00:00+0000" }] })), paging: {} });
        }
        if (method === "POST" && (edge === "feed" || edge === "photos")) {
          if (edge === "feed" && !body.message && !body.link) return gerr(400, 100, "(#100) message or link required");
          if (edge === "photos" && !String(body.url ?? "").startsWith("https://")) return gerr(400, 324, "(#324) Requires upload file");
          if (body.published === false) {
            const t = Number(body.scheduled_publish_time);
            if (!(t - now >= 600 && t - now <= 30 * 86400 + 60)) return gerr(400, 100, "(#100) The specified scheduled publish time is invalid.");
          }
          const n = nextId++;
          const pid = `${PAGE}_${n}`;
          posts.set(pid, { id: pid, message: body.message ?? body.caption, created_time: "2026-11-29T12:00:00+0000", permalink_url: `https://www.facebook.com/${PAGE}/posts/${n}`, is_published: body.published !== false, ...(body.published === false ? { scheduled_publish_time: body.scheduled_publish_time } : {}) });
          return json(200, edge === "photos" ? { id: String(n + 50000), post_id: pid } : { id: pid });
        }
        return gerr(400, 100, "test: unsupported Page edge");
      }
      if (!isPage) return needPage();
      const post = posts.get(id);
      if (post) {
        if (!edge && method === "GET") return json(200, postShape(post));
        if (!edge && method === "POST") {
          if (post.is_published !== false) return gerr(400, 100, "test: only scheduled posts are edited here");
          Object.assign(post, body);
          return json(200, { success: true });
        }
        if (edge === "comments" && method === "GET") {
          const list = [...comments.values()].filter((c) => c.post === id && !c.parent);
          const limit = Number(query.limit ?? 25);
          return json(200, { data: list.slice(0, limit).map((c) => commentShape(c, fields)), paging: list.length > limit ? { cursors: { after: "c1" }, next: "https://graph.facebook.com/next" } : {} });
        }
        if (edge === "insights") {
          const metrics = (query.metric ?? "").split(",");
          for (const m of metrics) if (!POST_METRICS.has(m)) return gerr(400, 100, `(#100) The value must be a valid insights metric: ${m}`);
          return json(200, { data: metrics.map((m) => ({ name: m, period: "lifetime", title: m, values: [{ value: m === "post_reactions_by_type_total" ? { like: 10, love: 2 } : 99 }] })) });
        }
      }
      const c = comments.get(id);
      if (c) {
        if (!edge && method === "GET") return json(200, { ...commentShape(c, ""), permalink_url: `https://www.facebook.com/${PAGE}/posts/2000000000001?comment_id=${id.split("_")[1]}` });
        if (!edge && method === "POST") {
          if (body.is_hidden === undefined) return gerr(400, 100, "test: only is_hidden is changed here");
          if (c.can_hide === false) return gerr(400, 100, "(#100) This comment cannot be hidden");
          c.is_hidden = body.is_hidden;
          return json(200, { success: true });
        }
        if (edge === "comments" && method === "POST") {
          if (!body.message) return gerr(400, 100, "(#100) message required");
          const rid = `${String(c.post).split("_")[1]}_${nextId++}`;
          comments.set(rid, { id: rid, post: c.post, parent: c.id, message: body.message, from: { id: PAGE, name: "Acme Cafe" }, can_hide: false, can_comment: true });
          return json(200, { id: rid });
        }
        if (edge === "likes" && method === "POST") return json(200, { success: true });
      }
      return gerr(400, 100, "Unsupported get request. Object does not exist or cannot be loaded due to missing permissions", 33);
    }) as typeof fetch,
  };
  return f;
}
