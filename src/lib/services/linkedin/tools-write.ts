/**
 * Write tools of the LinkedIn service, all publishing: create a post (text, a link card, images or one PDF document
 * from Google Drive, uploaded straight to LinkedIn), change a post's text, reshare a post. LinkedIn's API cannot
 * schedule organic posts, so these take the kit's sendAt. Not included: deleting posts, comments, reactions, video,
 * messaging, ads, page admin changes, mentions.
 */
import { z } from "zod";
import { driveRefSchema, type DriveRef } from "../args";
import type { ServiceApi } from "../http";
import { writeTool, type ServiceCtx } from "../types";
import { assertAuthor, boundAuthor, enc, getPost, LI, li, LI_UPLOAD_HOST, POST_URN_RE, postUrnArg, shareUrl, toLittle, type Author } from "./api";

type Obj = Record<string, unknown>;
export const MAX_COMMENTARY = 3000;

const textArg = z.string().trim().min(1).max(MAX_COMMENTARY).describe(`Post text, at most ${MAX_COMMENTARY} characters. #word becomes a hashtag; every other character is sent as plain text (mentions are not supported)`);
const httpsLink = z.string().max(2048).refine((v) => {
  try {
    return new URL(v).protocol === "https:";
  } catch {
    return false;
  }
}, "an https URL");

const linkArg = z
  .object({
    url: httpsLink.describe("The article's https address (LinkedIn does not build a preview itself; the card shows title, description and thumbnail as given)"),
    title: z.string().trim().min(1).max(200).describe("Card title"),
    description: z.string().trim().max(300).optional().describe("Card description"),
    thumbnail: driveRefSchema.optional().describe('Card image from a connected Google Drive {"account","fileId"} (JPEG, PNG or GIF), uploaded to LinkedIn'),
  })
  .strict();

const documentArg = z.object({ file: driveRefSchema.describe('A PDF on a connected Google Drive {"account","fileId"}'), title: z.string().trim().min(1).max(200).describe("Title LinkedIn shows on the document") }).strict();

function checkText(text: string): void {
  const little = toLittle(text);
  if (little.length > MAX_COMMENTARY) throw new Error(`${LI}: the text is ${little.length} characters once LinkedIn's reserved characters are escaped; the limit is ${MAX_COMMENTARY}. Shorten it. Nothing was done.`);
}

function body(author: Author, text: string, visibility: string, extra: Obj = {}): Obj {
  return { author: author.urn, commentary: toLittle(text), visibility, distribution: { feedDistribution: "MAIN_FEED", targetEntities: [], thirdPartyDistributionChannels: [] }, lifecycleState: "PUBLISHED", isReshareDisabledByAuthor: false, ...extra };
}

/** initializeUpload, then PUT the bytes from Drive straight to LinkedIn's upload URL. Returns the image or document URN. */
async function upload(ctx: ServiceCtx, kind: "images" | "documents", ref: DriveRef, owner: string): Promise<string> {
  const f = await ctx.media!.open(ref, kind === "images" ? ["image"] : ["pdf"]);
  const init = await li(ctx.api.post<{ value?: { uploadUrl?: string; image?: string; document?: string } }>(`${kind}?action=initializeUpload`, { initializeUploadRequest: { owner } }), `registering the ${kind === "images" ? "image" : "document"} upload`, "w_organization_social");
  const url = init.value?.uploadUrl;
  const urn = kind === "images" ? init.value?.image : init.value?.document;
  if (!url || !urn) throw new Error(`${LI}: initializeUpload returned no upload URL. Nothing was posted.`);
  const u = new URL(url);
  if (u.protocol !== "https:" || u.hostname !== LI_UPLOAD_HOST) throw new Error(`${LI}: refusing an upload URL on ${u.hostname} (expected ${LI_UPLOAD_HOST}). Nothing was posted.`);
  const res = await ctx.api.fetch(url, { method: "PUT", headers: { "Content-Type": f.mimeType, "Content-Length": String(f.size) }, body: f.body });
  await res.arrayBuffer().catch(() => undefined);
  if (!res.ok) throw new Error(`${LI}: uploading ${f.name} failed (${res.status}). Nothing was posted.`);
  return urn;
}

