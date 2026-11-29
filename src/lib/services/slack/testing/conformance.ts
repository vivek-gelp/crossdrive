/** Slack's entry for the kit's conformance test: a fresh fake, a working connect form and one sample per tool. */
import type { ServiceConformance } from "../../testing/conformance";
import { slack } from "../service";
import { fakeSlack, SLACK_USER_TOKEN } from "./fakeSlack";

export const conformance: ServiceConformance = {
  service: slack,
  fake() {
    const f = fakeSlack();
    return { fetch: f.fetch, writes: () => f.writes().length, hosts: () => f.hosts };
  },
  form: { token: SLACK_USER_TOKEN },
  samples: {
    slack_conversations: {},
    slack_conversation: { channel: "C1" },
    slack_history: { channel: "C1" },
    slack_thread: { channel: "C1", ts: "1730000000.000100" },
    slack_search: { query: "invoice" },
    slack_users: {},
    slack_permalink: { channel: "C1", ts: "1730000000.000100" },
    slack_files: {},
    slack_pins: { channel: "C1" },
    slack_message_post: { channel: "C1", text: "Message text that must not reach the audit log" },
    slack_message_schedule: { channel: "C1", text: "Scheduled text that must not reach the audit log", postAt: new Date(Date.now() + 86_400_000).toISOString() },
    slack_reaction_add: { channel: "C1", ts: "1730000000.000100", name: "white_check_mark" },
  },
};
