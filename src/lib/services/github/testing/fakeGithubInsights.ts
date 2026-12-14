/**
 * Adds the insight endpoints (traffic and stargazers of `octo/site`) in front of a fakeGithub() fetch. Every other
 * request goes to the wrapped fake unchanged. `allowed=false` makes traffic answer 403, as for a fine-grained token
 * without Administration: Read. Requests answered here are recorded in `requests`.
 */
import { GH_TOKEN, type FakeRequest } from "./fakeGithub";

export interface FakeInsights {
  fetch: typeof fetch;
  traffic: { allowed: boolean };
  requests: FakeRequest[];
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

export const STARS = [
  { starred_at: "2026-11-12T08:00:00Z", user: { login: "alice", html_url: "https://github.com/alice" } },
  { starred_at: "2026-11-20T09:30:00Z", user: { login: "carol", html_url: "https://github.com/carol" } },
];

export function withInsights(inner: typeof fetch): FakeInsights {
  const traffic = { allowed: true };
  const requests: FakeRequest[] = [];
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
    const m = /^\/repos\/octo\/site(\/traffic\/.+|\/stargazers)$/.exec(url.pathname);
    const method = (init?.method ?? "GET").toUpperCase();
    if (url.hostname !== "api.github.com" || !m || method !== "GET") return inner(input, init);
    const headers = Object.fromEntries(Object.entries((init?.headers as Record<string, string>) ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
    requests.push({ method, path: url.pathname, query: url.searchParams, auth: headers.authorization ?? null, headers });
    if (headers.authorization !== `Bearer ${GH_TOKEN}`) return json(401, { message: "Bad credentials" });
    const rest = m[1]!;
    if (rest === "/stargazers") return json(200, headers.accept === "application/vnd.github.star+json" ? STARS : STARS.map((s) => s.user));
    if (!traffic.allowed) return json(403, { message: "Resource not accessible by personal access token" });
    const days =
      url.searchParams.get("per") === "week"
        ? [{ timestamp: "2026-11-30T00:00:00Z", count: 40, uniques: 12 }]
        : [
            { timestamp: "2026-12-01T00:00:00Z", count: 25, uniques: 7 },
            { timestamp: "2026-12-02T00:00:00Z", count: 15, uniques: 5 },
          ];
    if (rest === "/traffic/views") return json(200, { count: 40, uniques: 12, views: days });
    if (rest === "/traffic/clones") return json(200, { count: 6, uniques: 3, clones: days.map((d) => ({ ...d, count: 3, uniques: 2 })) });
    if (rest === "/traffic/popular/referrers") return json(200, [{ referrer: "glama.ai", count: 18, uniques: 6 }, { referrer: "Google", count: 9, uniques: 4 }]);
    if (rest === "/traffic/popular/paths") return json(200, [{ path: "/octo/site", title: "octo/site: Marketing site", count: 30, uniques: 10 }]);
    return json(404, { message: "Not Found" });
  }) as typeof fetch;
  return { fetch: fetchFn, traffic, requests };
}
