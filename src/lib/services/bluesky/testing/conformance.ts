/** Bluesky's entry for the kit's conformance test. Samples use text only; Drive images are covered in bluesky.test.ts. */
import type { ServiceConformance } from "../../testing/conformance";
import { bluesky } from "../service";
import { BS_HANDLE, BS_PASSWORD, fakeBluesky, OTHER_HANDLE, POST_LIKED, POST_OTHER, POST_OWN } from "./fakeBluesky";

export const conformance: ServiceConformance = {
  service: bluesky,
  fake() {
    const f = fakeBluesky();
    return { fetch: f.fetch, writes: () => f.writes().length, hosts: () => f.hosts };
  },
  form: { identifier: BS_HANDLE, appPassword: BS_PASSWORD },
  samples: {
    bluesky_profile: {},
    bluesky_posts: { limit: 5 },
    bluesky_thread: { post: POST_OWN },
    bluesky_notifications: {},
    bluesky_search: { query: "plant" },
    bluesky_post_create: { text: `Post text that must not reach the audit log @${OTHER_HANDLE} #solar https://acme.example.com/a` },
    bluesky_post_thread: { posts: [{ text: "Thread one that must not reach the audit log" }, { text: "Thread two that must not reach the audit log" }] },
    bluesky_like: { post: POST_OTHER },
    bluesky_repost: { post: POST_LIKED },
  },
};
