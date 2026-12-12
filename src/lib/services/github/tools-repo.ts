/**
 * Repository tools beyond single files and issues: a multi-file commit, labels, new repositories (option
 * "create-repos"), releases (option "releases") and GitHub Actions runs (option "actions"), with the read tools they
 * need. A new repository never replaces an existing one. Nothing here deletes a file, tag, release,
 * label or run: github_files_put only adds or replaces files, and a ref is only ever moved forward (force=false).
 */
import { z } from "zod";
import type { ServiceApi } from "../http";
import { readTool, writeTool, type ServiceCtx } from "../types";
import { branchArg, branchSha, encodePath, getRepo, isNotFound, limitArg, MAX_FILE_BYTES, pageArg, pageInfo, pathArg, refArg, repoArg, repoPath, shapeRepo } from "./api";
import { GITHUB_OPTIONS } from "./options";
import { assertBranchWritable } from "./tools-write";

type Obj = Record<string, unknown>;

/** Total content one github_files_put commit sends. */
export const MAX_COMMIT_BYTES = 5 * 1024 * 1024;
export const MAX_COMMIT_FILES = 100;

const fileEntry = z.object({
  path: pathArg,
  content: z.string().max(1_500_000),
  encoding: z.enum(["utf8", "base64"]).default("utf8"),
});

type FileEntry = z.infer<typeof fileEntry>;

function entryBytes(files: FileEntry[]): Buffer[] {
  const bufs = files.map((f) => (f.encoding === "base64" ? Buffer.from(f.content, "base64") : Buffer.from(f.content, "utf8")));
  bufs.forEach((b, i) => {
    if (b.length > MAX_FILE_BYTES) throw new Error(`${files[i]!.path} is ${b.length} bytes; one file may be at most ${MAX_FILE_BYTES} bytes.`);
  });
  const total = bufs.reduce((n, b) => n + b.length, 0);
  if (total > MAX_COMMIT_BYTES) throw new Error(`The files total ${total} bytes; one commit sends at most ${MAX_COMMIT_BYTES} bytes. Split it into several commits.`);
  const paths = files.map((f) => f.path.replace(/^\/+|\/+$/g, ""));
  const dup = paths.find((p, i) => paths.indexOf(p) !== i);
  if (dup) throw new Error(`${dup} is listed twice.`);
  return bufs;
}

interface CommitTarget {
  head: string;
  defaultBranch: string;
  /** Path -> mode of the files that exist on the branch; undefined when GitHub cut the tree listing. */
  existing?: Map<string, string>;
}

async function commitTarget(ctx: Pick<ServiceCtx, "api" | "label" | "options">, a: { repo: string; branch: string; files: FileEntry[]; expectHead?: string }): Promise<CommitTarget> {
  const r = await getRepo(ctx.api, a.repo);
  if (r.archived) throw new Error(`${a.repo} is archived (read only).`);
  const defaultBranch = r.default_branch as string;
  assertBranchWritable(ctx, a.repo, a.branch, defaultBranch, "github_files_put");
  const head = await branchSha(ctx.api, a.repo, a.branch);
  if (!head) throw new Error(`Branch ${a.branch} does not exist in ${a.repo}; create it first with github_branch_create.`);
  if (a.expectHead && a.expectHead !== head) throw new Error(`${a.branch} moved (now ${head.slice(0, 7)}, expected ${a.expectHead.slice(0, 7)}); read it again first.`);
  const t = await ctx.api.get<{ truncated?: boolean; tree: Obj[] }>(`${repoPath(a.repo)}/git/trees/${encodePath(a.branch)}`, { recursive: 1 });
  const all = new Map(t.tree.map((e) => [String(e.path), e]));
  for (const f of a.files) {
    const e = all.get(f.path.replace(/^\/+|\/+$/g, ""));
    if (e && e.type !== "blob") throw new Error(`${f.path} is a folder or a submodule on ${a.branch}, not a file.`);
  }
  const existing = t.truncated ? undefined : new Map([...all].filter(([, e]) => e.type === "blob").map(([p, e]) => [p, String(e.mode ?? "100644")]));
  return { head, defaultBranch, existing };
}

