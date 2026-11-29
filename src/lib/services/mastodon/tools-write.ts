/**
 * Write tools of the Mastodon service, all publishing: create a status (visibility, content warning, language, reply,
 * Drive images with description, optional poll), edit an own status, favourite, boost. Scheduling is the kit's sendAt
 * (see service.ts for why not Mastodon's own scheduled_at). Deliberately absent: deleting statuses or scheduled
 * statuses, un-favouriting, un-boosting, follows, blocks, mutes, DMs beyond the guarded `direct` visibility, admin APIs.
 * Audit entries carry the account, status ids and URLs, never the text.
 */
import { z } from "zod";
import { driveRefSchema } from "../args";
import { writeTool, type ServiceCtx } from "../types";
import { checkText, getStatus, idempotencyKey, limitsOf, MASTO, masto, me, multipartStream, shapeStatus, statusIdArg, waitMedia, type Limits } from "./api";

type Obj = Record<string, unknown>;
const text = z.string().max(100_000).describe("Status text (the instance's limit applies; each link counts as a fixed number of characters)");
const image = z.object({ file: driveRefSchema.describe('An image on a connected Google Drive {"account","fileId"}'), description: z.string().trim().min(1).max(1500).describe("Alt text / description (required)") }).strict();
const poll = z
  .object({ options: z.array(z.string().trim().min(1).max(200)).min(2).max(10), expiresInMinutes: z.number().int().min(5).max(43_200), multiple: z.boolean().default(false), hideTotals: z.boolean().default(false) })
  .strict();

interface CreateArgs {
  status: string;
  visibility: "public" | "unlisted" | "private" | "direct";
  allowDirect: boolean;
  spoilerText?: string;
  sensitive: boolean;
  language?: string;
  replyTo?: string;
  images?: { file: { account: string; fileId: string }; description: string }[];
  poll?: z.infer<typeof poll>;
}

async function check(ctx: ServiceCtx, a: CreateArgs, l: Limits): Promise<string> {
  if (a.visibility === "direct" && !a.allowDirect) throw new Error(`${MASTO}: visibility "direct" sends a private mention to the people named in the text; it needs allowDirect: true. Nothing was done.`);
  const chars = checkText(a.status, a.spoilerText, l);
  if (a.images && a.poll) throw new Error(`${MASTO}: a status cannot have both images and a poll. Nothing was done.`);
  if ((a.images?.length ?? 0) > l.maxMedia) throw new Error(`${MASTO}: this instance allows ${l.maxMedia} images per status; ${a.images!.length} were given. Nothing was done.`);
  const media: string[] = [];
  for (const im of a.images ?? []) {
    if (im.description.length > l.descChars) throw new Error(`${MASTO}: an image description is ${im.description.length} characters; this instance allows ${l.descChars}. Nothing was done.`);
    const m = await ctx.media!.describe(im.file, ["image"], { delivery: "direct", service: MASTO });
    if ((m.size ?? 0) > l.imageBytes) throw new Error(`${MASTO}: ${m.name ?? "an image"} is ${m.size} bytes; this instance allows ${l.imageBytes} bytes per image. Nothing was done.`);
    media.push(m.text);
  }
  if (a.poll) {
    if (a.poll.options.length > l.pollOptions) throw new Error(`${MASTO}: this instance allows ${l.pollOptions} poll options. Nothing was done.`);
    if (a.poll.options.some((o) => [...o].length > l.pollOptionChars)) throw new Error(`${MASTO}: a poll option may have at most ${l.pollOptionChars} characters here. Nothing was done.`);
    const sec = a.poll.expiresInMinutes * 60;
    if (sec < l.pollMinSec || sec > l.pollMaxSec) throw new Error(`${MASTO}: a poll must last between ${Math.ceil(l.pollMinSec / 60)} minutes and ${Math.floor(l.pollMaxSec / 60)} minutes on this instance. Nothing was done.`);
  }
  if (a.replyTo) await getStatus(ctx.api, a.replyTo);
  return `${chars}/${l.maxChars} characters, ${a.visibility}${a.spoilerText ? ", with a content warning" : ""}${a.images?.length ? `, ${a.images.length} image(s) (${media.join("; ")})` : ""}${a.poll ? `, a poll of ${a.poll.options.length} options` : ""}${a.replyTo ? `, replying to ${a.replyTo}` : ""}`;
}

