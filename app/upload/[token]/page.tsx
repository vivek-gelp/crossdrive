import type { Metadata } from "next";
import { cookies } from "next/headers";
import { describeLink, UploadLinkError } from "@/lib/browser-upload";
import { env } from "@/lib/config";
import { csrfToken } from "@/lib/csrf";
import { ADMIN_COOKIE, adminEmail } from "@/lib/http";
import { Uploader } from "../uploader";
import { UploadLinkProblem, UploadSignedOut } from "../view";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Upload a file", robots: { index: false, follow: false } };

/** A link from upload_begin (src/lib/browser-upload.ts). Owner only: the admin session of /connect is required. */
export default async function UploadLinkPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  if (!(await adminEmail())) return <UploadSignedOut next={`/upload/${token}`} />;
  let view;
  try {
    view = await describeLink(token);
  } catch (e) {
    if (e instanceof UploadLinkError) return <UploadLinkProblem message={e.message} />;
    throw e;
  }
  const session = (await cookies()).get(ADMIN_COOKIE)?.value ?? "";
  const csrf = csrfToken(session, env("JWT_SECRET") ?? "");
  return (
    <main className="stack page-connect" aria-labelledby="page-h">
      <header className="page-head">
        <h1 id="page-h">Upload a file</h1>
        <p className="lede">
          Your AI client asked for a file from your computer. It goes into <code>{view.folderPath}</code>
          {view.name ? (
            <>
              {" "}
              as <code>{view.name}</code>
            </>
          ) : null}
          .
        </p>
        <p className="muted small">The file goes from this browser straight to Google Drive. This link uploads one file and is valid until {view.expiresAt.slice(11, 16)} UTC.</p>
      </header>
      <Uploader mode="link" csrf={csrf} token={token} link={{ label: view.label, folderPath: view.folderPath, name: view.name, maxBytes: view.maxBytes, expiresAt: view.expiresAt }} />
    </main>
  );
}
