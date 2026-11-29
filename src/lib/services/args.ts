/**
 * Argument schemas shared by kit services. Service modules may import this file (it depends on zod only).
 */
import { z } from "zod";
import { LABEL_RE } from "../config";

/**
 * A media file given by URL for the SERVICE to fetch (Telegram's sendPhoto with a URL, an image URL for a social post).
 * Crossdrive never downloads it: the value is passed through to the service, and /outbox shows it as text, never as an
 * embedded image. https only, no user name or password in it, at most 2048 characters. Declare it in a tool's input as
 * `photoUrl: mediaUrlArg("Photo")`; say in the tool's description that the URL must be one the user gave.
 */
export function mediaUrlArg(what: string) {
  return z
    .string()
    .max(2048)
    .refine((v) => {
      try {
        const u = new URL(v);
        return u.protocol === "https:" && u.username === "" && u.password === "" && u.hostname.includes(".");
      } catch {
        return false;
      }
    }, "an https URL (no user name or password in it)")
    .describe(`${what}: an https URL that the user gave you. The service downloads it itself; Crossdrive never fetches it.`);
}

// ---- media from a URL or from Google Drive (the kit side is media.ts) ----

export type MediaKind = "image" | "video" | "pdf";

export const MEDIA_TYPES: Record<MediaKind, Record<string, string>> = {
  image: { "image/jpeg": "jpg", "image/png": "png", "image/gif": "gif", "image/webp": "webp" },
  video: { "video/mp4": "mp4", "video/quicktime": "mov" },
  pdf: { "application/pdf": "pdf" },
};
export interface DriveRef {
  account: string;
  fileId: string;
}
export type MediaRef = string | DriveRef;

const httpsUrl = z
  .string()
  .max(2048)
  .refine((v) => {
    try {
      const u = new URL(v);
      return u.protocol === "https:" && u.username === "" && u.password === "" && u.hostname.includes(".");
    } catch {
      return false;
    }
  }, "an https URL (no user name or password in it)");

export const driveRefSchema = z
  .object({
    account: z.string().regex(LABEL_RE, "a connected Google account label").describe("Label of a connected Google account (see the accounts tool)"),
    fileId: z.string().regex(/^[A-Za-z0-9_-]{10,200}$/, "a Drive file id").describe("Drive file id (from find, list or read)"),
  })
  .strict();

const kindWords = (kinds: readonly MediaKind[]) => kinds.map((k) => (k === "pdf" ? "PDF" : k)).join(", ");

/**
 * A media argument: an https URL the user gave you, or a file on a connected Google Drive. Declare it in a tool's input
 * as `photo: mediaArg("Photo", ["image"])`; in plan() call `ctx.media.describe(a.photo, ["image"])`, in run()
 * `ctx.media.publicUrl(a.photo, ["image"])`.
 */
export function mediaArg(what: string, kinds: readonly MediaKind[]) {
  return z
    .union([httpsUrl, driveRefSchema])
    .describe(
      `${what} (${kindWords(kinds)}): either an https URL the user gave you (the service downloads it; Crossdrive never fetches it), or a file on a connected Google Drive as {"account": "<google label>", "fileId": "..."}: Crossdrive then makes a copy public at a random link for 24 hours when it is sent (not before) so the service can fetch it.`,
    );
}

export function isDriveRef(v: unknown): v is DriveRef {
  return typeof v === "object" && v !== null && typeof (v as DriveRef).account === "string" && typeof (v as DriveRef).fileId === "string";
}

export interface MediaInfo {
  source: "url" | "drive";
  /** url: the link as given; drive: the label and file. */
  url?: string;
  account?: string;
  fileId?: string;
  name?: string;
  mimeType?: string;
  kind?: MediaKind;
  size?: number;
  /** For the approval card and the plan summary. */
  text: string;
}

export interface MediaFile {
  body: ReadableStream<Uint8Array>;
  size: number;
  mimeType: string;
  name: string;
  account: string;
  fileId: string;
}

/** What the kit hands write tools as `ctx.media`. */
export interface MediaKit {
  /** Check and describe (read-only; plan() and run()). `delivery`: "public link" (default) or "direct" (the service takes the bytes). */
  describe(ref: MediaRef, kinds: readonly MediaKind[], opts?: { delivery?: "link" | "direct"; service?: string }): Promise<MediaInfo>;
  /** run() only: the URL as given, or a Drive file staged at a public random link. */
  publicUrl(ref: MediaRef, kinds: readonly MediaKind[]): Promise<string>;
  /** run() only, Drive files only: the bytes as a stream, for a service that takes them itself. */
  open(ref: DriveRef, kinds: readonly MediaKind[]): Promise<MediaFile>;
}

