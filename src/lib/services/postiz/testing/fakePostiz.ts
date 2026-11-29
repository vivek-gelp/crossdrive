/**
 * In-memory fake of the Postiz public API surface the postiz_* tools use, on https://social.example.com/api/public/v1
 * only. Like Postiz it takes the raw API key in `Authorization` (no "Bearer"), answers NestJS-style errors
 * (`{ message, error, statusCode }`), scopes everything to the key's organisation and validates POST /posts. Every
 * request is recorded; writes() counts every non-GET request (Postiz has no read-only POSTs among the ones used).
 *
 * Organisation "Acme Holdings": channels ch-li (linkedin-page, customer Acme), ch-x (x, customer Beta, needs
 * who_can_reply_post), ch-bsky (bluesky, customer Acme), ch-off (disabled). Another organisation owns ch-foreign.
 * Posts: p-draft (DRAFT, 3 days ahead), p-queued (QUEUE, 2 days ahead), p-pub (PUBLISHED, 2 days ago), p-err (ERROR,
 * 1 day ago), p-olddraft (DRAFT, dated 1 hour ago). Media m-ready (ready), m-proc (processing).
 */
import { fakeToken } from "../../../testing/fake-token";

type Obj = Record<string, unknown>;

export const POSTIZ_HOST = "social.example.com";
export const POSTIZ_ADDRESS = `https://${POSTIZ_HOST}`;
export const POSTIZ_KEY = fakeToken("", "pzk", "FakeOrganisationKeyForCrossdriveTests", "0123456789abcdef");
export const OTHER_ORG_KEY = fakeToken("", "pzk", "FakeOtherOrganisationKeyForTests", "fedcba9876543210");
export const CH_LI = "ch-li";
export const CH_X = "ch-x";
export const CH_BSKY = "ch-bsky";
export const CH_OFF = "ch-off";
export const CH_FOREIGN = "ch-foreign";

export interface FakePostizRequest {
  method: string;
  path: string;
  query: Record<string, string>;
  body: Obj | undefined;
  auth: string;
  url: string;
}

