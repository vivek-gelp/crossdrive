/**
 * Threads' entry for the kit's conformance test. The account holds a stored long-lived token (no refresh token), as a
 * real connect leaves it. Samples use text only; media, quotas and token renewal are covered in threads.test.ts.
 */
import type { ServiceConformance } from "../../testing/conformance";
import { threads } from "../service";
import { fakeThreads, SEEDED_CONTAINER, T_OWN, TH_LONG, TH_NAME, TH_USER } from "./fakeThreads";

export const conformance: ServiceConformance = {
  service: threads,
  fake() {
    process.env.VAULT_THREADS_APP_ID ??= "77fakethreadsapp";
    process.env.VAULT_THREADS_APP_SECRET ??= "fake-threads-app-secret";
    const f = fakeThreads();
    return { fetch: f.fetch, writes: () => f.writes().length, hosts: () => f.hosts };
  },
  form: {},
  account: {
    secrets: { accessToken: TH_LONG },
    config: { userId: TH_USER, username: TH_NAME, reconnectBy: new Date(Date.now() + 40 * 86_400_000).toISOString(), tokenIssuedAt: new Date(Date.now() - 3600_000).toISOString() },
  },
  samples: {
    threads_profile: {},
    threads_posts: { limit: 5 },
    threads_thread: { id: T_OWN },
    threads_publishing_limit: {},
    threads_post_create: { text: "Post text that must not reach the audit log #solar" },
    threads_reply_create: { replyToId: T_OWN, text: "Reply text that must not reach the audit log" },
    threads_post_publish_finish: { containerId: SEEDED_CONTAINER },
  },
};