const describeFiles = (files: FileEntry[], t: CommitTarget) => {
  if (!t.existing) return `${files.length} file(s)`;
  const updated = files.filter((f) => t.existing!.has(f.path.replace(/^\/+|\/+$/g, ""))).length;
  return `${files.length} file(s): ${files.length - updated} new, ${updated} updated`;
};

export const githubFilesPut = writeTool({
  name: "github_files_put",
  title: "Commit several files at once",
  description:
    `Commit up to ${MAX_COMMIT_FILES} files (created or replaced, each ≤ ${MAX_FILE_BYTES / 1024} KiB, ≤ ${MAX_COMMIT_BYTES / 1024 / 1024} MiB in all) to a branch as ONE commit. Never removes files and never force-pushes: ` +
    'if the branch moved meanwhile, nothing is written. The default branch is refused unless the owner turned on the "Commit to the default branch" option. expectHead pins the branch head the client last saw.',
  input: {
    repo: repoArg,
    branch: branchArg,
    message: z.string().min(1).max(1000).describe("Commit message"),
    files: z.array(fileEntry).min(1).max(MAX_COMMIT_FILES),
    expectHead: z
      .string()
      .regex(/^[0-9a-f]{40}$/)
      .optional()
      .describe("The branch's current commit sha; refused if it moved"),
  },
  destructive: true,
  async plan(ctx, a) {
    const bytes = entryBytes(a.files).reduce((n, b) => n + b.length, 0);
    const t = await commitTarget(ctx, a);
    return {
      summary: `Commit ${describeFiles(a.files, t)} (${bytes} bytes) to ${a.branch === t.defaultBranch ? "the default branch " : "branch "}${a.branch} of ${a.repo} on top of ${t.head.slice(0, 7)}, message "${a.message.split("\n")[0]}".`,
      details: { paths: a.files.map((f) => f.path) },
    };
  },
  async run(ctx, a) {
    const { api } = ctx;
    const bufs = entryBytes(a.files);
    const t = await commitTarget(ctx, a);
    const base = repoPath(a.repo);
    const parent = await api.get<{ tree: { sha: string } }>(`${base}/git/commits/${t.head}`);
    const blobs: string[] = [];
    for (const b of bufs) blobs.push((await api.post<{ sha: string }>(`${base}/git/blobs`, { content: b.toString("base64"), encoding: "base64" })).sha);
    const tree = await api.post<{ sha: string }>(`${base}/git/trees`, {
      base_tree: parent.tree.sha,
      tree: a.files.map((f, i) => {
        const path = f.path.replace(/^\/+|\/+$/g, "");
        // Keep an executable bit; everything else is a regular file. Never a null sha (that would remove the file).
        const mode = t.existing?.get(path) === "100755" ? "100755" : "100644";
        return { path, mode, type: "blob", sha: blobs[i]! };
      }),
    });
    const commit = await api.post<{ sha: string; html_url?: string }>(`${base}/git/commits`, { message: a.message, tree: tree.sha, parents: [t.head] });
    await api.patch(`${base}/git/refs/heads/${encodePath(a.branch)}`, { sha: commit.sha, force: false });
    return { branch: a.branch, commit: commit.sha, parent: t.head, files: a.files.length, url: commit.html_url };
  },
  audit: (a, r) => ({ target: `${a.repo}@${a.branch}`, summary: `committed ${a.files.length} file(s) in ${String(r.commit).slice(0, 7)}: ${a.files.map((f) => f.path).join(", ")}` }),
});