export interface FakePostiz {
  fetch: typeof fetch;
  requests: FakePostizRequest[];
  hosts: Set<string>;
  writes(): FakePostizRequest[];
  /** POST /posts bodies received. */
  created: Obj[];
  posts: Map<string, Obj>;
  channels: Obj[];
  media: Map<string, Obj>;
  /** Set false to emulate a Postiz without GET /me. */
  hasMe: boolean;
  /** Answer the next N POST /posts with 429 and this Retry-After (seconds). */
  throttle: { count: number; retryAfter?: number };
  /** Answer the next N POST /posts with this 400 validation message. */
  reject: { count: number; message: string | string[] };
  /** How many status checks a processing upload stays processing. */
  processingPolls: number;
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const nest = (status: number, message: string | string[]) => json(status, { message, error: status === 400 ? "Bad Request" : "Error", statusCode: status });

export function fakePostiz(): FakePostiz {
  const now = Date.now();
  const iso = (ms: number) => new Date(now + ms).toISOString();
  const day = 86_400_000;
  const acme = { id: "cust-acme", name: "Acme" };
  const beta = { id: "cust-beta", name: "Beta" };
  const channels: Obj[] = [
    { id: CH_LI, name: "Acme Ltd", identifier: "linkedin-page", picture: "https://cdn.example.com/a.png", disabled: false, profile: "acme-ltd", customer: acme, org: "acme" },
    { id: CH_X, name: "Beta", identifier: "x", disabled: false, profile: "betabrand", customer: beta, org: "acme" },
    { id: CH_BSKY, name: "Acme on Bluesky", identifier: "bluesky", disabled: false, profile: "acme.bsky.social", customer: acme, org: "acme" },
    { id: CH_OFF, name: "Old Page", identifier: "facebook", disabled: true, profile: "oldpage", org: "acme" },
    { id: CH_FOREIGN, name: "Someone else", identifier: "x", disabled: false, profile: "other", org: "other" },
  ];
  const settingsFor: Record<string, Obj> = {
    [CH_LI]: { rules: "LinkedIn Page posts may carry up to 9 images or one video.", maxLength: 3000, settings: { type: "object", properties: { post_as_images_carousel: { type: "boolean" }, carousel_name: { type: "string" } } }, tools: [] },
    [CH_X]: {
      rules: "Posts over 280 characters need a verified account.",
      maxLength: 280,
      settings: { type: "object", required: ["who_can_reply_post"], properties: { who_can_reply_post: { type: "string", enum: ["everyone", "following", "mentionedUsers", "subscribers", "verified"] }, community: { type: "string" } } },
      tools: [],
    },
    [CH_BSKY]: { rules: "Bluesky posts are at most 300 characters.", maxLength: 300, settings: "No additional settings required", tools: [] },
    [CH_OFF]: { rules: "", maxLength: 63206, settings: "No additional settings required", tools: [] },
  };
  const integ = (id: string) => {
    const c = channels.find((x) => x.id === id)!;
    return { id: c.id, providerIdentifier: c.identifier, name: c.name, picture: "https://cdn.example.com/a.png" };
  };
  const posts = new Map<string, Obj>([
    ["p-draft", { id: "p-draft", content: "<p>Draft text for Acme</p>", publishDate: iso(3 * day), state: "DRAFT", releaseURL: "", error: null, integration: integ(CH_LI), settings: { __type: "linkedin-page" } }],
    ["p-queued", { id: "p-queued", content: "<p>Queued &amp; ready</p>", publishDate: iso(2 * day), state: "QUEUE", releaseURL: "", error: null, integration: integ(CH_BSKY), settings: { __type: "bluesky" } }],
    ["p-pub", { id: "p-pub", content: "<p>Published post</p>", publishDate: iso(-2 * day), state: "PUBLISHED", releaseURL: "https://www.linkedin.com/feed/update/urn:li:share:1", error: null, integration: integ(CH_LI), settings: {} }],
    ["p-err", { id: "p-err", content: "<p>Failed post</p>", publishDate: iso(-day), state: "ERROR", releaseURL: "", error: "Token expired, please reconnect the channel", integration: integ(CH_X), settings: {} }],
    ["p-olddraft", { id: "p-olddraft", content: "<p>Old draft</p>", publishDate: iso(-3600_000), state: "DRAFT", releaseURL: "", error: null, integration: integ(CH_BSKY), settings: {} }],
  ]);
  const media = new Map<string, Obj>([
    ["m-ready", { id: "m-ready", name: "a1.png", originalName: "launch.png", path: `https://${POSTIZ_HOST}/uploads/a1.png`, status: "ready", createdAt: iso(-day) }],
    ["m-proc", { id: "m-proc", name: "v1.mp4", originalName: "clip.mp4", path: `https://${POSTIZ_HOST}/uploads/v1.mp4`, status: "processing", createdAt: iso(-day) }],
  ]);
  const requests: FakePostizRequest[] = [];
  const hosts = new Set<string>();
  const created: Obj[] = [];
  let seq = 0;
  const self: FakePostiz = {
    fetch: undefined as unknown as typeof fetch,
    requests,
    hosts,
    writes: () => requests.filter((r) => r.method !== "GET" && r.method !== "HEAD"),
    created,
    posts,
    channels,
    media,
    hasMe: true,
    throttle: { count: 0 },
    reject: { count: 0, message: "" },
    processingPolls: 1,
  };
  const orgOf = (auth: string) => (auth === POSTIZ_KEY ? "acme" : auth === OTHER_ORG_KEY ? "other" : undefined);
  const mine = (org: string) => channels.filter((c) => c.org === org);
  const pub = (c: Obj) => Object.fromEntries(Object.entries(c).filter(([k]) => k !== "org"));

  self.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
    hosts.add(u.hostname);
    const method = (init?.method ?? "GET").toUpperCase();
    const headers = new Headers(init?.headers);
    const auth = headers.get("authorization") ?? "";
    const raw = typeof init?.body === "string" ? init.body : undefined;
    const body = raw ? (JSON.parse(raw) as Obj) : undefined;
    const prefix = "/api/public/v1/";
    const path = u.pathname.startsWith(prefix) ? u.pathname.slice(prefix.length) : u.pathname;
    requests.push({ method, path, query: Object.fromEntries(u.searchParams), body, auth, url: u.toString() });
    if (u.protocol !== "https:" || u.hostname !== POSTIZ_HOST || !u.pathname.startsWith(prefix)) return new Response("not found", { status: 404 });
    const org = orgOf(auth);
    if (!org) return nest(401, "Invalid API key");
    const seg = path.split("/");

    if (method === "GET" && path === "me") return self.hasMe ? json(200, { organization: { id: org === "acme" ? "org-acme" : "org-other", name: org === "acme" ? "Acme Holdings" : "Other Org" }, user: null }) : nest(404, "Cannot GET /public/v1/me");
    if (method === "GET" && path === "is-connected") return json(200, { connected: true });
    if (method === "GET" && path === "integrations") {
      const g = u.searchParams.get("group");
      return json(200, mine(org).filter((c) => !g || (c.customer as Obj | undefined)?.id === g).map(pub));
    }
    if (method === "GET" && path === "groups") return json(200, org === "acme" ? [acme, beta] : []);
    if (method === "GET" && seg[0] === "integration-settings" && seg[1]) {
      if (!mine(org).some((c) => c.id === seg[1])) return nest(404, "Integration not found");
      return json(200, { output: settingsFor[seg[1]] ?? { settings: "No additional settings required" } });
    }
    if (method === "GET" && seg[0] === "find-slot" && seg[1]) {
      if (!mine(org).some((c) => c.id === seg[1])) return nest(404, "Integration not found");
      return json(200, { date: iso(26 * 3600_000) });
    }
    if (method === "GET" && path === "posts") {
      const s = Date.parse(u.searchParams.get("startDate") ?? "");
      const e = Date.parse(u.searchParams.get("endDate") ?? "");
      if (!Number.isFinite(s) || !Number.isFinite(e)) return nest(400, ["startDate must be a valid ISO 8601 date string", "endDate must be a valid ISO 8601 date string"]);
      const cust = u.searchParams.get("customer");
      const ids = new Set(mine(org).filter((c) => !cust || (c.customer as Obj | undefined)?.id === cust).map((c) => c.id));
      const list = [...posts.values()].filter((p) => ids.has(String((p.integration as Obj).id)) && Date.parse(String(p.publishDate)) >= s && Date.parse(String(p.publishDate)) <= e);
      return json(200, { posts: list });
    }
    if (method === "POST" && path === "posts") {
      if (self.throttle.count > 0) {
        self.throttle.count--;
        return json(429, { message: "ThrottlerException: Too Many Requests", statusCode: 429 }, self.throttle.retryAfter !== undefined ? { "retry-after": String(self.throttle.retryAfter) } : {});
      }
      if (self.reject.count > 0) {
        self.reject.count--;
        return nest(400, self.reject.message);
      }
      const b = body ?? {};
      if (!["draft", "schedule", "now"].includes(String(b.type))) return nest(400, ["type must be one of the following values: draft, schedule, now"]);
      if (!Number.isFinite(Date.parse(String(b.date)))) return nest(400, ["date must be a valid ISO 8601 date string"]);
      if (typeof b.shortLink !== "boolean" || !Array.isArray(b.tags)) return nest(400, ["shortLink must be a boolean value", "tags must be an array"]);
      const items = Array.isArray(b.posts) ? (b.posts as Obj[]) : [];
      if (!items.length) return nest(400, ["posts should not be empty"]);
      for (const it of items) {
        const id = String((it.integration as Obj | undefined)?.id ?? "");
        if (!mine(org).some((c) => c.id === id)) return nest(400, [`Integration ${id} not found`]);
        if (!Array.isArray(it.value) || !(it.value as Obj[]).length) return nest(400, ["value should not be empty"]);
      }
      created.push(b);
      const group = `grp-${++seq}`;
      const out = items.map((it) => {
        const id = `post-${++seq}`;
        const chId = String((it.integration as Obj).id);
        posts.set(id, { id, group, content: String((it.value as Obj[])[0]!.content), publishDate: String(b.date), state: b.type === "draft" ? "DRAFT" : "QUEUE", releaseURL: "", error: null, integration: integ(chId), settings: it.settings });
        return { postId: id, integration: chId };
      });
      return json(200, out);
    }
    if (method === "PUT" && seg[0] === "posts" && seg[2] === "status" && seg[1]) {
      const p = posts.get(seg[1]);
      if (!p || !mine(org).some((c) => c.id === String((p.integration as Obj).id))) return nest(400, "Post not found");
      const st = body?.status;
      if (st !== "draft" && st !== "schedule") return nest(400, ["status must be one of the following values: draft, schedule"]);
      p.state = st === "draft" ? "DRAFT" : "QUEUE";
      return json(200, { id: p.id, state: p.state });
    }
    if (method === "GET" && seg[0] === "media" && seg[2] === "status" && seg[1]) {
      const m = media.get(seg[1]);
      if (!m) return nest(404, "Media not found");
      if (m.status === "processing" && typeof m.polls === "number") {
        m.polls = (m.polls as number) - 1;
        if ((m.polls as number) <= 0) m.status = "ready";
      }
      return json(200, { id: m.id, path: m.path, status: m.status });
    }
    if (method === "GET" && path === "media") {
      const all = [...media.values()];
      const q = (u.searchParams.get("search") ?? "").toLowerCase();
      return json(200, { pages: 1, results: all.filter((m) => !q || String(m.originalName).toLowerCase().includes(q)).map((m) => ({ id: m.id, name: m.name, originalName: m.originalName, path: m.path, createdAt: m.createdAt })) });
    }
    if (method === "POST" && path === "upload-from-url") {
      const url = String(body?.url ?? "");
      if (!/^https:\/\//.test(url)) return nest(400, ["url must be a URL address"]);
      const id = `m-${++seq}`;
      const name = url.split("/").pop() ?? "file";
      const processing = body?.adjust === true;
      const m: Obj = { id, name, originalName: name, path: `https://${POSTIZ_HOST}/uploads/${name}`, status: processing ? "processing" : "ready", createdAt: new Date().toISOString(), ...(processing ? { polls: self.processingPolls } : {}) };
      media.set(id, m);
      return json(200, { id, name, path: m.path, organizationId: "org-acme", createdAt: m.createdAt, updatedAt: m.createdAt, status: m.status });
    }
    if (method === "GET" && seg[0] === "analytics") {
      if (seg[1] === "post") return json(200, [{ label: "Likes", data: [{ total: "15", date: "2026-11-20" }], percentageChange: 10 }]);
      if (!mine(org).some((c) => c.id === seg[1])) return nest(404, "Integration not found");
      return json(200, [{ label: "Followers", data: [{ total: "1250", date: "2026-11-20" }, { total: "1280", date: "2026-11-21" }], percentageChange: 2.4 }]);
    }
    return nest(404, `Cannot ${method} /public/v1/${path}`);
  }) as typeof fetch;
  return self;
}
