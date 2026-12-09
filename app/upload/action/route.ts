import { finishUpload, newOwnerUpload, sessionOrigin, startUpload, uploadProgress } from "@/lib/browser-upload";
import { guardUploadRequest, uploadError, uploadJson, uploadOrigins } from "@/lib/upload-http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * The upload page's steps (src/lib/browser-upload.ts), owner only: admin session + CSRF header + Origin check.
 *   new     {account, path?}               /upload: a link for the owner's own upload (default folder: the inbox)
 *   start   {token, name, mimeType, size}  checks, claims the link, opens the Drive session (returned to this page only)
 *   status  {token}                        bytes the session holds, for resuming
 *   finish  {token}                        confirms the file in Drive, records it, writes the upload_finish audit entry
 */
export async function POST(req: Request) {
  const g = await guardUploadRequest(req);
  if ("refuse" in g) return g.refuse;
  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return uploadJson({ error: "Expected a JSON body." }, 400);
  }
  const str = (k: string) => (typeof body[k] === "string" ? (body[k] as string) : "");
  try {
    switch (body.action) {
      case "new": {
        const r = await newOwnerUpload({ account: str("account"), path: str("path") || undefined }, g.admin);
        return uploadJson({ token: r.token, uploadId: r.uploadId, folderPath: r.folderPath, maxBytes: r.maxBytes, expiresAt: r.expiresAt });
      }
      case "start": {
        const size = typeof body.size === "number" ? body.size : Number.NaN;
        const origin = sessionOrigin(req.headers.get("origin"), uploadOrigins(req));
        return uploadJson(await startUpload(str("token"), { name: str("name"), mimeType: str("mimeType") || undefined, size }, g.admin, origin));
      }
      case "status":
        return uploadJson(await uploadProgress(str("token")));
      case "finish":
        return uploadJson(await finishUpload(str("token"), g.admin));
      default:
        return uploadJson({ error: "Unknown action." }, 400);
    }
  } catch (e) {
    return uploadError(e);
  }
}
