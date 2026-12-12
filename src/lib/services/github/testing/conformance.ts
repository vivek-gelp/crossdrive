/** GitHub's entry for the kit's conformance test: a fresh fake, a working connect form and one sample per tool. */
import type { ServiceConformance } from "../../testing/conformance";
import { github } from "../service";
import { DOCS_HEAD, fakeGithub, GH_TOKEN } from "./fakeGithub";
import { withInsights } from "./fakeGithubInsights";

export const conformance: ServiceConformance = {
  service: github,
  fake() {
    const f = fakeGithub();
    return { fetch: withInsights(f.fetch).fetch, writes: () => f.writes().length, hosts: () => f.hosts };
  },
  form: { token: GH_TOKEN },
  samples: {
    github_repos: {},
    github_repo: { repo: "octo/site" },
    github_tree: { repo: "octo/site" },
    github_file: { repo: "octo/site", path: "README.md" },
    github_search: { kind: "issues", query: "repo:octo/site broken" },
    github_issues: { repo: "octo/site" },
    github_issue: { repo: "octo/site", number: 1 },
    github_pulls: { repo: "octo/site" },
    github_pull: { repo: "octo/site", number: 2 },
    github_commits: { repo: "octo/site" },
    github_workflow_runs: { repo: "octo/site" },
    github_traffic: { repo: "octo/site" },
    github_stargazers: { repo: "octo/site" },
    github_issue_create: { repo: "octo/site", title: "New issue", body: "Body text that must not reach the audit log" },
    github_issue_update: { repo: "octo/site", number: 1, state: "closed", stateReason: "completed" },
    github_comment: { repo: "octo/site", number: 1, body: "Comment text that must not reach the audit log" },
    github_branch_create: { repo: "octo/site", branch: "feature-x" },
    github_file_put: { repo: "octo/site", branch: "docs", path: "notes/new.md", content: "File content that must not reach the audit log", message: "Add notes" },
    github_pull_create: { repo: "octo/site", head: "docs", title: "Docs" },
    github_releases: { repo: "octo/site" },
    github_workflows: { repo: "octo/site" },
    github_pull_update: { repo: "octo/site", number: 2, title: "Docs update (v2)" },
    github_pull_review: { repo: "octo/site", number: 2, event: "COMMENT", sha: DOCS_HEAD, body: "Review text that must not reach the audit log" },
    github_review_request: { repo: "octo/site", number: 2, reviewers: ["alice"] },
    github_pull_merge: { repo: "octo/site", number: 2, sha: DOCS_HEAD, method: "squash" },
    github_files_put: { repo: "octo/site", branch: "docs", message: "Add two notes", files: [{ path: "notes/a.md", content: "File content A that must not reach the audit log" }, { path: "README.md", content: "# Site\nNew readme\n" }] },
    github_label_create: { repo: "octo/site", name: "needs-review", color: "fbca04" },
    github_release_create: { repo: "octo/site", tag: "v1.1.0", name: "1.1", body: "Release notes that must not reach the audit log" },
    github_release_update: { repo: "octo/site", releaseId: 501, name: "1.0 (final)" },
    github_workflow_start: { repo: "octo/site", workflow: "deploy.yml", ref: "main", inputs: { environment: "staging" } },
    github_workflow_rerun: { repo: "octo/site", runId: 10 },
    github_workflow_stop: { repo: "octo/site", runId: 11 },
    github_repo_create: { name: "new-site", description: "Description text for the new repository" },
  },
};