async function uploadImage(ctx: ServiceCtx, im: NonNullable<CreateArgs["images"]>[number], l: Limits): Promise<string> {
  const f = await ctx.media!.open(im.file, ["image"]);
  if (f.size > l.imageBytes) throw new Error(`${MASTO}: ${f.name} is ${f.size} bytes; this instance allows ${l.imageBytes}. Nothing was posted.`);
  const mp = multipartStream({ description: im.description }, { name: f.name, type: f.mimeType, body: f.body });
  const res = await ctx.api.fetch("api/v2/media", { method: "POST", headers: { "Content-Type": mp.contentType }, body: mp.body });
  const body = await res.text();
  if (res.status !== 200 && res.status !== 202) {
    const { ServiceHttpError } = await import("../http");
    await masto(Promise.reject(new ServiceHttpError(`${MASTO} POST api/v2/media failed (${res.status}: ${body.slice(0, 200)})`, res.status)), `uploading ${f.name}`, "write:media");
  }
  const id = String((JSON.parse(body) as Obj).id ?? "");
  if (!id) throw new Error(`${MASTO}: the upload of ${f.name} returned no media id. Nothing was posted.`);
  if (res.status === 202 && !(await waitMedia(ctx.api, id))) throw new Error(`${MASTO}: ${f.name} is still being processed by the instance after 30 seconds. Nothing was posted; try again in a minute.`);
  return id;
}

interface StatusResult {
  acct: string;
  id: string;
  url: string | null;
  images: number;
  visibility: string;
}

export const mastodonStatusCreate = writeTool({
  name: "mastodon_status_create",
  title: "Create a status",
  description:
    "Publish a status as this account: text within the instance's limit, visibility (public, unlisted, private = followers only; direct only with allowDirect), optional content warning, language, reply, up to the instance's number of images from a connected Google Drive with descriptions, or a poll. Use sendAt to post later. Retrying an approval cannot double-post (an Idempotency-Key is sent). Statuses cannot be deleted through Crossdrive.",
  input: {
    status: text,
    visibility: z.enum(["public", "unlisted", "private", "direct"]).default("public"),
    allowDirect: z.boolean().default(false).describe("Must be true for visibility direct"),
    spoilerText: z.string().trim().max(500).optional().describe("Content warning shown before the text"),
    sensitive: z.boolean().default(false).describe("Hide the images behind a warning"),
    language: z.string().regex(/^[a-z]{2}$/, "a two-letter ISO 639-1 code like en").optional(),
    replyTo: statusIdArg.optional().describe("Reply to this status id"),
    images: z.array(image).min(1).max(10).optional(),
    poll: poll.optional(),
  },
  publishes: true,
  async plan(ctx, a) {
    const who = await me(ctx);
    const l = await limitsOf(ctx);
    return `Publish a status as @${who.acct} (${await check(ctx, a, l)}).`;
  },
  async run(ctx, a): Promise<StatusResult> {
    const who = await me(ctx);
    const l = await limitsOf(ctx);
    const ids: string[] = [];
    for (const im of a.images ?? []) ids.push(await uploadImage(ctx, im, l));
    const body: Obj = {
      status: a.status,
      visibility: a.visibility,
      ...(a.spoilerText ? { spoiler_text: a.spoilerText } : {}),
      ...(a.sensitive ? { sensitive: true } : {}),
      ...(a.language ? { language: a.language } : {}),
      ...(a.replyTo ? { in_reply_to_id: a.replyTo } : {}),
      ...(ids.length ? { media_ids: ids } : {}),
      ...(a.poll ? { poll: { options: a.poll.options, expires_in: a.poll.expiresInMinutes * 60, multiple: a.poll.multiple, hide_totals: a.poll.hideTotals } } : {}),
    };
    const s = await masto(
      ctx.api.request<Obj>("POST", "api/v1/statuses", { json: body, headers: { "Idempotency-Key": idempotencyKey(ctx.label, [a.status, a.visibility, a.spoilerText, a.replyTo, a.images?.map((i) => i.file.fileId), a.poll]) } }),
      "creating the status",
      "write:statuses",
    );
    return { acct: who.acct, id: String(s.id), url: typeof s.url === "string" ? s.url : null, images: ids.length, visibility: a.visibility };
  },
  audit: (_a, r) => ({ target: `@${r.acct} status ${r.id}${r.url ? ` ${r.url}` : ""}`, summary: `published a ${r.visibility} status${r.images ? ` with ${r.images} image(s)` : ""}` }),
});

