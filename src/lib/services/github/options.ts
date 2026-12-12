/**
 * The GitHub service's per-label options (ServiceDef.options): capabilities beyond the level that the owner turns on
 * for one label on /connect. Off by default. The level still applies (read only refuses them; "Ask me first" queues
 * them), and so do the token's own permissions and the repository's branch protection rules on GitHub.
 */
import type { ServiceOption } from "../types";

export const GITHUB_OPTIONS = {
  defaultBranch: {
    id: "default-branch",
    title: "Commit to the default branch",
    description:
      "github_file_put and github_files_put may commit straight to a repository's default branch (main) instead of only to other branches. Branch protection rules on GitHub still apply.",
    permissions: ["Contents: Read and write"],
  },
  merge: {
    id: "merge",
    title: "Merge and approve pull requests",
    description:
      "github_pull_merge merges an open, non-draft pull request (merge, squash or rebase) at the head commit the AI client last read; github_pull_review may approve. Required reviews and checks on GitHub still apply.",
    permissions: ["Contents: Read and write", "Pull requests: Read and write"],
  },
  releases: {
    id: "releases",
    title: "Releases and tags",
    description: "github_release_create creates a release and its tag (a draft by default); github_release_update edits a release or publishes a draft. Tags are never moved or removed.",
    permissions: ["Contents: Read and write"],
  },
  actions: {
    id: "actions",
    title: "Run GitHub Actions",
    description: "github_workflow_start starts a workflow that has a workflow_dispatch trigger; github_workflow_rerun and github_workflow_stop re-run or cancel a run. Workflows can deploy or spend Actions minutes.",
    permissions: ["Actions: Read and write"],
  },
  createRepos: {
    id: "create-repos",
    title: "Create repositories",
    description:
      "github_repo_create creates a new repository for the token's user or an organisation (private and with a first commit by default). An existing repository is never replaced, changed or removed.",
    permissions: ["Administration: Read and write (with All repositories access)"],
  },
} as const satisfies Record<string, ServiceOption>;

export const GITHUB_OPTION_LIST: ServiceOption[] = Object.values(GITHUB_OPTIONS).map((o) => ({ ...o, permissions: [...o.permissions] }));
