/** Postiz's entry for the kit's conformance test: a fresh fake, a working connect form and one sample per tool. */
import type { ServiceConformance } from "../../testing/conformance";
import { postiz } from "../service";
import { CH_BSKY, CH_LI, CH_X, fakePostiz, POSTIZ_ADDRESS, POSTIZ_KEY } from "./fakePostiz";

const inDays = (d: number) => new Date(Date.now() + d * 86_400_000).toISOString();

export const conformance: ServiceConformance = {
  service: postiz,
  fake() {
    const f = fakePostiz();
    return { fetch: f.fetch, writes: () => f.writes().length, hosts: () => f.hosts };
  },
  form: { address: POSTIZ_ADDRESS, apiKey: POSTIZ_KEY },
  samples: {
    postiz_channels: {},
    postiz_customers: {},
    postiz_posts: {},
    postiz_post: { postId: "p-pub" },
    postiz_channel_rules: { channel: CH_X },
    postiz_next_slot: { channel: CH_LI },
    postiz_media: {},
    postiz_channel_analytics: { channel: CH_LI },
    postiz_post_analytics: { postId: "p-pub" },
    postiz_post_schedule: {
      posts: [
        { channel: CH_LI, text: "Post text that must not reach the audit log" },
        { channel: CH_X, text: "Short text that must not reach the audit log", settings: { who_can_reply_post: "everyone" } },
      ],
      when: inDays(2),
      mediaIds: ["m-ready"],
    },
    postiz_post_draft: { posts: [{ channel: CH_BSKY, text: "Draft text that must not reach the audit log" }], when: inDays(4) },
    postiz_post_reschedule: { postId: "p-draft" },
    postiz_post_unschedule: { postId: "p-queued" },
    postiz_media_import: { url: "https://images.example.com/launch.jpg" },
  },
};