async function createPost(api: ServiceApi, json: Obj): Promise<string> {
  const res = await li(api.raw("POST", "posts", { json }), "creating the post", "w_organization_social (or w_member_social for a profile)");
  const id = res.headers.get("x-restli-id") ?? "";
  await res.arrayBuffer().catch(() => undefined);
  if (!POST_URN_RE.test(id)) throw new Error(`${LI}: the post was accepted but LinkedIn returned no post id; check the page before trying again.`);
  return id;
}

interface PostResult {
  postUrn: string;
  author: string;
  visibility: string;
  url: string;
  media: string[];
}

export const linkedinPostCreate = writeTool({
  name: "linkedin_post_create",
  title: "Create a post",
  description:
    "Publish a post as the bound page or profile: text, optionally a link card (url, title, description, optional thumbnail from Drive), or 1–20 images, or one PDF document; images and documents come from a connected Google Drive and are uploaded straight to LinkedIn (never made public elsewhere). Visibility PUBLIC (default) or CONNECTIONS (profiles only). LinkedIn cannot schedule organic posts: use sendAt. Video is not included. Posts cannot be deleted through Crossdrive.",
  input: {
    text: textArg,
    visibility: z.enum(["PUBLIC", "CONNECTIONS"]).default("PUBLIC"),
    link: linkArg.optional(),
    images: z.array(driveRefSchema).min(1).max(20).optional().describe('Images from a connected Google Drive, each {"account","fileId"} (JPEG, PNG or GIF): one shows as an image post, 2–20 as a multi-image post'),
    altText: z.string().trim().max(300).optional().describe("Alternative text for the image(s), for screen readers"),
    document: documentArg.optional(),
  },
  publishes: true,
  async plan(ctx, a) {
    checkText(a.text);
    const author = await boundAuthor(ctx);
    if ([a.link, a.images, a.document].filter(Boolean).length > 1) throw new Error(`${LI}: give at most one of link, images or document. Nothing was done.`);
    if (a.visibility === "CONNECTIONS" && author.kind === "organization") throw new Error(`${LI}: pages post publicly; CONNECTIONS is for a member's profile. Nothing was done.`);
    const media: string[] = [];
    const opts = { delivery: "direct" as const, service: LI };
    for (const r of a.images ?? []) media.push((await ctx.media!.describe(r, ["image"], opts)).text);
    if (a.document) media.push((await ctx.media!.describe(a.document.file, ["pdf"], opts)).text);
    if (a.link?.thumbnail) media.push(`thumbnail ${(await ctx.media!.describe(a.link.thumbnail, ["image"], opts)).text}`);
    const kind = a.document ? `a document post ("${a.document.title}")` : a.images ? (a.images.length === 1 ? "an image post" : `a post with ${a.images.length} images`) : a.link ? `a link post (${new URL(a.link.url).hostname})` : "a text post";
    return { summary: `Publish ${kind} as ${author.name} (${a.text.length} characters, ${a.visibility.toLowerCase()})${media.length ? `; ${media.join("; ")}` : ""}.`, details: { note: "LinkedIn publishes at once; nothing can be deleted through Crossdrive." } };
  },
  async run(ctx, a): Promise<PostResult> {
    const author = await boundAuthor(ctx);
    let content: Obj | undefined;
    const files: string[] = [];
    if (a.images) {
      const urns: string[] = [];
      for (const r of a.images) {
        urns.push(await upload(ctx, "images", r, author.urn));
        files.push(r.fileId);
      }
      content = urns.length === 1 ? { media: { id: urns[0], ...(a.altText ? { altText: a.altText } : {}) } } : { multiImage: { images: urns.map((id) => ({ id, ...(a.altText ? { altText: a.altText } : {}) })) } };
    } else if (a.document) {
      content = { media: { title: a.document.title, id: await upload(ctx, "documents", a.document.file, author.urn) } };
      files.push(a.document.file.fileId);
    } else if (a.link) {
      const thumb = a.link.thumbnail ? await upload(ctx, "images", a.link.thumbnail, author.urn) : undefined;
      if (a.link.thumbnail) files.push(a.link.thumbnail.fileId);
      content = { article: { source: a.link.url, title: a.link.title, ...(a.link.description ? { description: a.link.description } : {}), ...(thumb ? { thumbnail: thumb } : {}) } };
    }
    const urn = await createPost(ctx.api, body(author, a.text, a.visibility, content ? { content } : {}));
    return { postUrn: urn, author: author.name, visibility: a.visibility, url: shareUrl(urn), media: files };
  },
  audit: (_a, r) => ({ target: `${r.author} ${r.postUrn}`, summary: `published a ${r.visibility.toLowerCase()} post${r.media.length ? ` with Drive file(s) ${r.media.join(", ")}` : ""}` }),
});

