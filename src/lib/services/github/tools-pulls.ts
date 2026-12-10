/**
 * Pull request write tools beyond opening one: edit, review, request reviewers and (with the "merge" option) merge.
 * Nothing here deletes a branch, even after a merge; GitHub's own "delete branch" setting is the owner's choice.
 */
import { z } from "zod";
import type { ServiceApi } from "../http";
import { requireOption } from "../options";
import { writeTool } from "../types";
import { branchArg, branchSha, getRepo, numberArg, pathArg, repoArg, repoPath } from "./api";
import { GITHUB_OPTIONS } from "./options";

type Obj = Record<string, unknown>;

const shaArg = z.string().regex(/^[0-9a-f]{40}$/, "a full 40-character commit sha");
const login = z.string().min(1).max(39);

async function getPull(api: ServiceApi, repo: string, n: number): Promise<Obj> {
  return api.get<Obj>(`${repoPath(repo)}/pulls/${n}`);
}

const headSha = (p: Obj) => String((p.head as Obj | undefined)?.sha ?? "");
const ref = (x: unknown) => String((x as Obj | undefined)?.ref ?? "");
const author = (p: Obj) => String((p.user as Obj | undefined)?.login ?? "");

export const githubPullUpdate = writeTool({
  name: "github_pull_update",
  title: "Update a pull request",
  description:
    "Change a pull request's title, body or base branch, or close / reopen it (state). Closing is reversible and never deletes the branch. A merged pull request cannot be changed.",
  input: {
    repo: repoArg,
    number: numberArg,
    title: z.string().min(1).max(256).optional(),
    body: z.string().max(65_000).optional().describe("Replaces the whole description"),
    base: branchArg.optional().describe("New base branch"),
    state: z.enum(["open", "closed"]).optional(),
  },
  destructive: true,
  idempotent: true,
  async plan({ api }, a) {
    const changes = (["title", "body", "base", "state"] as const).filter((k) => a[k] !== undefined);
    if (!changes.length) throw new Error("Nothing to change: give title, body, base or state.");
    const p = await getPull(api, a.repo, a.number);
    if (p.merged === true || p.merged_at) throw new Error(`${a.repo}#${a.number} is already merged; it cannot be changed.`);
    if (a.base && !(await branchSha(api, a.repo, a.base))) throw new Error(`Base branch ${a.base} does not exist in ${a.repo}.`);
    if (a.base && a.base === ref(p.head)) throw new Error("The new base is the pull request's own head branch.");
    const parts = changes.map((k) => (k === "state" ? `state ${String(p.state)} -> ${a.state}` : k === "base" ? `base ${ref(p.base)} -> ${a.base}` : k));
    return `Update pull request ${a.repo}#${a.number} ("${String(p.title)}"): ${parts.join(", ")}.`;
  },
  async run({ api }, a) {
    const p = await api.patch<Obj>(`${repoPath(a.repo)}/pulls/${a.number}`, { title: a.title, body: a.body, base: a.base, state: a.state });
    return { number: p.number, state: p.state, base: ref(p.base), url: p.html_url };
  },
  audit: (a, r) => ({ target: `${a.repo}#${a.number}`, summary: `updated pull request ${["title", "body", "base", "state"].filter((k) => (a as Obj)[k] !== undefined).join(", ")} (now ${String(r.state)})` }),
});

const reviewComment = z.object({
  path: pathArg,
  line: z.number().int().min(1).describe("Line in the file of the pull request's diff"),
  side: z.enum(["LEFT", "RIGHT"]).default("RIGHT").describe("RIGHT: the new version; LEFT: the old one"),
  body: z.string().min(1).max(65_000),
});

