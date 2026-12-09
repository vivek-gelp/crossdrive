import Link from "next/link";

/** Shown without an admin session: the same Google sign-in as /connect, returning to this page afterwards. */
export function UploadSignedOut({ next }: { next: string }) {
  return (
    <main className="stack page-connect" aria-labelledby="page-h">
      <h1 id="page-h">Upload a file</h1>
      <p>This page uploads a file from your computer into your Drive. It is for the owner of this Crossdrive: sign in first, then pick the file.</p>
      <p className="muted small">Holding the link is not enough on purpose: links are posted in chats, and only you may write into your Drive.</p>
      <p>
        <a className="btn btn-primary" href={`/connect/login?next=${encodeURIComponent(next)}`}>
          Sign in with Google
        </a>
      </p>
    </main>
  );
}

/** Expired, used or unknown link, or an account that can no longer take uploads. */
export function UploadLinkProblem({ message }: { message: string }) {
  return (
    <main className="stack page-connect" aria-labelledby="page-h">
      <h1 id="page-h">This upload link cannot be used</h1>
      <p className="notice notice-warn" role="alert">
        {message}
      </p>
      <p>Go back to your chat and ask Claude for a new upload link; it is valid for 30 minutes. You can also upload from your own page.</p>
      <p className="page-links">
        <Link href="/upload">Upload a file</Link> · <a href="/connect">Connect</a>
      </p>
    </main>
  );
}
