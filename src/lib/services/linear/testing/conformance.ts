/** Linear's entry for the kit's conformance test: a fresh fake, a working connect form and one sample per tool. */
import type { ServiceConformance } from "../../testing/conformance";
import { linear } from "../service";
import { fakeLinear, LINEAR_KEY } from "./fakeLinear";

export const conformance: ServiceConformance = {
  service: linear,
  fake() {
    const f = fakeLinear();
    return { fetch: f.fetch, writes: () => f.writes().length, hosts: () => f.hosts };
  },
  form: { apiKey: LINEAR_KEY },
  samples: {
    linear_teams: {},
    linear_projects: { team: "ENG" },
    linear_project: { project: "Website relaunch" },
    linear_cycles: { team: "ENG" },
    linear_issues: { team: "ENG", assignee: "me", stateType: ["started"] },
    linear_issue: { issue: "ENG-1" },
    linear_my_issues: {},
    linear_users: {},
    linear_initiatives: {},
    linear_issue_create: {
      team: "ENG",
      title: "Crash on save",
      description: "Description text that must not reach the audit log",
      assignee: "bob@example.com",
      priority: "high",
      labels: ["Bug", "Customer"],
      project: "Website relaunch",
      cycle: "current",
      parent: "ENG-1",
      state: "Todo",
      dueDate: "2026-12-15",
    },
    linear_issue_update: { issue: "ENG-2", state: "In Progress", assignee: "me", addLabels: ["Feature"], description: "New description text that must not reach the audit log" },
    linear_comment: { issue: "ENG-1", body: "Comment text that must not reach the audit log" },
    linear_project_update_create: { project: "Website relaunch", body: "Project update body that must not reach the audit log", health: "at_risk" },
  },
};