export const githubPullReview = writeTool({
  name: "github_pull_review",
  title: "Review a pull request",
  description:
    'Submit a review on an open pull request: event COMMENT or REQUEST_CHANGES (with a body), optionally with line comments; APPROVE needs the "Merge and approve pull requests" option. Pins the review to the head commit (sha, from github_pull) so it cannot land on code the client has not seen.',
  input: {
    repo: repoArg,
    number: numberArg,
    event: z.enum(["COMMENT", "REQUEST_CHANGES", "APPROVE"]),
    body: z.string().max(65_000).optional(),
    sha: shaArg.describe("The pull request's head commit sha, as github_pull returned it"),
    comments: z.array(reviewComment).max(50).optional().describe("Line comments on the diff"),
  },
  async plan(ctx, a) {
    if (a.event === "APPROVE") requireOption(ctx, GITHUB_OPTIONS.merge.id, GITHUB_OPTIONS.merge.title, "Approving a pull request (event APPROVE)");
    if (a.event !== "APPROVE" && !a.body?.trim() && !a.comments?.length) throw new Error(`A ${a.event} review needs a body or line comments.`);
    const p = await getPull(ctx.api, a.repo, a.number);
    if (p.state !== "open") throw new Error(`${a.repo}#${a.number} is ${String(p.state)}; only open pull requests can be reviewed.`);
    if (headSha(p) !== a.sha) throw new Error(`${a.repo}#${a.number} has new commits (head ${headSha(p).slice(0, 7)}, given ${a.sha.slice(0, 7)}); read it again with github_pull first.`);
    if (a.event !== "COMMENT" && ctx.identity && author(p).toLowerCase() === ctx.identity.toLowerCase()) {
      throw new Error(`GitHub does not let ${ctx.identity} approve or request changes on their own pull request; use event COMMENT.`);
    }
    const n = a.comments?.length ?? 0;
    return `Submit a ${a.event} review on ${a.repo}#${a.number} ("${String(p.title)}") at ${a.sha.slice(0, 7)}${n ? ` with ${n} line comment${n === 1 ? "" : "s"}` : ""}.`;
  },
  async run({ api }, a) {
    const r = await api.post<Obj>(`${repoPath(a.repo)}/pulls/${a.number}/reviews`, {
      event: a.event,
      commit_id: a.sha,
      ...(a.body ? { body: a.body } : {}),
      ...(a.comments?.length ? { comments: a.comments.map((c) => ({ path: c.path, line: c.line, side: c.side, body: c.body })) } : {}),
    });
    return { id: r.id, state: r.state, url: r.html_url };
  },
  audit: (a, r) => ({ target: `${a.repo}#${a.number}`, summary: `review ${a.event} at ${a.sha.slice(0, 7)} (review ${String(r.id)})${a.comments?.length ? `, ${a.comments.length} line comments` : ""}` }),
});

export const githubReviewRequest = writeTool({
  name: "github_review_request",
  title: "Request reviewers",
  description: "Ask people (logins) or teams (slugs, organisation repositories) to review an open pull request. Adds to the reviewers already requested.",
  input: {
    repo: repoArg,
    number: numberArg,
    reviewers: z.array(login).max(15).optional(),
    teamReviewers: z.array(z.string().min(1).max(100)).max(15).optional(),
  },
  async plan({ api }, a) {
    const who = [...(a.reviewers ?? []), ...(a.teamReviewers ?? []).map((t) => `team ${t}`)];
    if (!who.length) throw new Error("Give reviewers or teamReviewers.");
    const p = await getPull(api, a.repo, a.number);
    if (p.state !== "open") throw new Error(`${a.repo}#${a.number} is ${String(p.state)}; reviewers can be requested on open pull requests only.`);
    if (a.reviewers?.some((r) => r.toLowerCase() === author(p).toLowerCase())) throw new Error(`${author(p)} opened ${a.repo}#${a.number} and cannot review it.`);
    return `Request reviews on ${a.repo}#${a.number} ("${String(p.title)}") from ${who.join(", ")}.`;
  },
  async run({ api }, a) {
    const p = await api.post<Obj>(`${repoPath(a.repo)}/pulls/${a.number}/requested_reviewers`, { reviewers: a.reviewers ?? [], team_reviewers: a.teamReviewers ?? [] });
    const users = Array.isArray(p.requested_reviewers) ? p.requested_reviewers.map((u) => (u as Obj).login) : [];
    const teams = Array.isArray(p.requested_teams) ? p.requested_teams.map((t) => (t as Obj).slug) : [];
    return { number: p.number, requestedReviewers: users, requestedTeams: teams, url: p.html_url };
  },
  audit: (a) => ({ target: `${a.repo}#${a.number}`, summary: `requested reviews from ${[...(a.reviewers ?? []), ...(a.teamReviewers ?? []).map((t) => `team ${t}`)].join(", ")}` }),
});

