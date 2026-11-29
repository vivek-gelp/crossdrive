/**
 * YouTube's entry for the kit's conformance test. The test sets no OAuth client variables, so fake() sets the legacy
 * VAULT_ names the fake expects when they are missing; and it seeds oauth accounts with an empty config, so the tools
 * fall back to the grant's only channel (boundChannel in ../api.ts).
 */
import type { ServiceConformance } from "../../testing/conformance";
import { youtube } from "../service";
import { fakeYoutube, ITEM_2, PLAYLIST, THREAD, THREAD_HELD, VIDEO_PRIVATE, VIDEO_PUBLIC, VIDEO_SCHEDULED, YT_CLIENT, YT_RT } from "./fakeYoutube";

export const conformance: ServiceConformance = {
  service: youtube,
  fake() {
    process.env.VAULT_YOUTUBE_CLIENT_ID ??= YT_CLIENT.id;
    process.env.VAULT_YOUTUBE_CLIENT_SECRET ??= YT_CLIENT.secret;
    const f = fakeYoutube();
    return { fetch: f.fetch, writes: () => f.writes().length, hosts: () => f.hosts };
  },
  form: { refresh_token: YT_RT },
  samples: {
    youtube_channel: {},
    youtube_videos: { limit: 2 },
    youtube_video: { videoId: VIDEO_PUBLIC },
    youtube_comments: { videoId: VIDEO_PUBLIC },
    youtube_playlists: {},
    youtube_playlist_items: { playlistId: PLAYLIST },
    youtube_captions: { videoId: VIDEO_PUBLIC },
    youtube_analytics: { report: "top_videos", startDate: "2026-11-01", endDate: "2026-11-28" },
    youtube_comment_reply: { threadId: THREAD, text: "Reply text that must not reach the audit log" },
    youtube_comment_post: { videoId: VIDEO_PUBLIC, text: "Comment text that must not reach the audit log" },
    youtube_comment_status_set: { commentIds: [THREAD_HELD], status: "published" },
    youtube_video_update: { videoId: VIDEO_PRIVATE, title: "Inverter sizing, explained", description: "Description that must not reach the audit log" },
    youtube_video_privacy_set: { videoId: VIDEO_PRIVATE, privacy: "unlisted" },
    youtube_playlist_create: { title: "Installer interviews" },
    youtube_playlist_item_add: { playlistId: PLAYLIST, videoId: VIDEO_SCHEDULED },
    youtube_playlist_item_move: { itemId: ITEM_2, position: 0 },
  },
};
