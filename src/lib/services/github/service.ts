/**
 * GitHub (BETA): the reference service of the kit. Token auth: a fine-grained personal access token (a classic token
 * works too), checked with GET /user. Only api.github.com is reachable. See docs/services/github.md.
 */
import { defineService } from "../types";
import { API_VERSION, GITHUB_API } from "./api";
import { GITHUB_READ_TOOLS } from "./tools-read";
import { GITHUB_WRITE_TOOLS } from "./tools-write";

export const github = defineService({
  id: "github",
  name: "GitHub",
  category: "Code",
  blurb: "Read repositories, code, issues, pull requests and Actions runs; draft issues, comments, branches and pull requests.",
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
    readPermissions: ["Metadata: Read (always on)", "Contents: Read", "Issues: Read", "Pull requests: Read", "Actions: Read (for workflow runs)", "Commit statuses: Read (for checks)"],
    writePermissions: ["Contents: Read and write (branches and files)", "Issues: Read and write", "Pull requests: Read and write"],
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
    read: "Reads repositories, code, issues, pull requests and Actions runs.",
    write: "Also opens and edits issues, comments, creates branches, commits files to non-default branches and opens draft pull requests. Never merges, deletes or force-pushes.",
  },
  instructions:
    "Address repositories as owner/name. github_repos lists them; github_file returns a file's sha, which github_file_put needs to update it. Changes go on a new branch (github_branch_create, github_file_put) and reach the default branch only through a pull request (github_pull_create, draft by default) that a person merges.",
  docs: "services/github.md",
  tools: [...GITHUB_READ_TOOLS, ...GITHUB_WRITE_TOOLS],
});
