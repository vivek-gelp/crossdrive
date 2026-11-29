/**
 * Fake of the LinkedIn surface Crossdrive uses: api.linkedin.com (/v2/me, /rest/... with LinkedIn-Version and
 * X-Restli-Protocol-Version checked) and www.linkedin.com (the OAuth token endpoint and dms-uploads PUTs). Records
 * requests; writes() counts what changes data (posts, partial updates, initializeUpload, uploads), never the token
 * refresh.
 */
import { fakeToken } from "../../../testing/fake-token";
import { LI_VERSION } from "../api";

export const LI_CLIENT = { id: fakeToken("", "77fake", "liclient"), secret: fakeToken("-", "fake", "linkedin", "secret") };
export const LI_RT = fakeToken("_", "AQfake", "linkedin", "refresh", "0001");
export const LI_AT = fakeToken("_", "AQfake", "linkedin", "access", "0001");
export const MEMBER_ID = "aBcD123xYz";
export const ORG_ID = "2414183";
export const ORG_URN = `urn:li:organization:${ORG_ID}`;
export const OTHER_ORG_ID = "5515715";
export const POST_OWN = "urn:li:share:7100000000000000001";
export const POST_OTHER = "urn:li:share:7100000000000000002";

type Obj = Record<string, unknown>;

export interface FakeLiRequest {
  method: string;
  host: string;
  path: string;
  query: URLSearchParams;
  headers: Headers;
  body?: Obj;
  bytes?: number;
}

export interface FakeLinkedin {
  fetch: typeof fetch;
  requests: FakeLiRequest[];
  hosts: Set<string>;
  writes(): FakeLiRequest[];
  posts: Map<string, Obj>;
  uploads: Map<string, { bytes: number; type: string }>;
  /** Pages the member administers (default: the one test page). */
  adminOrgs: string[];
  /** Next API answer is this status (once). */
  failNext?: { status: number; body?: Obj };
  /** The token endpoint gives no refresh token (an app without programmatic refresh). */
  noRefresh: boolean;
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });

