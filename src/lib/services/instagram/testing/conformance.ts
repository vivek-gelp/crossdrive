/** Instagram's entry for the kit's conformance test: a fresh fake, a working connect form and one sample per tool. */
import type { ServiceConformance } from "../../testing/conformance";
import { instagram } from "../service";
import { COMMENT, fakeInstagram, IG_ID, IG_TOKEN, MEDIA, READY_CONTAINER } from "./fakeInstagram";

export const conformance: ServiceConformance = {
  service: instagram,
  fake() {
    const f = fakeInstagram();
    return { fetch: f.fetch, writes: () => f.writes().length, hosts: () => f.hosts };
  },
  form: { token: IG_TOKEN, igUserId: IG_ID },
  samples: {
    instagram_account: {},
    instagram_media_list: {},
    instagram_media: { mediaId: MEDIA },
    instagram_comments: { mediaId: MEDIA },
    instagram_account_insights: { since: "2026-11-01", until: "2026-11-20" },
    instagram_media_insights: { mediaId: MEDIA },
    instagram_stories: {},
    instagram_tags: {},
    instagram_photo_publish: { imageUrl: "https://images.example.com/winter-menu.jpg", caption: "Caption that must not reach the audit log" },
    instagram_carousel_publish: { items: [{ type: "image", url: "https://images.example.com/a.jpg" }, { type: "video", url: "https://videos.example.com/b.mp4" }], caption: "Carousel caption kept out of the audit" },
    instagram_reel_publish: { videoUrl: "https://videos.example.com/reel.mp4", caption: "Reel caption kept out of the audit" },
    instagram_media_publish_finish: { containerId: READY_CONTAINER },
    instagram_comment_reply: { commentId: COMMENT, message: "Reply text that must not reach the audit log" },
    instagram_comment_hide: { commentId: COMMENT },
  },
};
