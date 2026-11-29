/**
 * GitHub REST helpers for the github_* tools: argument schemas, path building and result shaping. Docs:
 * https://docs.github.com/en/rest (API version 2026-03-10). Raw objects are trimmed to the fields an AI client needs.
 */
import { z } from "zod";
import { ServiceHttpError, type ServiceApi } from "../http";

export const API_VERSION = "2026-03-10";
export const GITHUB_API = "https://api.github.com";
/** Largest file github_file returns, and the largest content github_file_put sends. */
export const MAX_FILE_BYTES = 1024 * 1024;
export const MAX_TREE_ENTRIES = 2000;

const REPO_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;
export const repoArg = z
  .string()
  .regex(REPO_RE, "repo must be owner/name, e.g. octo-org/website")
  .refine((r) => !/\/\.{1,2}$/.test(r), "repo must be owner/name")
  .describe("Repository as owner/name, e.g. octo-org/website");
export const refArg = z
  .string()
  .min(1)
  .max(255)
  .regex(/^[^\s~^:?*[\\]+$/, "not a valid branch, tag or commit")
  .refine((r) => !r.includes("..") && !r.startsWith("/") && !r.endsWith("/"), "not a valid branch, tag or commit");
export const branchArg = refArg.refine((r) => !/^refs\//.test(r) && !r.endsWith(".lock") && r !== "@", "give the branch name without refs/heads/");
export const pathArg = z
  .string()
  .min(1)
  .max(1024)
  .refine((p) => !p.split("/").some((s) => s === ".." || s === "."), "path may not contain . or .. segments")
  .describe("Path inside the repository, e.g. src/index.ts");
export const numberArg = z.number().int().min(1).describe("Issue or pull request number");
export const limitArg = z.number().int().min(1).max(100).default(30).describe("Items per page (max 100)");
export const pageArg = z.number().int().min(1).max(100).default(1).describe("Page number, from 1");

export function repoPath(repo: string): string {
  const [owner, name] = repo.split("/");
  return `/repos/${encodeURIComponent(owner!)}/${encodeURIComponent(name!)}`;
}

export function encodePath(p: string): string {
  return p
    .replace(/^\/+|\/+$/g, "")
    .split("/")
    .map(encodeURIComponent)
    .join("/");
}

export const isNotFound = (e: unknown) => e instanceof ServiceHttpError && e.status === 404;

/** Pagination fields for a page of `items`: a full page means there may be more. */
export function pageInfo(count: number, limit: number, page: number) {
  return { page, hasMore: count >= limit, ...(count >= limit ? { nextPage: page + 1 } : {}) };
}

type Obj = Record<string, unknown>;
const user = (u: unknown) => (u && typeof u === "object" ? ((u as Obj).login as string | undefined) : undefined);

export function shapeRepo(r: Obj) {
  return {
    repo: r.full_name,
    private: r.private,
    description: r.description ?? null,
    defaultBranch: r.default_branch,
    language: r.language ?? null,
    archived: r.archived,
    fork: r.fork,
    stars: r.stargazers_count,
    openIssues: r.open_issues_count,
    pushedAt: r.pushed_at,
    updatedAt: r.updated_at,
    url: r.html_url,
  };
}

export function shapeIssue(i: Obj) {
  return {
    number: i.number,
    title: i.title,
    state: i.state,
    stateReason: i.state_reason ?? null,
    author: user(i.user),
    labels: Array.isArray(i.labels) ? i.labels.map((l) => (typeof l === "string" ? l : (l as Obj).name)) : [],
    assignees: Array.isArray(i.assignees) ? i.assignees.map(user) : [],
    comments: i.comments,
    isPullRequest: i.pull_request !== undefined && i.pull_request !== null,
    createdAt: i.created_at,
    updatedAt: i.updated_at,
    closedAt: i.closed_at ?? null,
    url: i.html_url,
  };
}

export function shapeComment(c: Obj) {
  return { id: c.id, author: user(c.user), createdAt: c.created_at, updatedAt: c.updated_at, body: c.body, url: c.html_url };
}

export function shapePull(p: Obj) {
  const ref = (x: unknown) => (x && typeof x === "object" ? { ref: (x as Obj).ref, sha: (x as Obj).sha, repo: ((x as Obj).repo as Obj | null)?.full_name ?? null } : null);
  return {
    number: p.number,
    title: p.title,
    state: p.state,
    draft: p.draft,
    merged: p.merged ?? (p.merged_at ? true : undefined),
    author: user(p.user),
    head: ref(p.head),
    base: ref(p.base),
    labels: Array.isArray(p.labels) ? p.labels.map((l) => (l as Obj).name) : [],
    createdAt: p.created_at,
    updatedAt: p.updated_at,
    mergedAt: p.merged_at ?? null,
    url: p.html_url,
  };
}

export async function getRepo(api: ServiceApi, repo: string): Promise<Obj> {
  return api.get<Obj>(repoPath(repo));
}

/** The commit sha a branch points at, or undefined when the branch does not exist. */
export async function branchSha(api: ServiceApi, repo: string, branch: string): Promise<string | undefined> {
  try {
    const r = await api.get<{ object?: { sha?: string } }>(`${repoPath(repo)}/git/ref/heads/${encodePath(branch)}`);
    return r.object?.sha;
  } catch (e) {
    if (isNotFound(e)) return undefined;
    throw e;
  }
}

/** Decode a contents API file; null when it looks binary. */
export function decodeText(b64: string): string | null {
  const buf = Buffer.from(b64.replace(/\n/g, ""), "base64");
  if (buf.subarray(0, 8000).includes(0)) return null;
  return buf.toString("utf8");
}