export function fakeLinkedin(): FakeLinkedin {
  const requests: FakeLiRequest[] = [];
  const hosts = new Set<string>();
  const posts = new Map<string, Obj>([
    [POST_OWN, { id: POST_OWN, author: ORG_URN, commentary: "Our new {hashtag|\\#|solar} plant is live", visibility: "PUBLIC", lifecycleState: "PUBLISHED", createdAt: 1764000000000, publishedAt: 1764000000000, isReshareDisabledByAuthor: false }],
    [POST_OTHER, { id: POST_OTHER, author: `urn:li:organization:${OTHER_ORG_ID}`, commentary: "Someone else's news", visibility: "PUBLIC", lifecycleState: "PUBLISHED", createdAt: 1763000000000, isReshareDisabledByAuthor: false }],
  ]);
  const uploads = new Map<string, { bytes: number; type: string }>();
  const orgs: Record<string, Obj> = {
    [ORG_ID]: { id: Number(ORG_ID), localizedName: "Acme Solar", vanityName: "acme-solar", localizedWebsite: "https://acme.example.com" },
    [OTHER_ORG_ID]: { id: Number(OTHER_ORG_ID), localizedName: "Beta Wind", vanityName: "beta-wind" },
  };
  let seq = 0;
  const state: FakeLinkedin = {
    requests,
    hosts,
    posts,
    uploads,
    adminOrgs: [ORG_ID],
    noRefresh: false,
    writes: () => requests.filter((r) => r.method !== "GET" && r.method !== "HEAD" && r.path !== "/oauth/v2/accessToken"),
    fetch: undefined as unknown as typeof fetch,
  };

  state.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
    const method = (init?.method ?? "GET").toUpperCase();
    const headers = new Headers(init?.headers);
    hosts.add(u.hostname);
    const rec: FakeLiRequest = { method, host: u.hostname, path: u.pathname, query: u.searchParams, headers };
    requests.push(rec);

    if (u.hostname === "www.linkedin.com" && u.pathname === "/oauth/v2/accessToken") {
      const f = new URLSearchParams(String(init?.body ?? ""));
      if (f.get("client_id") !== LI_CLIENT.id || f.get("client_secret") !== LI_CLIENT.secret) return json(401, { error: "invalid_client" });
      if (f.get("grant_type") === "refresh_token" && f.get("refresh_token") !== LI_RT) return json(400, { error: "invalid_request", error_description: "The provided authorization grant or refresh token is invalid, expired or revoked" });
      const scope = "r_basicprofile,r_organization_social,w_organization_social,rw_organization_admin,r_organization_social_feed,w_member_social";
      return json(200, state.noRefresh ? { access_token: LI_AT, expires_in: 5_184_000, scope } : { access_token: LI_AT, expires_in: 5_184_000, refresh_token: LI_RT, refresh_token_expires_in: 31_536_000, scope });
    }
    if (headers.get("authorization") !== `Bearer ${LI_AT}`) return json(401, { status: 401, code: "EMPTY_ACCESS_TOKEN", message: "Invalid access token" });

    if (u.hostname === "www.linkedin.com") {
      const m = /^\/dms-uploads\/([A-Za-z0-9_-]+)\/(uploaded-image|ads-uploadedDocument)\/0$/.exec(u.pathname);
      if (method !== "PUT" || !m) return json(404, { message: "no such upload" });
      const bytes = init?.body ? (await new Response(init.body as BodyInit).arrayBuffer()).byteLength : 0;
      rec.bytes = bytes;
      uploads.set(m[1]!, { bytes, type: headers.get("content-type") ?? "" });
      return new Response(null, { status: 201 });
    }
    if (u.hostname !== "api.linkedin.com") return json(404, {});
    if (u.pathname.startsWith("/rest/") && (headers.get("linkedin-version") !== LI_VERSION || headers.get("x-restli-protocol-version") !== "2.0.0")) return json(400, { status: 400, code: "VERSION_MISSING", message: "A version must be present." });
    if (state.failNext) {
      const f = state.failNext;
      state.failNext = undefined;
      return json(f.status, f.body ?? { status: f.status, message: "fake failure" });
    }
    if (typeof init?.body === "string" && init.body) rec.body = JSON.parse(init.body) as Obj;
    const p = u.pathname;

    if (method === "GET" && p === "/v2/me") return json(200, { id: MEMBER_ID, localizedFirstName: "Asha", localizedLastName: "Rao", vanityName: "asharao" });
    if (method === "GET" && p === "/rest/organizationAcls") {
      if (u.searchParams.get("q") !== "roleAssignee") return json(400, { message: "bad finder" });
      return json(200, { elements: state.adminOrgs.map((id) => ({ role: "ADMINISTRATOR", state: "APPROVED", roleAssignee: `urn:li:person:${MEMBER_ID}`, organization: `urn:li:organization:${id}` })), paging: { start: 0, count: 10, links: [] } });
    }
    let m = /^\/rest\/organizations\/(\d+)$/.exec(p);
    if (method === "GET" && m) return state.adminOrgs.includes(m[1]!) && orgs[m[1]!] ? json(200, orgs[m[1]!]) : json(403, { status: 403, message: `Viewer don't have permission to the ADMIN_ONLY VisibilityReduction for urn:li:organization:${m[1]}` });
    m = /^\/rest\/networkSizes\/(.+)$/.exec(p);
    if (method === "GET" && m) return u.searchParams.get("edgeType") === "COMPANY_FOLLOWED_BY_MEMBER" ? json(200, { firstDegreeSize: 1234 }) : json(400, {});
    if (method === "GET" && p === "/rest/posts") {
      if (u.searchParams.get("q") !== "author" || headers.get("x-restli-method") !== "FINDER") return json(400, { message: "bad finder" });
      const author = u.searchParams.get("author");
      const count = Number(u.searchParams.get("count") ?? 10);
      const start = Number(u.searchParams.get("start") ?? 0);
      const mine = [...posts.values()].filter((x) => x.author === author);
      return json(200, { elements: mine.slice(start, start + count), paging: { start, count, links: start + count < mine.length ? [{ rel: "next", href: "/rest/posts?..." }] : [] } });
    }
    m = /^\/rest\/posts\/(.+)$/.exec(p);
    if (m) {
      const urn = decodeURIComponent(m[1]!);
      const post = posts.get(urn);
      if (!post) return json(404, { status: 404, code: "NOT_FOUND", message: "Not Found" });
      if (method === "GET") return json(200, post);
      if (method === "POST" && headers.get("x-restli-method") === "PARTIAL_UPDATE") {
        const set = ((rec.body?.patch as Obj | undefined)?.$set ?? {}) as Obj;
        if (typeof set.commentary === "string") post.commentary = set.commentary;
        return new Response(null, { status: 204 });
      }
    }
    if (method === "POST" && p === "/rest/posts") {
      const b = rec.body ?? {};
      for (const k of ["author", "visibility", "distribution", "lifecycleState"]) if (b[k] === undefined) return json(400, { status: 400, code: "MISSING_FIELD", message: `${k} is required but missing` });
      if (b.author !== ORG_URN && b.author !== `urn:li:person:${MEMBER_ID}`) return json(403, { status: 403, code: "ACCESS_DENIED", message: "Not enough permissions" });
      const id = `urn:li:share:72000000000000000${++seq}`;
      posts.set(id, { ...b, id, createdAt: Date.now() });
      return json(201, undefined, { "x-restli-id": id });
    }
    m = /^\/rest\/(images|documents)$/.exec(p);
    if (method === "POST" && m && u.searchParams.get("action") === "initializeUpload") {
      const owner = (rec.body?.initializeUploadRequest as Obj | undefined)?.owner;
      if (!owner) return json(400, {});
      const asset = `C4E10AQFake${++seq}`;
      const kind = m[1] === "images" ? "image" : "document";
      return json(200, { value: { uploadUrlExpiresAt: Date.now() + 3600_000, uploadUrl: `https://www.linkedin.com/dms-uploads/${asset}/${kind === "image" ? "uploaded-image" : "ads-uploadedDocument"}/0?ca=vector_ads&cn=uploads&sync=0&v=beta&ut=fake`, [kind]: `urn:li:${kind}:${asset}` } });
    }
    m = /^\/rest\/socialMetadata\/(.+)$/.exec(p);
    if (method === "GET" && m) return json(200, { reactionSummaries: { LIKE: { reactionType: "LIKE", count: 7 }, PRAISE: { reactionType: "PRAISE", count: 2 } }, commentsState: "OPEN", commentSummary: { count: 4, topLevelCount: 3 }, entity: decodeURIComponent(m[1]!) });
    if (method === "GET" && p === "/rest/organizationalEntityShareStatistics") {
      const ti = u.searchParams.get("timeIntervals") ?? "";
      if (!/^\(timeRange:\(start:\d+,end:\d+\),timeGranularityType:(DAY|MONTH)\)$/.test(ti)) return json(400, { message: `bad timeIntervals ${ti}` });
      const start = Number(/start:(\d+)/.exec(ti)![1]);
      return json(200, { elements: [{ timeRange: { start, end: start + 86_400_000 }, totalShareStatistics: { impressionCount: 331, uniqueImpressionsCount: 203, clickCount: 9, likeCount: 4, commentCount: 1, shareCount: 0, engagement: 0.04 }, organizationalEntity: ORG_URN }] });
    }
    return json(404, { status: 404, message: `fake: no route ${method} ${p}` });
  }) as typeof fetch;
  return state;
}
