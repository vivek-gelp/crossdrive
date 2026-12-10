/**
 * Write tools of the GitHub service. Deliberately absent at every level and option: deleting anything (repos,
 * branches, tags, files, releases, comments, issues), force-pushes, repository settings, secrets. Changes to the
 * default branch, merging, releases and Actions runs need an option the owner turns on per label (options.ts below).
 */
import { z } from "zod";
import type { ServiceApi } from "../http";
import { writeTool, type ServiceCtx } from "../types";
import { branchArg, branchSha, encodePath, getRepo, isNotFound, MAX_FILE_BYTES, numberArg, pathArg, refArg, repoArg, repoPath } from "./api";
import { GITHUB_OPTIONS } from "./options";

type Obj = Record<string, unknown>;

const title = z.string().min(1).max(256);
const body = z.string().max(65_000);
const labels = z.array(z.string().min(1).max(100)).max(20);

async function issueOrPull(api: ServiceApi, repo: string, n: number): Promise<Obj> {
  return api.get<Obj>(`${repoPath(repo)}/issues/${n}`);
}

export const githubIssueCreate = writeTool({
  name: "github_issue_create",
  title: "Create an issue",
  description: "Open a new issue with a title and optional body, labels and assignees.",
  input: { repo: repoArg, title, body: body.optional(), labels: labels.optional(), assignees: z.array(z.string().min(1).max(39)).max(10).optional() },
  async plan({ api }, a) {
    const r = await getRepo(api, a.repo);
    if (r.has_issues === false) throw new Error(`${a.repo} has issues turned off.`);
    if (r.archived) throw new Error(`${a.repo} is archived (read only).`);
    return `Create issue "${a.title}" in ${a.repo}${a.labels?.length ? ` with labels ${a.labels.join(", ")}` : ""}.`;
  },
  async run({ api }, a) {
    const i = await api.post<Obj>(`${repoPath(a.repo)}/issues`, { title: a.title, body: a.body, labels: a.labels, assignees: a.assignees });
    return { number: i.number, url: i.html_url, state: i.state };
  },
  audit: (a, r) => ({ target: `${a.repo}#${String(r.number)}`, summary: `created issue "${a.title}"` }),
});

export const githubIssueUpdate = writeTool({
  name: "github_issue_update",
  title: "Update an issue",
  description:
    "Change an issue's (or pull request's) title, body, labels, assignees, milestone or state. state=closed closes it (reversible: state=open reopens); labels and assignees replace the whole set; milestone=null removes it. Nothing is deleted.",
  input: {
    repo: repoArg,
    number: numberArg,
    title: title.optional(),
    body: body.optional().describe("Replaces the whole body (GitHub keeps the edit history)"),
    labels: labels.optional().describe("The complete new label set"),
    assignees: z.array(z.string().min(1).max(39)).max(10).optional().describe("The complete new set of assignees (logins)"),
    milestone: z.number().int().min(1).nullable().optional().describe("Milestone number; null removes the milestone"),
    state: z.enum(["open", "closed"]).optional(),
    stateReason: z.enum(["completed", "not_planned", "reopened"]).optional(),
  },
  destructive: true,
  idempotent: true,
  async plan({ api }, a) {
    const changes = (["title", "body", "labels", "assignees", "milestone", "state", "stateReason"] as const).filter((k) => a[k] !== undefined);
    if (!changes.length) throw new Error("Nothing to change: give title, body, labels, assignees, milestone or state.");
    const i = await issueOrPull(api, a.repo, a.number);
    const kind = i.pull_request ? "pull request" : "issue";
    const parts = changes.map((k) =>
      k === "state" ? `state ${String(i.state)} -> ${a.state}` : k === "labels" ? `labels -> [${a.labels!.join(", ")}]` : k === "assignees" ? `assignees -> [${a.assignees!.join(", ")}]` : k === "milestone" ? `milestone -> ${a.milestone ?? "none"}` : k,
    );
    return `Update ${kind} ${a.repo}#${a.number} ("${String(i.title)}"): ${parts.join(", ")}.`;
  },
  async run({ api }, a) {
    const i = await api.patch<Obj>(`${repoPath(a.repo)}/issues/${a.number}`, {
      title: a.title,
      body: a.body,
      labels: a.labels,
      assignees: a.assignees,
      ...(a.milestone !== undefined ? { milestone: a.milestone } : {}),
      state: a.state,
      state_reason: a.stateReason,
    });
    return { number: i.number, state: i.state, title: i.title, url: i.html_url };
  },
  audit: (a, r) => ({ target: `${a.repo}#${a.number}`, summary: `updated ${["title", "body", "labels", "assignees", "milestone", "state"].filter((k) => (a as Record<string, unknown>)[k] !== undefined).join(", ")}${a.state ? ` (now ${String(r.state)})` : ""}` }),
});

