/** Jira & Confluence's entry for the kit's conformance test: a fresh fake, a working connect form and one sample per tool. */
import type { ServiceConformance } from "../../testing/conformance";
import { atlassian } from "../service";
import { ATL_EMAIL, ATL_SITE, ATL_TOKEN, fakeAtlassian } from "./fakeAtlassian";

export const conformance: ServiceConformance = {
  service: atlassian,
  fake() {
    const f = fakeAtlassian();
    return { fetch: f.fetch, writes: () => f.writes().length, hosts: () => f.hosts };
  },
  form: { site: `https://${ATL_SITE}/jira/your-work`, email: ATL_EMAIL, token: ATL_TOKEN },
  samples: {
    atlassian_jira_projects: {},
    atlassian_jira_search: { jql: "project = ABC ORDER BY updated DESC" },
    atlassian_jira_issue: { key: "ABC-1" },
    atlassian_jira_users: { query: "alice" },
    atlassian_confluence_spaces: {},
    atlassian_confluence_search: { cql: 'type = page AND text ~ "restart"' },
    atlassian_confluence_page: { pageId: "1001" },
    atlassian_confluence_children: { pageId: "1000" },
    atlassian_confluence_comments: { pageId: "1001" },
    atlassian_jira_issue_create: { project: "ABC", type: "Task", summary: "New task", description: "Description text that must not reach the audit log" },
    atlassian_jira_issue_update: { key: "ABC-1", description: "New description that must not reach the audit log", addLabels: ["triage"] },
    atlassian_jira_comment: { key: "ABC-1", body: "Comment text that must not reach the audit log" },
    atlassian_jira_transition: { key: "ABC-1", transition: "Start progress" },
    atlassian_confluence_page_create: { space: "ENG", parentId: "1000", title: "New page", body: "Page body that must not reach the audit log" },
    atlassian_confluence_page_update: { pageId: "1001", version: 3, body: "Updated body that must not reach the audit log" },
    atlassian_confluence_comment: { pageId: "1001", body: "Comment text that must not reach the audit log" },
  },
};
