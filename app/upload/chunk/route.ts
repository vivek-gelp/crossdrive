import { RELAY_CHUNK_BYTES, relayChunk } from "@/lib/browser-upload";
import { guardUploadRequest, uploadError, uploadJson } from "@/lib/upload-http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Fallback for browsers that cannot PUT to Google directly: one chunk (at most 4 MiB, under Vercel's body limit) per
 * request, forwarded to the link's Drive session. Owner only (admin session + CSRF header). Headers: X-Upload-Token,
 * X-Upload-Offset. The bytes pass through memory once and are never stored or logged.
 */
export async function PUT(req: Request) {
  const g = await guardUploadRequest(req);
  if ("refuse" in g) return g.refuse;
  const declared = Number(req.headers.get("content-length") ?? "0");
  if (declared > RELAY_CHUNK_BYTES) return uploadJson({ error: `Chunks are limited to ${RELAY_CHUNK_BYTES} bytes.` }, 413);
  try {
    const chunk = new Uint8Array(await req.arrayBuffer());
    return uploadJson(await relayChunk(req.headers.get("x-upload-token") ?? "", Number(req.headers.get("x-upload-offset") ?? "-1"), chunk));
  } catch (e) {
    return uploadError(e);
  }
}