export const mastodonStatusEdit = writeTool({
  name: "mastodon_status_edit",
  title: "Edit an own status",
  description: "Replace the text (and optionally content warning, sensitive flag, language) of one of this account's own statuses. Images stay as they are. Statuses with a poll cannot be edited here. Mastodon shows the status as edited and keeps its history; followers who boosted it are told.",
  input: { id: statusIdArg, status: text, spoilerText: z.string().trim().max(500).optional(), sensitive: z.boolean().optional(), language: z.string().regex(/^[a-z]{2}$/).optional() },
  publishes: true,
  idempotent: true,
  destructive: true,
  async plan(ctx, a) {
    const who = await me(ctx);
    const l = await limitsOf(ctx);
    const s = await getStatus(ctx.api, a.id);
    if (String(((s.account ?? {}) as Obj).id) !== who.id) throw new Error(`${MASTO}: status ${a.id} was not posted by @${who.acct}; this label only edits its own statuses. Nothing was done.`);
    if (s.poll) throw new Error(`${MASTO}: status ${a.id} has a poll; editing it would reset the votes, so it is refused. Nothing was done.`);
    const chars = checkText(a.status, a.spoilerText ?? (typeof s.spoiler_text === "string" ? s.spoiler_text : ""), l);
    return `Replace the text of status ${a.id} by @${who.acct} (${chars}/${l.maxChars} characters; the old text stays in the status history).`;
  },
  async run(ctx, a) {
    const who = await me(ctx);
    const s = await getStatus(ctx.api, a.id);
    const media = ((s.media_attachments as Obj[] | undefined) ?? []).map((m) => String(m.id));
    const edited = await masto(
      ctx.api.put<Obj>(`api/v1/statuses/${a.id}`, {
        status: a.status,
        ...(a.spoilerText !== undefined ? { spoiler_text: a.spoilerText } : {}),
        ...(a.sensitive !== undefined ? { sensitive: a.sensitive } : {}),
        ...(a.language ? { language: a.language } : {}),
        ...(media.length ? { media_ids: media } : {}),
      }),
      "editing the status",
      "write:statuses",
    );
    return { acct: who.acct, id: String(edited.id), url: typeof edited.url === "string" ? edited.url : null };
  },
  audit: (_a, r) => ({ target: `@${r.acct} status ${r.id}`, summary: "edited a status" }),
});

function reaction(kind: "favourite" | "boost") {
  const past = kind === "favourite" ? "favourited" : "boosted";
  const flag = kind === "favourite" ? "favourited" : "reblogged";
  return writeTool({
    name: kind === "favourite" ? "mastodon_favourite" : "mastodon_boost",
    title: kind === "favourite" ? "Favourite a status" : "Boost a status",
    description: `${kind === "favourite" ? "Favourite" : "Boost (reblog)"} a status as this account; other people see it. Refused if already ${past}${kind === "boost" ? " or if the status is not public or unlisted" : ""}. Cannot be undone through Crossdrive.`,
    input: { id: statusIdArg, ...(kind === "boost" ? { visibility: z.enum(["public", "unlisted", "private"]).default("public") } : {}) },
    publishes: true,
    async plan(ctx, a: { id: string }) {
      const who = await me(ctx);
      const s = await getStatus(ctx.api, a.id);
      if (s[flag] === true) throw new Error(`${MASTO}: @${who.acct} already ${past} status ${a.id}. Nothing was done.`);
      if (kind === "boost" && (s.visibility === "private" || s.visibility === "direct")) throw new Error(`${MASTO}: status ${a.id} is not public or unlisted and cannot be boosted. Nothing was done.`);
      return `${kind === "favourite" ? "Favourite" : "Boost"} status ${a.id} by @${shapeStatus(s).author} as @${who.acct}.`;
    },
    async run(ctx, a: { id: string; visibility?: string }) {
      const who = await me(ctx);
      const path = `api/v1/statuses/${a.id}/${kind === "favourite" ? "favourite" : "reblog"}`;
      await masto(ctx.api.request<Obj>("POST", path, a.visibility ? { json: { visibility: a.visibility } } : {}), kind === "favourite" ? "favouriting" : "boosting", kind === "favourite" ? "write:favourites" : "write:statuses");
      return { acct: who.acct, id: a.id };
    },
    audit: (_a: unknown, r: { acct: string; id: string }) => ({ target: `@${r.acct} status ${r.id}`, summary: past }),
  });
}

export const mastodonFavourite = reaction("favourite");
export const mastodonBoost = reaction("boost");

export const MASTODON_WRITE_TOOLS = [mastodonStatusCreate, mastodonStatusEdit, mastodonFavourite, mastodonBoost];
