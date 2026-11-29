/** Read tools of the GitHub service. Every one runs with a client that may only GET. */
import { z } from "zod";
import { readTool } from "../types";
import {
  decodeText,
  encodePath,
  getRepo,
  limitArg,
  MAX_FILE_BYTES,
  MAX_TREE_ENTRIES,
  numberArg,
  pageArg,
  pageInfo,
  pathArg,
  refArg,
  repoArg,
  repoPath,
  shapeComment,
  shapeIssue,
  shapePull,
  shapeRepo,
} from "./api";

type Obj = Record<string, unknown>;

export const githubRepos = readTool({
  name: "github_repos",
  title: "Repositories",
  description:
    "Repositories the token can see, most recently updated first. With query, searches GitHub (repository search syntax, e.g. 'billing language:go'); with owner, only that user's or organisation's repositories.",
  input: {
    query: z.string().min(1).max(256).optional().describe("Repository search terms (GitHub search syntax)"),
    owner: z.string().regex(/^[A-Za-z0-9-]{1,39}$/).optional().describe("Only repositories of this user or organisation"),
    limit: limitArg,
    page: pageArg,
  },
  pagingHint: "Use a smaller limit and follow nextPage.",
  async run({ api }, a) {
    if (a.query || a.owner) {
      const q = [a.query, a.owner ? `user:${a.owner}` : undefined].filter(Boolean).join(" ");
      const r = await api.get<{ total_count: number; items: Obj[] }>("/search/repositories", { q, sort: "updated", per_page: a.limit, page: a.page });
      return { total: r.total_count, repos: r.items.map(shapeRepo), ...pageInfo(r.items.length, a.limit, a.page) };
    }
    const items = await api.get<Obj[]>("/user/repos", { sort: "updated", per_page: a.limit, page: a.page, affiliation: "owner,collaborator,organization_member" });
    return { repos: items.map(shapeRepo), ...pageInfo(items.length, a.limit, a.page) };
  },
});

export const githubRepo = readTool({
  name: "github_repo",
  title: "Repository details",
  description: "One repository: description, default branch, visibility, language, topics, counts, and what the token may do there (permissions).",
  input: { repo: repoArg },
  async run({ api }, a) {
    const r = await getRepo(api, a.repo);
    return { ...shapeRepo(r), topics: r.topics ?? [], hasIssues: r.has_issues, permissions: r.permissions ?? null, license: (r.license as Obj | null)?.spdx_id ?? null, createdAt: r.created_at };
  },
});

export const githubTree = readTool({
  name: "github_tree",
  title: "Files and folders",
  description:
    `List a folder at a ref (default: the default branch). recursive=true lists everything below path from the git tree (at most ${MAX_TREE_ENTRIES} entries, truncated=true beyond).`,
  input: { repo: repoArg, path: pathArg.optional().describe("Folder inside the repository; omit for the root"), ref: refArg.optional().describe("Branch, tag or commit sha"), recursive: z.boolean().default(false) },
  pagingHint: "List a deeper path, or use recursive=false.",
  async run({ api }, a) {
    if (!a.recursive) {
      const items = await api.get<Obj | Obj[]>(`${repoPath(a.repo)}/contents/${a.path ? encodePath(a.path) : ""}`, { ref: a.ref });
      if (!Array.isArray(items)) return { path: a.path ?? "", note: "This path is a file; use github_file to read it.", entry: { path: items.path, type: items.type, size: items.size, sha: items.sha } };
      return { path: a.path ?? "", ref: a.ref ?? null, entries: items.map((e) => ({ name: e.name, path: e.path, type: e.type, size: e.size, sha: e.sha })) };
    }
    const ref = a.ref ?? ((await getRepo(api, a.repo)).default_branch as string);
    const t = await api.get<{ sha: string; truncated: boolean; tree: Obj[] }>(`${repoPath(a.repo)}/git/trees/${encodePath(ref)}`, { recursive: 1 });
    const prefix = a.path ? `${a.path.replace(/^\/+|\/+$/g, "")}/` : "";
    const all = t.tree.filter((e) => typeof e.path === "string" && (e.path as string).startsWith(prefix));
    const entries = all.slice(0, MAX_TREE_ENTRIES).map((e) => ({ path: e.path, type: e.type === "tree" ? "dir" : e.type === "commit" ? "submodule" : "file", size: e.size, sha: e.sha }));
    return { ref, path: a.path ?? "", count: all.length, entries, truncated: t.truncated || all.length > MAX_TREE_ENTRIES };
  },
});

