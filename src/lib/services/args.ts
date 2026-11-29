/**
 * Argument schemas shared by kit services. Service modules may import this file (it depends on zod only).
 */
import { z } from "zod";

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
