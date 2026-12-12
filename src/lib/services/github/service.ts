/**
 * GitHub (BETA): the reference service of the kit. Token auth: a fine-grained personal access token (a classic token
 * works too), checked with GET /user. Only api.github.com is reachable. See docs/services/github.md.
 */
import { defineService } from "../types";
import { API_VERSION, GITHUB_API } from "./api";
import { GITHUB_OPTION_LIST } from "./options";
import { GITHUB_INSIGHT_TOOLS } from "./tools-insights";
import { GITHUB_PULL_TOOLS } from "./tools-pulls";
import { GITHUB_READ_TOOLS } from "./tools-read";
import { GITHUB_REPO_READ_TOOLS, GITHUB_REPO_WRITE_TOOLS } from "./tools-repo";
import { GITHUB_WRITE_TOOLS } from "./tools-write";

export const github = defineService({
  id: "github",
  name: "GitHub",
  category: "Code",
  blurb: "Read repositories, code, issues, pull requests, releases, Actions runs, traffic and stars; open and review issues, branches, commits and pull requests; optionally create repositories, merge, release and run workflows.",
  beta: true,
  auth: {
    kind: "token",
    fields: [
      {
        name: "token",
        label: "Personal access token",
        secret: true,
        placeholder: "github_pat_…",
        pattern: /^(github_pat_[A-Za-z0-9_]{20,255}|gh[pousr]_[A-Za-z0-9]{30,255})$/,
        patternHint: "a fine-grained token starts with github_pat_, a classic one with ghp_.",
        help: "Fine-grained tokens are limited to the repositories you pick; prefer them.",
      },
    ],
    createUrl: "https://github.com/settings/personal-access-tokens/new",
    steps: [
      "Open GitHub, Settings, Developer settings, Personal access tokens, Fine-grained tokens, Generate new token.",
      "Pick the resource owner (you or an organisation), an expiry, and Only select repositories (or All repositories).",
      "Grant the repository permissions below, generate, copy the token and paste it here.",
    ],
    readPermissions: ["Metadata: Read (always on)", "Contents: Read", "Issues: Read", "Pull requests: Read", "Actions: Read (for workflows and runs)", "Commit statuses: Read (for checks)", "Administration: Read (only for github_traffic: views, clones and referrers)"],
    writePermissions: [
      "Contents: Read and write (branches, files, merges, releases)",
      "Issues: Read and write",
      "Pull requests: Read and write",
      "Actions: Read and write (only for the Run GitHub Actions option)",
      "Workflows: Read and write (only to commit files under .github/workflows)",
      "Administration: Read and write, with All repositories access (only for the Create repositories option)",
    ],
    headers: (c) => ({ Authorization: `Bearer ${c.secrets.token ?? ""}` }),
  },
  apiBase: GITHUB_API,
  apiHosts: ["api.github.com"],
  defaultHeaders: { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": API_VERSION },
  async verify(api) {
    const res = await api.raw("GET", "/user");
    const me = (await res.json()) as { login?: string; name?: string | null };
    if (!me.login) throw new Error("GitHub returned no login for this token");
    const scopes = (res.headers.get("x-oauth-scopes") ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    return { identity: me.login, ...(me.name ? { detail: me.name } : {}), scopes: scopes.length ? scopes : ["fine-grained"] };
  },
  levels: {
    read: "Reads repositories, code, issues, pull requests, Actions runs, traffic and stars.",
    write:
      "Also opens and edits issues and pull requests, comments, reviews, requests reviewers, creates labels and branches, and commits files to branches other than the default one. Creating repositories, merging, default-branch commits, releases and Actions runs need the extra abilities below. Never deletes or force-pushes.",
  },
  options: GITHUB_OPTION_LIST,
  instructions:
    "Address repositories as owner/name. github_repos lists them; github_file returns a file's sha, which github_file_put needs to update it (github_files_put commits several files at once). Changes normally go on a new branch (github_branch_create, then github_file_put or github_files_put) and reach the default branch through a pull request (github_pull_create, draft by default); github_pull_review and github_review_request handle reviews. github_repo_create makes a new repository (private, with a README commit, by default). Creating repositories, merging (github_pull_merge, with the head sha from github_pull), committing to the default branch, releases and Actions runs each need an option the owner turns on per label; without it, a person merges on GitHub.",
  docs: "services/github.md",
  tools: [...GITHUB_READ_TOOLS, ...GITHUB_INSIGHT_TOOLS, ...GITHUB_REPO_READ_TOOLS, ...GITHUB_WRITE_TOOLS, ...GITHUB_PULL_TOOLS, ...GITHUB_REPO_WRITE_TOOLS],
});
