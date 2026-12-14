/**
 * Insight read tools of the GitHub service: repository traffic (views, clones, referrers, popular pages; GitHub keeps
 * 14 days) and who starred a repository. Read only, like every tool in tools-read.ts.
 */
import { z } from "zod";
import { ServiceHttpError, type ServiceApi } from "../http";
import { readTool } from "../types";
import { getRepo, limitArg, pageArg, pageInfo, repoArg, repoPath } from "./api";

type Obj = Record<string, unknown>;

/** GitHub's own message for a refused traffic call names no permission; this one does. */
const TRAFFIC_PERMISSION =
  "GitHub refused the traffic data. Traffic needs push access to the repository; a fine-grained token also needs the repository permission Administration: Read.";

async function traffic<T>(api: ServiceApi, path: string, query?: Parameters<ServiceApi["get"]>[1]): Promise<T> {
  try {
    return await api.get<T>(path, query);
  } catch (e) {
    if (e instanceof ServiceHttpError && e.status === 403) throw new ServiceHttpError(TRAFFIC_PERMISSION, 403);
    throw e;
  }
}

const day = (t: unknown) => (typeof t === "string" ? t.slice(0, 10) : t);
const series = (items: unknown) => (Array.isArray(items) ? (items as Obj[]).map((d) => ({ date: day(d.timestamp), count: d.count, uniques: d.uniques })) : []);

export const githubTraffic = readTool({
  name: "github_traffic",
  title: "Repository traffic",
  description:
    "Traffic of one repository over the last 14 days (all GitHub keeps): views and unique visitors per day or week, clones and unique cloners, the top 10 referring sites and the top 10 pages, plus the current star, fork and watcher counts. Needs push access; a fine-grained token also needs Administration: Read.",
  input: { repo: repoArg, per: z.enum(["day", "week"]).default("day").describe("Group views and clones by day or by week") },
  async run({ api }, a) {
    const base = `${repoPath(a.repo)}/traffic`;
    const [r, views, clones, referrers, paths] = await Promise.all([
      getRepo(api, a.repo),
      traffic<Obj>(api, `${base}/views`, { per: a.per }),
      traffic<Obj>(api, `${base}/clones`, { per: a.per }),
      traffic<Obj[]>(api, `${base}/popular/referrers`),
      traffic<Obj[]>(api, `${base}/popular/paths`),
    ]);
    return {
      repo: a.repo,
      window: "last 14 days",
      per: a.per,
      views: { total: views.count ?? 0, uniques: views.uniques ?? 0, series: series(views.views) },
      clones: { total: clones.count ?? 0, uniques: clones.uniques ?? 0, series: series(clones.clones) },
      referrers: referrers.map((x) => ({ referrer: x.referrer, count: x.count, uniques: x.uniques })),
      paths: paths.map((x) => ({ path: x.path, title: x.title, count: x.count, uniques: x.uniques })),
      now: { stars: r.stargazers_count ?? 0, forks: r.forks_count ?? 0, watchers: r.subscribers_count ?? null, openIssues: r.open_issues_count ?? 0 },
      note: "GitHub drops traffic older than 14 days; call this regularly and keep the results to build a longer history.",
    };
  },
});

export const githubStargazers = readTool({
  name: "github_stargazers",
  title: "Who starred a repository",
  description: "People who starred one repository, oldest star first, with the time each star was given.",
  input: { repo: repoArg, limit: limitArg, page: pageArg },
  pagingHint: "Use a smaller limit and follow nextPage.",
  async run({ api }, a) {
    const items = await api.get<Obj[]>(`${repoPath(a.repo)}/stargazers`, { per_page: a.limit, page: a.page }, { Accept: "application/vnd.github.star+json" });
    return {
      repo: a.repo,
      stargazers: items.map((s) => ({ login: ((s.user ?? s) as Obj).login, starredAt: s.starred_at ?? null, url: ((s.user ?? s) as Obj).html_url })),
      ...pageInfo(items.length, a.limit, a.page),
    };
  },
});

export const GITHUB_INSIGHT_TOOLS = [githubTraffic, githubStargazers];