export const githubFile = readTool({
  name: "github_file",
  title: "Read a file",
  description:
    `Read one file at a ref (default: the default branch). Text files up to ${MAX_FILE_BYTES / 1024} KiB; page long files with offset and maxChars. Returns the blob sha, which github_file_put needs to update the file. Binary files are not returned.`,
  input: {
    repo: repoArg,
    path: pathArg,
    ref: refArg.optional().describe("Branch, tag or commit sha"),
    offset: z.number().int().min(0).default(0).describe("Character offset to start from"),
    maxChars: z.number().int().min(1).max(50_000).default(40_000),
  },
  pagingHint: "Call again with a smaller maxChars and page with offset (nextOffset).",
  async run({ api }, a) {
    const f = await api.get<Obj | Obj[]>(`${repoPath(a.repo)}/contents/${encodePath(a.path)}`, { ref: a.ref });
    if (Array.isArray(f)) return { path: a.path, note: "This path is a folder; use github_tree to list it." };
    if (f.type !== "file") return { path: a.path, type: f.type, note: "Not a regular file (symlink or submodule); nothing to read." };
    const size = Number(f.size ?? 0);
    const base = { path: f.path, ref: a.ref ?? null, sha: f.sha, size, url: f.html_url };
    if (size > MAX_FILE_BYTES || typeof f.content !== "string" || f.encoding !== "base64") {
      return { ...base, note: `File is larger than ${MAX_FILE_BYTES / 1024} KiB; not returned. Open it on GitHub instead.` };
    }
    const text = decodeText(f.content);
    if (text === null) return { ...base, binary: true, note: "Binary file; not returned." };
    const slice = text.slice(a.offset, a.offset + a.maxChars);
    const end = a.offset + slice.length;
    return { ...base, totalChars: text.length, offset: a.offset, text: slice, ...(end < text.length ? { nextOffset: end } : {}) };
  },
});