export const githubComment = writeTool({
  name: "github_comment",
  title: "Comment on an issue or pull request",
  description: "Add a comment to an issue or a pull request's conversation.",
  input: { repo: repoArg, number: numberArg, body: body.min(1) },
  async plan({ api }, a) {
    const i = await issueOrPull(api, a.repo, a.number);
    if (i.locked) throw new Error(`${a.repo}#${a.number} is locked; comments are limited to collaborators.`);
    return `Comment on ${i.pull_request ? "pull request" : "issue"} ${a.repo}#${a.number} ("${String(i.title)}"), ${a.body.length} characters.`;
  },
  async run({ api }, a) {
    const c = await api.post<Obj>(`${repoPath(a.repo)}/issues/${a.number}/comments`, { body: a.body });
    return { id: c.id, url: c.html_url };
  },
  audit: (a, r) => ({ target: `${a.repo}#${a.number}`, summary: `commented (comment ${String(r.id)})` }),
});

export const githubBranchCreate = writeTool({
  name: "github_branch_create",
  title: "Create a branch",
  description: "Create a new branch from another branch or a commit (default: the default branch). Fails when the branch exists; never moves an existing branch.",
  input: { repo: repoArg, branch: branchArg, from: refArg.optional().describe("Branch name or 40-character commit sha to start from") },
  async plan({ api }, a) {
    const r = await getRepo(api, a.repo);
    if (await branchSha(api, a.repo, a.branch)) throw new Error(`Branch ${a.branch} already exists in ${a.repo}; nothing was changed.`);
    const from = a.from ?? (r.default_branch as string);
    const sha = /^[0-9a-f]{40}$/.test(from) ? from : await branchSha(api, a.repo, from);
    if (!sha) throw new Error(`Branch ${from} does not exist in ${a.repo}.`);
    return { summary: `Create branch ${a.branch} in ${a.repo} from ${from} (${sha.slice(0, 7)}).`, details: { sha } };
  },
  async run({ api }, a) {
    const r = await getRepo(api, a.repo);
    const from = a.from ?? (r.default_branch as string);
    const sha = /^[0-9a-f]{40}$/.test(from) ? from : await branchSha(api, a.repo, from);
    if (!sha) throw new Error(`Branch ${from} does not exist in ${a.repo}.`);
    const ref = await api.post<{ ref: string; object: { sha: string } }>(`${repoPath(a.repo)}/git/refs`, { ref: `refs/heads/${a.branch}`, sha });
    return { branch: a.branch, sha: ref.object.sha };
  },
  audit: (a, r) => ({ target: `${a.repo}@${a.branch}`, summary: `created branch from ${a.from ?? "default branch"} at ${r.sha.slice(0, 7)}` }),
});

interface PutTarget {
  defaultBranch: string;
  existingSha?: string;
}

/**
 * The default branch is written only with the "default-branch" option; otherwise changes go on another branch and
 * reach it through a pull request. GitHub's own branch protection still applies on top.
 */
export function assertBranchWritable(ctx: Pick<ServiceCtx, "label" | "options">, repo: string, branch: string, defaultBranch: string, tool: string): void {
  const o = GITHUB_OPTIONS.defaultBranch;
  if (branch !== defaultBranch || ctx.options?.includes(o.id)) return;
  throw new Error(
    `${branch} is the default branch of ${repo}; ${tool} writes to it only with the "${o.title}" option, which is off for ${ctx.label}; nothing was done. ` +
      "Create a branch (github_branch_create), put the change there and open a pull request (github_pull_create), or ask the owner to turn the option on on /connect.",
  );
}

async function putTarget(ctx: Pick<ServiceCtx, "api" | "label" | "options">, a: { repo: string; branch: string; path: string; sha?: string }): Promise<PutTarget> {
  const api = ctx.api;
  const r = await getRepo(api, a.repo);
  const defaultBranch = r.default_branch as string;
  if (r.archived) throw new Error(`${a.repo} is archived (read only).`);
  assertBranchWritable(ctx, a.repo, a.branch, defaultBranch, "github_file_put");
  if (!(await branchSha(api, a.repo, a.branch))) throw new Error(`Branch ${a.branch} does not exist in ${a.repo}; create it first with github_branch_create.`);
  let existingSha: string | undefined;
  try {
    const f = await api.get<Obj | Obj[]>(`${repoPath(a.repo)}/contents/${encodePath(a.path)}`, { ref: a.branch });
    if (Array.isArray(f) || f.type !== "file") throw new Error(`${a.path} is a folder or not a regular file on ${a.branch}.`);
    existingSha = f.sha as string;
  } catch (e) {
    if (!isNotFound(e)) throw e;
  }
  if (existingSha && !a.sha) throw new Error(`${a.path} already exists on ${a.branch}; pass its current sha (from github_file) to update it.`);
  if (existingSha && a.sha && a.sha !== existingSha) throw new Error(`${a.path} changed on ${a.branch} (current sha ${existingSha.slice(0, 7)}, given ${a.sha.slice(0, 7)}); read it again first.`);
  if (!existingSha && a.sha) throw new Error(`${a.path} does not exist on ${a.branch}; omit sha to create it.`);
  return { defaultBranch, existingSha };
}

