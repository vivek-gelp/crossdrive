/** Mastodon's entry for the kit's conformance test. Samples use text only; Drive images are covered in mastodon.test.ts. */
import type { ServiceConformance } from "../../testing/conformance";
import { mastodon } from "../service";
import { fakeMastodon, MA_HOST, MA_TOKEN, S_FAV, S_OTHER, S_OWN } from "./fakeMastodon";

export const conformance: ServiceConformance = {
  service: mastodon,
  fake() {
    const f = fakeMastodon();
    return { fetch: f.fetch, writes: () => f.writes().length, hosts: () => f.hosts };
  },
  form: { instance: MA_HOST, token: MA_TOKEN },
  samples: {
    mastodon_account: {},
    mastodon_instance: {},
    mastodon_statuses: { limit: 5 },
    mastodon_status: { id: S_OWN },
    mastodon_notifications: {},
    mastodon_home: {},
    mastodon_status_create: { status: "Status text that must not reach the audit log" },
    mastodon_status_edit: { id: S_OWN, status: "Edited text that must not reach the audit log" },
    mastodon_favourite: { id: S_OTHER },
    mastodon_boost: { id: S_FAV },
  },
};