export const linkedinPostUpdate = writeTool({
  name: "linkedin_post_update",
  title: "Change a post's text",
  description: "Replace the text of one of the bound author's posts (LinkedIn marks it edited). Other fields and media stay. Posts by others are refused.",
  input: { postUrn: postUrnArg, text: textArg },
  publishes: true,
  idempotent: true,
  destructive: true,
  async plan(ctx, a) {
    checkText(a.text);
    const author = await boundAuthor(ctx);
    const p = await getPost(ctx.api, a.postUrn);
    assertAuthor(author, typeof p.author === "string" ? p.author : undefined, a.postUrn);
    return `Replace the text of ${a.postUrn} by ${author.name} (${a.text.length} characters; the old text is overwritten, LinkedIn shows the post as edited).`;
  },
  async run(ctx, a) {
    const author = await boundAuthor(ctx);
    await li(ctx.api.request("POST", `posts/${enc(a.postUrn)}`, { json: { patch: { $set: { commentary: toLittle(a.text) } } }, headers: { "X-RestLi-Method": "PARTIAL_UPDATE" } }), "changing the post", "w_organization_social");
    return { postUrn: a.postUrn, author: author.name, url: shareUrl(a.postUrn) };
  },
  audit: (_a, r) => ({ target: `${r.author} ${r.postUrn}`, summary: "changed a post's text" }),
});

export const linkedinReshare = writeTool({
  name: "linkedin_reshare",
  title: "Reshare a post",
  description: "Reshare a public post (the author's own or another's that LinkedIn lets this app read) as the bound page or profile, with optional text on top. Refused when the original's author disabled resharing.",
  input: { postUrn: postUrnArg.describe("The post to reshare"), text: textArg.optional() },
  publishes: true,
  async plan(ctx, a) {
    if (a.text) checkText(a.text);
    const author = await boundAuthor(ctx);
    const p = await getPost(ctx.api, a.postUrn, "READER");
    if (p.isReshareDisabledByAuthor === true) throw new Error(`${LI}: the author of ${a.postUrn} disabled resharing. Nothing was done.`);
    if (p.visibility && p.visibility !== "PUBLIC") throw new Error(`${LI}: ${a.postUrn} is not public. Nothing was done.`);
    return `Reshare ${a.postUrn} as ${author.name}${a.text ? ` with text (${a.text.length} characters)` : ""}.`;
  },
  async run(ctx, a): Promise<PostResult> {
    const author = await boundAuthor(ctx);
    const urn = await createPost(ctx.api, body(author, a.text ?? "", "PUBLIC", { reshareContext: { parent: a.postUrn } }));
    return { postUrn: urn, author: author.name, visibility: "PUBLIC", url: shareUrl(urn), media: [] };
  },
  audit: (a, r) => ({ target: `${r.author} ${r.postUrn}`, summary: `reshared ${a.postUrn}` }),
});

export const LINKEDIN_WRITE_TOOLS = [linkedinPostCreate, linkedinPostUpdate, linkedinReshare];
