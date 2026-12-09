import type { Metadata } from "next";
import { cookies } from "next/headers";
import { BROWSER_MAX_BYTES } from "@/lib/browser-upload";
import { env } from "@/lib/config";
import { csrfToken } from "@/lib/csrf";
import { inboxFolder } from "@/lib/ctx";
import { ADMIN_COOKIE, adminEmail } from "@/lib/http";
import { accountMode, accountProvider, loadAccounts } from "@/lib/store";
import { Uploader } from "./uploader";
import { UploadSignedOut } from "./view";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Upload a file", robots: { index: false, follow: false } };

/** Owner-only upload from /connect: pick a Google account with write access and a folder, then a file. */
export default async function UploadPage() {
  if (!(await adminEmail())) return <UploadSignedOut next="/upload" />;
  const accounts = (await loadAccounts(true).catch(() => []))
    .filter((a) => accountProvider(a) === "google" && accountMode(a) !== "read")
    .map((a) => ({ label: a.label, email: a.email }))
    .sort((a, b) => a.label.localeCompare(b.label));
  const session = (await cookies()).get(ADMIN_COOKIE)?.value ?? "";
  const csrf = csrfToken(session, env("JWT_SECRET") ?? "");
  return (
    <main className="stack page-connect" aria-labelledby="page-h">
      <header className="page-head">
        <h1 id="page-h">Upload a file</h1>
        <p className="lede">Send a file from this computer into one of your Google Drives, then attach it to an e-mail from your chat.</p>
      </header>
      {accounts.length === 0 ? (
        <p className="notice notice-warn">No Google account can take uploads: connect one, or switch one from read-only to write, on <a href="/connect">/connect</a>.</p>
      ) : (
        <Uploader mode="owner" csrf={csrf} accounts={accounts} inbox={inboxFolder()} maxBytes={BROWSER_MAX_BYTES} />
      )}
      <p className="page-links">
        <a href="/connect">Back to Connect</a>
      </p>
    </main>
  );
}