export const githubSearch = readTool({
  name: "github_search",
  title: "Search code, issues or pull requests",
  description:
    "Search with GitHub's syntax. kind=code searches file contents (qualify with repo:owner/name or org:name; 10 searches a minute); kind=issues and kind=pulls search issues or pull requests (e.g. 'repo:o/r is:open label:bug').",
  input: { kind: z.enum(["code", "issues", "pulls"]), query: z.string().min(1).max(256), limit: limitArg, page: pageArg },
  pagingHint: "Use a smaller limit and follow nextPage.",
  async run({ api }, a) {
    if (a.kind === "code") {
      const r = await api.get<{ total_count: number; items: Obj[] }>("/search/code", { q: a.query, per_page: a.limit, page: a.page }, { Accept: "application/vnd.github.text-match+json" });
      return {
        total: r.total_count,
        items: r.items.map((i) => ({
          repo: (i.repository as Obj | undefined)?.full_name,
          path: i.path,
          sha: i.sha,
          url: i.html_url,
          fragments: Array.isArray(i.text_matches) ? i.text_matches.map((m) => (m as Obj).fragment) : [],
        })),
        ...pageInfo(r.items.length, a.limit, a.page),
      };
    }
    const q = `${a.query} ${a.kind === "pulls" ? "is:pr" : "is:issue"}`;
    const r = await api.get<{ total_count: number; items: Obj[] }>("/search/issues", { q, per_page: a.limit, page: a.page, advanced_search: "true" });
    return {
      total: r.total_count,
      items: r.items.map((i) => ({ repo: String(i.repository_url ?? "").replace(/^.*\/repos\//, ""), ...shapeIssue(i) })),
      ...pageInfo(r.items.length, a.limit, a.page),
    };
  },
});

export const githubIssues = readTool({
  name: "github_issues",
  title: "Issues of a repository",
  description: "Issues of one repository (pull requests left out; see github_pulls), newest activity first.",
  input: {
    repo: repoArg,
    state: z.enum(["open", "closed", "all"]).default("open"),
    labels: z.array(z.string().min(1).max(100)).max(20).optional().describe("Only issues with all of these labels"),
    assignee: z.string().max(39).optional().describe("Login, 'none' or '*'"),
    since: z.string().datetime({ offset: true }).optional().describe("Only issues updated at or after this time (ISO 8601)"),
    limit: limitArg,
    page: pageArg,
  },
  pagingHint: "Use a smaller limit and follow nextPage.",
  async run({ api }, a) {
    const items = await api.get<Obj[]>(`${repoPath(a.repo)}/issues`, { state: a.state, labels: a.labels?.join(","), assignee: a.assignee, since: a.since, sort: "updated", per_page: a.limit, page: a.page });
    const issues = items.filter((i) => !i.pull_request).map(shapeIssue);
    return { repo: a.repo, issues, ...pageInfo(items.length, a.limit, a.page), ...(issues.length < items.length ? { note: "Pull requests on this page were left out; see github_pulls." } : {}) };
  },
});

export const githubIssue = readTool({
  name: "github_issue",
  title: "One issue with comments",
  description: "One issue (or the conversation of a pull request) with its body and comments, oldest first.",
  input: { repo: repoArg, number: numberArg, commentsLimit: z.number().int().min(0).max(100).default(50), commentsPage: pageArg },
  pagingHint: "Use a smaller commentsLimit and page with commentsPage.",
  async run({ api }, a) {
    const i = await api.get<Obj>(`${repoPath(a.repo)}/issues/${a.number}`);
    const comments = a.commentsLimit === 0 ? [] : await api.get<Obj[]>(`${repoPath(a.repo)}/issues/${a.number}/comments`, { per_page: a.commentsLimit, page: a.commentsPage });
    return { repo: a.repo, ...shapeIssue(i), body: i.body ?? "", locked: i.locked, comments: comments.map(shapeComment), commentsPage: pageInfo(comments.length, Math.max(a.commentsLimit, 1), a.commentsPage) };
  },
});

export const githubPulls = readTool({
  name: "github_pulls",
  title: "Pull requests of a repository",
  description: "Pull requests of one repository, newest activity first.",
  input: {
    repo: repoArg,
    state: z.enum(["open", "closed", "all"]).default("open"),
    base: z.string().max(255).optional().describe("Only pull requests into this branch"),
    head: z.string().max(300).optional().describe("Only pull requests from this branch, as owner:branch"),
    limit: limitArg,
    page: pageArg,
  },
  pagingHint: "Use a smaller limit and follow nextPage.",
  async run({ api }, a) {
    const items = await api.get<Obj[]>(`${repoPath(a.repo)}/pulls`, { state: a.state, base: a.base, head: a.head, sort: "updated", direction: "desc", per_page: a.limit, page: a.page });
    return { repo: a.repo, pulls: items.map(shapePull), ...pageInfo(items.length, a.limit, a.page) };
  },
});

const MAX_PULL_FILES = 100;

export const githubPull = readTool({
  name: "github_pull",
  title: "One pull request",
  description:
    `One pull request: details and body, changed files (first ${MAX_PULL_FILES}, with patch excerpts), review comments, reviews, and a checks summary for the head commit.`,
  input: { repo: repoArg, number: numberArg, patches: z.boolean().default(true).describe("Include each file's diff excerpt (capped)") },
  pagingHint: "Call again with patches=false.",
  async run({ api }, a) {
    const base = repoPath(a.repo);
    const p = await api.get<Obj>(`${base}/pulls/${a.number}`);
    const sha = (p.head as Obj | undefined)?.sha as string | undefined;
    const [files, comments, reviews, checks, status] = await Promise.all([
      api.get<Obj[]>(`${base}/pulls/${a.number}/files`, { per_page: MAX_PULL_FILES }),
      api.get<Obj[]>(`${base}/pulls/${a.number}/comments`, { per_page: 100 }),
      api.get<Obj[]>(`${base}/pulls/${a.number}/reviews`, { per_page: 100 }),
      sha ? api.get<{ total_count: number; check_runs: Obj[] }>(`${base}/commits/${sha}/check-runs`, { per_page: 100 }) : Promise.resolve({ total_count: 0, check_runs: [] }),
      sha ? api.get<{ state: string; total_count: number }>(`${base}/commits/${sha}/status`) : Promise.resolve(undefined),
    ]);
    const byConclusion: Record<string, number> = {};
    for (const c of checks.check_runs) {
      const k = String(c.status === "completed" ? (c.conclusion ?? "unknown") : c.status);
      byConclusion[k] = (byConclusion[k] ?? 0) + 1;
    }
    return {
      repo: a.repo,
      ...shapePull(p),
      body: p.body ?? "",
      mergeable: p.mergeable ?? null,
      changes: { commits: p.commits, additions: p.additions, deletions: p.deletions, changedFiles: p.changed_files },
      files: files.map((f) => ({ path: f.filename, status: f.status, additions: f.additions, deletions: f.deletions, ...(a.patches && typeof f.patch === "string" ? { patch: (f.patch as string).slice(0, 4000) } : {}) })),
      reviews: reviews.map((r) => ({ author: (r.user as Obj | null)?.login, state: r.state, submittedAt: r.submitted_at, body: r.body })),
      reviewComments: comments.map((c) => ({ ...shapeComment(c), path: c.path, line: c.line ?? null })),
      checks: { total: checks.total_count, byConclusion, runs: checks.check_runs.slice(0, 30).map((c) => ({ name: c.name, status: c.status, conclusion: c.conclusion ?? null })), commitStatus: status?.state ?? null },
    };
  },
});

export const githubCommits = readTool({
  name: "github_commits",
  title: "Commit history",
  description: "Commits of a branch or ref (default: the default branch), newest first; filter by path, author and time.",
  input: {
    repo: repoArg,
    ref: refArg.optional().describe("Branch, tag or commit sha to start from"),
    path: pathArg.optional().describe("Only commits touching this path"),
    author: z.string().max(100).optional().describe("Login or e-mail"),
    since: z.string().datetime({ offset: true }).optional(),
    until: z.string().datetime({ offset: true }).optional(),
    limit: limitArg,
    page: pageArg,
  },
  pagingHint: "Use a smaller limit and follow nextPage.",
  async run({ api }, a) {
    const items = await api.get<Obj[]>(`${repoPath(a.repo)}/commits`, { sha: a.ref, path: a.path, author: a.author, since: a.since, until: a.until, per_page: a.limit, page: a.page });
    return {
      repo: a.repo,
      commits: items.map((c) => {
        const commit = (c.commit ?? {}) as Obj;
        const author = (commit.author ?? {}) as Obj;
        return { sha: c.sha, message: commit.message, author: author.name, login: (c.author as Obj | null)?.login ?? null, date: author.date, url: c.html_url };
      }),
      ...pageInfo(items.length, a.limit, a.page),
    };
  },
});

export const githubWorkflowRuns = readTool({
  name: "github_workflow_runs",
  title: "GitHub Actions runs",
  description: "Recent GitHub Actions workflow runs of a repository with status and conclusion; filter by branch, status or event.",
  input: {
    repo: repoArg,
    branch: z.string().max(255).optional(),
    status: z.enum(["completed", "action_required", "cancelled", "failure", "neutral", "skipped", "stale", "success", "timed_out", "in_progress", "queued", "requested", "waiting", "pending"]).optional(),
    event: z.string().max(50).optional().describe("e.g. push, pull_request, schedule"),
    limit: limitArg,
    page: pageArg,
  },
  pagingHint: "Use a smaller limit and follow nextPage.",
  async run({ api }, a) {
    const r = await api.get<{ total_count: number; workflow_runs: Obj[] }>(`${repoPath(a.repo)}/actions/runs`, { branch: a.branch, status: a.status, event: a.event, per_page: a.limit, page: a.page });
    return {
      repo: a.repo,
      total: r.total_count,
      runs: r.workflow_runs.map((w) => ({ id: w.id, name: w.name, title: w.display_title, event: w.event, branch: w.head_branch, sha: w.head_sha, status: w.status, conclusion: w.conclusion ?? null, createdAt: w.created_at, url: w.html_url })),
      ...pageInfo(r.workflow_runs.length, a.limit, a.page),
    };
  },
});

export const GITHUB_READ_TOOLS = [githubRepos, githubRepo, githubTree, githubFile, githubSearch, githubIssues, githubIssue, githubPulls, githubPull, githubCommits, githubWorkflowRuns];
