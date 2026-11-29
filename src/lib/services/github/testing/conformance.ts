/** GitHub's entry for the kit's conformance test: a fresh fake, a working connect form and one sample per tool. */
import type { ServiceConformance } from "../../testing/conformance";
import { github } from "../service";
import { fakeGithub, GH_TOKEN } from "./fakeGithub";

export const conformance: ServiceConformance = {
  service: github,
  fake() {
    const f = fakeGithub();
    return { fetch: f.fetch, writes: () => f.writes().length, hosts: () => f.hosts };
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
    github_issue_create: { repo: "octo/site", title: "New issue", body: "Body text that must not reach the audit log" },
    github_issue_update: { repo: "octo/site", number: 1, state: "closed", stateReason: "completed" },
    github_comment: { repo: "octo/site", number: 1, body: "Comment text that must not reach the audit log" },
    github_branch_create: { repo: "octo/site", branch: "feature-x" },
    github_file_put: { repo: "octo/site", branch: "docs", path: "notes/new.md", content: "File content that must not reach the audit log", message: "Add notes" },
    github_pull_create: { repo: "octo/site", head: "docs", title: "Docs" },
  },
};
