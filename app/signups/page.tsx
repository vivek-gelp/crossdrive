import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { adminEmail } from "@/lib/http";
import { countSignups, listSignups, signupEnabled, signupStoreReady } from "@/lib/signup";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Sign-ups", robots: { index: false, follow: false } };

const fmt = (n: number) => n.toLocaleString("en-US");

/** Owner only (same session as /connect): counts of the launch news list and the CSV export. 404 while sign-up is off. */
export default async function SignupsPage() {
  if (!signupEnabled()) notFound();
  if (!(await adminEmail())) {
    return (
      <main className="stack" aria-labelledby="page-h">
        <h1 id="page-h">Sign-ups</h1>
        <p>This page is for the owner of this Crossdrive. Sign in with an allowed Google account to see it.</p>
        <p>
          <a className="btn btn-primary" href="/connect/login?next=/signups">
            Sign in
          </a>
        </p>
      </main>
    );
  }
  if (!signupStoreReady()) {
    return (
      <main className="stack" aria-labelledby="page-h">
        <h1 id="page-h">Sign-ups</h1>
        <div className="notice notice-err">
          <p>Sign-up needs a persistent store (Supabase or Vercel Blob). This instance keeps data in memory only, so the form says sign-up is unavailable.</p>
        </div>
      </main>
    );
  }
  let counts;
  try {
    counts = countSignups(await listSignups());
  } catch (e) {
    return (
      <main className="stack" aria-labelledby="page-h">
        <h1 id="page-h">Sign-ups</h1>
        <div className="notice notice-err">
          <p>Could not load the list: {e instanceof Error ? e.message : String(e)}</p>
          <p>Check /health for the store status, then reload this page.</p>
        </div>
      </main>
    );
  }
  return (
    <main className="stack" aria-labelledby="page-h">
      <h1 id="page-h">Sign-ups</h1>
      <p className="muted">People who asked for Crossdrive release news on the home page. Only active subscribers are exported.</p>
      <div className="grid grid-3">
        <div className="card">
          <h3>Active</h3>
          <p>{fmt(counts.active)}</p>
        </div>
        <div className="card">
          <h3>Unsubscribed</h3>
          <p>{fmt(counts.unsubscribed)}</p>
        </div>
        <div className="card">
          <h3>New in the last 7 days</h3>
          <p>{fmt(counts.last7Days)}</p>
        </div>
      </div>
      <p>
        <a className="btn btn-primary" href="/signups/export">
          Download CSV
        </a>
      </p>
      <p className="muted">
        Each row has its own unsubscribe link. Put <code>{"{{unsubscribeUrl}}"}</code> in every message you send to this list.
      </p>
    </main>
  );
}