const MERGE_SETTING = { merge: "allow_merge_commit", squash: "allow_squash_merge", rebase: "allow_rebase_merge" } as const;

export const githubPullMerge = writeTool({
  name: "github_pull_merge",
  title: "Merge a pull request",
  description:
    "Merge an open, non-draft pull request into its base by merge commit, squash or rebase. Pass the head commit sha from github_pull: GitHub refuses the merge if new commits arrived since. " +
    "Required reviews, checks and branch protection on GitHub still apply. Never deletes the branch.",
  input: {
    repo: repoArg,
    number: numberArg,
    sha: shaArg.describe("The pull request's head commit sha, as github_pull returned it"),
    method: z.enum(["merge", "squash", "rebase"]).default("merge"),
    commitTitle: z.string().min(1).max(256).optional().describe("Merge or squash commit title (default: GitHub's)"),
    commitMessage: z.string().max(65_000).optional().describe("Merge or squash commit message"),
  },
  option: GITHUB_OPTIONS.merge.id,
  destructive: true,
  async plan({ api }, a) {
    const [p, r] = await Promise.all([getPull(api, a.repo, a.number), getRepo(api, a.repo)]);
    if (p.merged === true || p.merged_at) throw new Error(`${a.repo}#${a.number} is already merged.`);
    if (p.state !== "open") throw new Error(`${a.repo}#${a.number} is closed; reopen it first (github_pull_update state=open).`);
    if (p.draft === true) throw new Error(`${a.repo}#${a.number} is a draft; mark it ready for review on GitHub first.`);
    if (headSha(p) !== a.sha) throw new Error(`${a.repo}#${a.number} has new commits (head ${headSha(p).slice(0, 7)}, given ${a.sha.slice(0, 7)}); read it again with github_pull first.`);
    if (p.mergeable === false) throw new Error(`${a.repo}#${a.number} has conflicts with ${ref(p.base)}; resolve them first.`);
    if (r[MERGE_SETTING[a.method]] === false) throw new Error(`${a.repo} does not allow ${a.method} merges; pick another method.`);
    if (r.archived) throw new Error(`${a.repo} is archived (read only).`);
    return {
      summary: `Merge pull request ${a.repo}#${a.number} ("${String(p.title)}") by ${a.method}: ${ref(p.head)} -> ${ref(p.base)} at ${a.sha.slice(0, 7)}.`,
      details: { base: ref(p.base), head: ref(p.head), mergeableState: p.mergeable_state ?? null },
    };
  },
  async run({ api }, a) {
    const r = await api.put<{ merged?: boolean; sha?: string; message?: string }>(`${repoPath(a.repo)}/pulls/${a.number}/merge`, {
      sha: a.sha,
      merge_method: a.method,
      ...(a.commitTitle ? { commit_title: a.commitTitle } : {}),
      ...(a.commitMessage ? { commit_message: a.commitMessage } : {}),
    });
    if (r.merged !== true) throw new Error(`GitHub did not merge ${a.repo}#${a.number}: ${r.message ?? "no reason given"}`);
    return { merged: true, sha: r.sha, method: a.method };
  },
  audit: (a, r) => ({ target: `${a.repo}#${a.number}`, summary: `merged by ${a.method} at ${a.sha.slice(0, 7)}, commit ${String(r.sha ?? "").slice(0, 7)}` }),
});

export const GITHUB_PULL_TOOLS = [githubPullUpdate, githubPullReview, githubReviewRequest, githubPullMerge];
