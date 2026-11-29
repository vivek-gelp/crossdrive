/** Notion's entry for the kit's conformance test: a fresh fake, a working connect form and one sample per tool. */
import type { ServiceConformance } from "../../testing/conformance";
import { notion } from "../service";
import { fakeNotion, ID, NOTION_TOKEN } from "./fakeNotion";

export const conformance: ServiceConformance = {
  service: notion,
  fake() {
    const f = fakeNotion();
    return { fetch: f.fetch, writes: () => f.writes().length, hosts: () => f.hosts };
  },
  form: { token: NOTION_TOKEN },
  samples: {
    notion_search: { query: "team" },
    notion_page: { page: ID.row1 },
    notion_page_content: { page: ID.home },
    notion_database: { database: ID.db },
    notion_query: { database: ID.ds, where: { Status: "In progress" } },
    notion_comments: { page: ID.home },
    notion_users: {},
    notion_page_create: { database: ID.db, title: "New task", properties: { Status: "Not started", Done: false }, content: "Body text that must not reach the audit log" },
    notion_blocks_append: { page: ID.home, content: "Appended text that must not reach the audit log" },
    notion_page_update: { page: ID.row1, properties: { Status: "Done", Estimate: 5 } },
    notion_comment: { page: ID.home, text: "Comment text that must not reach the audit log" },
    notion_page_trash: { page: ID.notes },
    notion_page_restore: { page: ID.trashed },
  },
};
