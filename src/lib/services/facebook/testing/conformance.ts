/** Facebook Pages' entry for the kit's conformance test: a fresh fake, a working connect form and one sample per tool. */
import type { ServiceConformance } from "../../testing/conformance";
import { facebook } from "../service";
import { COMMENT, COMMENT2, fakeFacebook, PAGE, POST, SCHEDULED, SU_TOKEN } from "./fakeFacebook";

const inDays = (d: number) => new Date(Date.now() + d * 86400_000).toISOString();

export const conformance: ServiceConformance = {
  service: facebook,
  fake() {
    const f = fakeFacebook();
    return { fetch: f.fetch, writes: () => f.writes().length, hosts: () => f.hosts };
  },
  form: { token: SU_TOKEN, pageId: PAGE },
  samples: {
    facebook_page: {},
    facebook_posts: {},
    facebook_scheduled_posts: {},
    facebook_post: { postId: POST },
    facebook_comments: { postId: POST },
    facebook_page_insights: { since: "2026-11-01", until: "2026-11-20" },
    facebook_post_insights: { postId: POST },
    facebook_post_create: { message: "Post text that must not reach the audit log", schedule: inDays(3) },
    facebook_post_update: { postId: SCHEDULED, message: "Changed text that must not reach the audit log" },
    facebook_comment_reply: { postId: POST, commentId: COMMENT, message: "Reply text that must not reach the audit log" },
    facebook_comment_hide: { postId: POST, commentId: COMMENT2 },
    facebook_comment_like: { postId: POST, commentId: COMMENT },
  },
};
