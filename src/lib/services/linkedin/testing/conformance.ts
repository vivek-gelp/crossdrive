/**
 * LinkedIn's entry for the kit's conformance test. The test seeds oauth accounts with an empty config, so the tools
 * fall back to the grant's only administered page (boundAuthor in ../api.ts). Samples use text only; Drive media
 * are covered in linkedin.test.ts.
 */
import type { ServiceConformance } from "../../testing/conformance";
import { linkedin } from "../service";
import { fakeLinkedin, LI_CLIENT, LI_RT, POST_OTHER, POST_OWN } from "./fakeLinkedin";

export const conformance: ServiceConformance = {
  service: linkedin,
  fake() {
    process.env.VAULT_LINKEDIN_CLIENT_ID ??= LI_CLIENT.id;
    process.env.VAULT_LINKEDIN_CLIENT_SECRET ??= LI_CLIENT.secret;
    const f = fakeLinkedin();
    return { fetch: f.fetch, writes: () => f.writes().length, hosts: () => f.hosts };
  },
  form: { refresh_token: LI_RT },
  samples: {
    linkedin_author: {},
    linkedin_pages: {},
    linkedin_posts: { limit: 5 },
    linkedin_post: { postUrn: POST_OWN },
    linkedin_post_social: { postUrn: POST_OWN },
    linkedin_page_stats: { from: "2026-11-01", to: "2026-11-08" },
    linkedin_post_create: { text: "Post text that must not reach the audit log #solar" },
    linkedin_post_update: { postUrn: POST_OWN, text: "Updated text that must not reach the audit log" },
    linkedin_reshare: { postUrn: POST_OTHER, text: "Reshare text that must not reach the audit log" },
  },
};