function contentBytes(a: { content: string; encoding: "utf8" | "base64" }): Buffer {
  const buf = a.encoding === "base64" ? Buffer.from(a.content, "base64") : Buffer.from(a.content, "utf8");
  if (buf.length > MAX_FILE_BYTES) throw new Error(`Content is ${buf.length} bytes; github_file_put sends at most ${MAX_FILE_BYTES} bytes.`);
  return buf;
}

export const githubFilePut = writeTool({
  name: "github_file_put",
  title: "Create or update a file on a branch",
  description:
    `Commit one file (create, or update with its current sha) to a branch, at most ${MAX_FILE_BYTES / 1024} KiB. ` +
    'The default branch is refused unless the owner turned on the "Commit to the default branch" option for the account: otherwise put the change on a branch and open a pull request. Several files in one commit: github_files_put.',
  input: {
    repo: repoArg,
    branch: branchArg,
    path: pathArg,
    content: z.string().max(1_500_000),
    encoding: z.enum(["utf8", "base64"]).default("utf8"),
    message: z.string().min(1).max(1000).describe("Commit message"),
    sha: z.string().regex(/^[0-9a-f]{40}$/).optional().describe("Current blob sha of the file (from github_file); required to update an existing file"),
  },
  destructive: true,
  async plan(ctx, a) {
    const bytes = contentBytes(a).length;
    const t = await putTarget(ctx, a);
    return `${t.existingSha ? "Update" : "Create"} ${a.path} on ${a.branch === t.defaultBranch ? "the default branch " : "branch "}${a.branch} of ${a.repo} (${bytes} bytes), commit "${a.message.split("\n")[0]}".`;
  },
  async run(ctx, a) {
    const { api } = ctx;
    const buf = contentBytes(a);
    const t = await putTarget(ctx, a);
    const r = await api.put<{ content?: Obj; commit?: Obj }>(`${repoPath(a.repo)}/contents/${encodePath(a.path)}`, {
      message: a.message,
      content: buf.toString("base64"),
      branch: a.branch,
      ...(t.existingSha ? { sha: t.existingSha } : {}),
    });
    return { path: a.path, branch: a.branch, created: !t.existingSha, sha: r.content?.sha, commit: r.commit?.sha, url: r.content?.html_url };
  },
  audit: (a, r) => ({ target: `${a.repo}@${a.branch}:${a.path}`, summary: `${r.created ? "created" : "updated"} file, commit ${String(r.commit ?? "").slice(0, 7)}` }),
});

export const githubPullCreate = writeTool({
  name: "github_pull_create",
  title: "Open a pull request",
  description:
    'Open a pull request from a branch (head) into base (default: the default branch). Draft by default. Merging needs github_pull_merge and the "Merge pull requests" option; otherwise a person merges it on GitHub.',
  input: {
    repo: repoArg,
    head: z.string().min(1).max(300).describe("Branch with the changes (owner:branch for a fork)"),
    base: branchArg.optional(),
    title,
    body: body.optional(),
    draft: z.boolean().default(true),
  },
  async plan({ api }, a) {
    const r = await getRepo(api, a.repo);
    const base = a.base ?? (r.default_branch as string);
    if (!a.head.includes(":") && !(await branchSha(api, a.repo, a.head))) throw new Error(`Branch ${a.head} does not exist in ${a.repo}.`);
    if (!(await branchSha(api, a.repo, base))) throw new Error(`Base branch ${base} does not exist in ${a.repo}.`);
    if (a.head === base) throw new Error("head and base are the same branch.");
    return `Open ${a.draft ? "a draft" : "a"} pull request "${a.title}" in ${a.repo}: ${a.head} -> ${base}.`;
  },
  async run({ api }, a) {
    const base = a.base ?? ((await getRepo(api, a.repo)).default_branch as string);
    const p = await api.post<Obj>(`${repoPath(a.repo)}/pulls`, { title: a.title, head: a.head, base, body: a.body, draft: a.draft });
    return { number: p.number, url: p.html_url, draft: p.draft, base };
  },
  audit: (a, r) => ({ target: `${a.repo}#${String(r.number)}`, summary: `opened ${r.draft ? "draft " : ""}pull request "${a.title}" (${a.head} -> ${r.base})` }),
});

export const GITHUB_WRITE_TOOLS = [githubIssueCreate, githubIssueUpdate, githubComment, githubBranchCreate, githubFilePut, githubPullCreate];