export const githubLabelCreate = writeTool({
  name: "github_label_create",
  title: "Create a label",
  description: "Create a repository label (name, colour, description) for issues and pull requests. Refused when it exists; existing labels are never changed or removed.",
  input: {
    repo: repoArg,
    name: z.string().min(1).max(50),
    color: z
      .string()
      .regex(/^#?[0-9a-fA-F]{6}$/, "a six-digit hex colour such as d73a4a")
      .default("ededed"),
    description: z.string().max(100).optional(),
  },
  async plan({ api }, a) {
    try {
      await api.get(`${repoPath(a.repo)}/labels/${encodeURIComponent(a.name)}`);
      throw new Error(`Label "${a.name}" already exists in ${a.repo}; nothing was changed.`);
    } catch (e) {
      if (!isNotFound(e)) throw e;
    }
    return `Create label "${a.name}" (#${a.color.replace(/^#/, "").toLowerCase()}) in ${a.repo}.`;
  },
  async run({ api }, a) {
    const l = await api.post<Obj>(`${repoPath(a.repo)}/labels`, { name: a.name, color: a.color.replace(/^#/, "").toLowerCase(), ...(a.description ? { description: a.description } : {}) });
    return { name: l.name, color: l.color, url: l.url };
  },
  audit: (a) => ({ target: `${a.repo}:label:${a.name}`, summary: `created label "${a.name}"` }),
});

// ---- New repositories (option "create-repos") -------------------------------------------------------------------

const repoNameArg = z
  .string()
  .regex(/^[A-Za-z0-9._-]{1,100}$/, "letters, digits, '.', '-' and '_' only, at most 100")
  .refine((n) => n !== "." && n !== ".." && !n.toLowerCase().endsWith(".git"), "not a valid repository name")
  .describe("Name of the new repository, e.g. website");

/** Where the repository goes: the token's own user (POST /user/repos) or an organisation it can see. */
async function repoOwner(api: ServiceApi, owner: string | undefined): Promise<{ login: string; org: boolean }> {
  const me = (await api.get<{ login: string }>("/user")).login;
  if (!owner || owner.toLowerCase() === me.toLowerCase()) return { login: me, org: false };
  try {
    const o = await api.get<Obj>(`/orgs/${encodeURIComponent(owner)}`);
    return { login: String(o.login ?? owner), org: true };
  } catch (e) {
    if (isNotFound(e)) throw new Error(`${owner} is not an organisation this token can see; leave owner out to create the repository for ${me}.`);
    throw e;
  }
}

export const githubRepoCreate = writeTool({
  name: "github_repo_create",
  title: "Create a repository",
  description:
    "Create a new, empty repository for the token's user or for an organisation (owner). Private by default; autoInit (default true) adds a README commit so the default branch exists and github_branch_create, " +
    "github_files_put and pull requests work at once. Refused when a repository of that name exists; nothing existing is changed.",
  input: {
    name: repoNameArg,
    owner: z
      .string()
      .regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/, "a GitHub user or organisation login")
      .optional()
      .describe("Organisation login; leave out for the token's own user"),
    description: z.string().max(350).optional(),
    private: z.boolean().default(true).describe("false makes it public"),
    autoInit: z.boolean().default(true).describe("Start with a README commit on the default branch"),
  },
  option: GITHUB_OPTIONS.createRepos.id,
  async plan({ api }, a) {
    const o = await repoOwner(api, a.owner);
    const full = `${o.login}/${a.name}`;
    try {
      await getRepo(api, full);
      throw new Error(`${full} already exists; nothing was changed.`);
    } catch (e) {
      if (!isNotFound(e)) throw e;
    }
    return `Create ${a.private ? "private" : "public"} repository ${full}${a.autoInit ? " with a README on main" : " (empty, no commits)"}${o.org ? " in the organisation" : ""}.`;
  },
  async run({ api }, a) {
    const o = await repoOwner(api, a.owner);
    const r = await api.post<Obj>(o.org ? `/orgs/${encodeURIComponent(o.login)}/repos` : "/user/repos", {
      name: a.name,
      ...(a.description ? { description: a.description } : {}),
      private: a.private,
      auto_init: a.autoInit,
    });
    return shapeRepo(r);
  },
  audit: (a, r) => ({ target: String(r.repo ?? a.name), summary: `created ${a.private ? "private" : "public"} repository${a.autoInit ? " with a README" : ""}` }),
});

// ---- Releases (option "releases") -------------------------------------------------------------------------------

const shapeRelease = (r: Obj) => ({
  id: r.id,
  tag: r.tag_name,
  name: r.name ?? null,
  draft: r.draft,
  prerelease: r.prerelease,
  target: r.target_commitish,
  author: (r.author as Obj | undefined)?.login,
  createdAt: r.created_at,
  publishedAt: r.published_at ?? null,
  assets: Array.isArray(r.assets) ? r.assets.map((x) => ({ name: (x as Obj).name, size: (x as Obj).size, downloads: (x as Obj).download_count })) : [],
  url: r.html_url,
});

export const githubReleases = readTool({
  name: "github_releases",
  title: "Releases",
  description: "Releases of a repository, newest first (drafts only when the token can push), with tag, name, state and assets; bodies are left out (see the release on GitHub).",
  input: { repo: repoArg, limit: limitArg, page: pageArg },
  pagingHint: "Use a smaller limit and follow nextPage.",
  async run({ api }, a) {
    const rs = await api.get<Obj[]>(`${repoPath(a.repo)}/releases`, { per_page: a.limit, page: a.page });
    return { repo: a.repo, releases: rs.map(shapeRelease), ...pageInfo(rs.length, a.limit, a.page) };
  },
});

const tagArg = z
  .string()
  .min(1)
  .max(255)
  .regex(/^[^\s~^:?*[\\]+$/, "not a valid tag name")
  .refine((t) => !t.includes("..") && !t.startsWith("/") && !t.endsWith("/") && !t.startsWith("refs/"), "give the tag name, e.g. v1.2.0");

async function releaseByTag(api: ServiceApi, repo: string, tag: string): Promise<Obj | undefined> {
  try {
    return await api.get<Obj>(`${repoPath(repo)}/releases/tags/${encodeURIComponent(tag)}`);
  } catch (e) {
    if (isNotFound(e)) return undefined;
    throw e;
  }
}

async function tagExists(api: ServiceApi, repo: string, tag: string): Promise<boolean> {
  try {
    await api.get(`${repoPath(repo)}/git/ref/tags/${encodePath(tag)}`);
    return true;
  } catch (e) {
    if (isNotFound(e)) return false;
    throw e;
  }
}

export const githubReleaseCreate = writeTool({
  name: "github_release_create",
  title: "Create a release",
  description:
    "Create a release for a tag. A new tag is made at target (a branch or commit, default: the default branch) when the release is published; an existing tag is used as it is and never moved. Draft by default: publish later with github_release_update draft=false.",
  input: {
    repo: repoArg,
    tag: tagArg,
    target: refArg.optional().describe("Branch or 40-character commit sha for a new tag (ignored when the tag exists)"),
    name: z.string().max(256).optional(),
    body: z.string().max(125_000).optional().describe("Release notes (Markdown)"),
    draft: z.boolean().default(true),
    prerelease: z.boolean().default(false),
    generateNotes: z.boolean().default(false).describe("Let GitHub write notes from merged pull requests"),
  },
  option: GITHUB_OPTIONS.releases.id,
  async plan({ api }, a) {
    const r = await getRepo(api, a.repo);
    if (r.archived) throw new Error(`${a.repo} is archived (read only).`);
    if (await releaseByTag(api, a.repo, a.tag)) throw new Error(`${a.repo} already has a release for tag ${a.tag}; change it with github_release_update.`);
    const exists = await tagExists(api, a.repo, a.tag);
    const target = a.target ?? (r.default_branch as string);
    if (!exists && !/^[0-9a-f]{40}$/.test(target) && !(await branchSha(api, a.repo, target))) throw new Error(`Branch ${target} does not exist in ${a.repo}.`);
    const where = exists ? `existing tag ${a.tag}` : `new tag ${a.tag} at ${target}`;
    return `Create ${a.draft ? "a draft" : a.prerelease ? "a published pre-release" : "a published"} release "${a.name ?? a.tag}" in ${a.repo} for ${where}.`;
  },
  async run({ api }, a) {
    const exists = await tagExists(api, a.repo, a.tag);
    const target = a.target ?? ((await getRepo(api, a.repo)).default_branch as string);
    const r = await api.post<Obj>(`${repoPath(a.repo)}/releases`, {
      tag_name: a.tag,
      ...(exists ? {} : { target_commitish: target }),
      ...(a.name ? { name: a.name } : {}),
      ...(a.body ? { body: a.body } : {}),
      draft: a.draft,
      prerelease: a.prerelease,
      generate_release_notes: a.generateNotes,
    });
    return shapeRelease(r);
  },
  audit: (a, r) => ({ target: `${a.repo}@${a.tag}`, summary: `created ${r.draft ? "draft " : ""}release ${String(r.id)} for ${a.tag}` }),
});

export const githubReleaseUpdate = writeTool({
  name: "github_release_update",
  title: "Update or publish a release",
  description: "Change a release's name, notes, pre-release flag or 'latest' mark, or publish a draft (draft=false). The tag is never changed or moved.",
  input: {
    repo: repoArg,
    releaseId: z.number().int().min(1).describe("Release id from github_releases"),
    name: z.string().max(256).optional(),
    body: z.string().max(125_000).optional().describe("Replaces the release notes"),
    draft: z.literal(false).optional().describe("false publishes a draft (a published release cannot go back to draft here)"),
    prerelease: z.boolean().optional(),
    makeLatest: z.enum(["true", "false", "legacy"]).optional(),
  },
  option: GITHUB_OPTIONS.releases.id,
  destructive: true,
  idempotent: true,
  async plan({ api }, a) {
    const changes = (["name", "body", "draft", "prerelease", "makeLatest"] as const).filter((k) => a[k] !== undefined);
    if (!changes.length) throw new Error("Nothing to change: give name, body, draft, prerelease or makeLatest.");
    const r = await api.get<Obj>(`${repoPath(a.repo)}/releases/${a.releaseId}`);
    const what = changes.map((k) => (k === "draft" ? (r.draft ? "publish the draft" : "draft (already published)") : k));
    return `Update release ${a.releaseId} (${String(r.tag_name)}) in ${a.repo}: ${what.join(", ")}.`;
  },
  async run({ api }, a) {
    const r = await api.patch<Obj>(`${repoPath(a.repo)}/releases/${a.releaseId}`, {
      ...(a.name !== undefined ? { name: a.name } : {}),
      ...(a.body !== undefined ? { body: a.body } : {}),
      ...(a.draft !== undefined ? { draft: a.draft } : {}),
      ...(a.prerelease !== undefined ? { prerelease: a.prerelease } : {}),
      ...(a.makeLatest !== undefined ? { make_latest: a.makeLatest } : {}),
    });
    return shapeRelease(r);
  },
  audit: (a, r) => ({ target: `${a.repo}@${String(r.tag)}`, summary: `updated release ${a.releaseId}: ${["name", "body", "draft", "prerelease", "makeLatest"].filter((k) => (a as Obj)[k] !== undefined).join(", ")}` }),
});

// ---- GitHub Actions (option "actions") --------------------------------------------------------------------------

export const githubWorkflows = readTool({
  name: "github_workflows",
  title: "GitHub Actions workflows",
  description: "Workflows of a repository: id, name, file path and state. github_workflow_start takes the id or the file name.",
  input: { repo: repoArg, limit: limitArg, page: pageArg },
  async run({ api }, a) {
    const r = await api.get<{ total_count: number; workflows: Obj[] }>(`${repoPath(a.repo)}/actions/workflows`, { per_page: a.limit, page: a.page });
    return {
      repo: a.repo,
      total: r.total_count,
      workflows: r.workflows.map((w) => ({ id: w.id, name: w.name, path: w.path, file: String(w.path ?? "").split("/").pop(), state: w.state, url: w.html_url })),
      ...pageInfo(r.workflows.length, a.limit, a.page),
    };
  },
});

const workflowArg = z
  .union([z.number().int().min(1), z.string().regex(/^[A-Za-z0-9._-]{1,100}\.ya?ml$/, "a workflow file name such as ci.yml")])
  .describe("Workflow id or file name (e.g. deploy.yml), from github_workflows");
const runIdArg = z.number().int().min(1).describe("Run id from github_workflow_runs");

async function getRun(api: ServiceApi, repo: string, id: number): Promise<Obj> {
  return api.get<Obj>(`${repoPath(repo)}/actions/runs/${id}`);
}

export const githubWorkflowStart = writeTool({
  name: "github_workflow_start",
  title: "Start a workflow",
  description:
    "Start a GitHub Actions workflow that has a workflow_dispatch trigger, on a branch, with optional inputs. Workflows run with the repository's own secrets and may deploy or spend Actions minutes. The new run shows in github_workflow_runs shortly after.",
  input: {
    repo: repoArg,
    workflow: workflowArg,
    ref: branchArg.describe("Branch to run on"),
    inputs: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_-]{0,99}$/), z.string().max(10_000)).optional().describe("Workflow inputs (at most 25)"),
  },
  option: GITHUB_OPTIONS.actions.id,
  async plan({ api }, a) {
    if (a.inputs && Object.keys(a.inputs).length > 25) throw new Error("GitHub accepts at most 25 workflow inputs.");
    const w = await api.get<Obj>(`${repoPath(a.repo)}/actions/workflows/${encodeURIComponent(String(a.workflow))}`);
    if (w.state !== "active") throw new Error(`Workflow ${String(w.name)} is ${String(w.state)}; turn it on on GitHub first.`);
    if (!(await branchSha(api, a.repo, a.ref))) throw new Error(`Branch ${a.ref} does not exist in ${a.repo}.`);
    const n = Object.keys(a.inputs ?? {}).length;
    return `Start workflow "${String(w.name)}" (${String(w.path)}) in ${a.repo} on ${a.ref}${n ? ` with ${n} input${n === 1 ? "" : "s"}` : ""}.`;
  },
  async run({ api }, a) {
    await api.post(`${repoPath(a.repo)}/actions/workflows/${encodeURIComponent(String(a.workflow))}/dispatches`, { ref: a.ref, ...(a.inputs ? { inputs: a.inputs } : {}) });
    return { started: true, workflow: a.workflow, ref: a.ref, note: "GitHub queued the run; find it with github_workflow_runs." };
  },
  audit: (a) => ({ target: `${a.repo}:workflow:${a.workflow}@${a.ref}`, summary: `started workflow ${a.workflow} on ${a.ref}${a.inputs ? ` (inputs: ${Object.keys(a.inputs).join(", ")})` : ""}` }),
});

export const githubWorkflowRerun = writeTool({
  name: "github_workflow_rerun",
  title: "Re-run a workflow run",
  description: "Re-run a finished GitHub Actions run: only its failed jobs (default) or all of them.",
  input: { repo: repoArg, runId: runIdArg, failedOnly: z.boolean().default(true) },
  option: GITHUB_OPTIONS.actions.id,
  async plan({ api }, a) {
    const r = await getRun(api, a.repo, a.runId);
    if (r.status !== "completed") throw new Error(`Run ${a.runId} is ${String(r.status)}; only finished runs can be re-run.`);
    if (a.failedOnly && r.conclusion === "success") throw new Error(`Run ${a.runId} succeeded; it has no failed jobs (pass failedOnly=false to re-run everything).`);
    return `Re-run ${a.failedOnly ? "the failed jobs of" : "all jobs of"} run ${a.runId} ("${String(r.name)}", ${String(r.conclusion)}) in ${a.repo}.`;
  },
  async run({ api }, a) {
    await api.post(`${repoPath(a.repo)}/actions/runs/${a.runId}/${a.failedOnly ? "rerun-failed-jobs" : "rerun"}`, {});
    return { rerun: true, runId: a.runId, failedOnly: a.failedOnly };
  },
  audit: (a) => ({ target: `${a.repo}:run:${a.runId}`, summary: `re-ran ${a.failedOnly ? "failed jobs" : "all jobs"}` }),
});

export const githubWorkflowStop = writeTool({
  name: "github_workflow_stop",
  title: "Cancel a workflow run",
  description: "Cancel a queued or running GitHub Actions run. It can be re-run afterwards (github_workflow_rerun failedOnly=false).",
  input: { repo: repoArg, runId: runIdArg },
  option: GITHUB_OPTIONS.actions.id,
  async plan({ api }, a) {
    const r = await getRun(api, a.repo, a.runId);
    if (r.status === "completed") throw new Error(`Run ${a.runId} already finished (${String(r.conclusion)}); nothing to cancel.`);
    return `Cancel run ${a.runId} ("${String(r.name)}", ${String(r.status)}) in ${a.repo}.`;
  },
  async run({ api }, a) {
    await api.post(`${repoPath(a.repo)}/actions/runs/${a.runId}/cancel`, {});
    return { cancelled: true, runId: a.runId };
  },
  audit: (a) => ({ target: `${a.repo}:run:${a.runId}`, summary: "cancelled run" }),
});

export const GITHUB_REPO_READ_TOOLS = [githubReleases, githubWorkflows];
export const GITHUB_REPO_WRITE_TOOLS = [githubFilesPut, githubLabelCreate, githubRepoCreate, githubReleaseCreate, githubReleaseUpdate, githubWorkflowStart, githubWorkflowRerun, githubWorkflowStop];
