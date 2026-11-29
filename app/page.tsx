import Link from "next/link";
import { baseUrl } from "@/lib/config";

export const dynamic = "force-dynamic";

const GITHUB = "https://github.com/vivek-gelp/crossdrive";

const SERVICES: { name: string; state?: string }[] = [
  { name: "Google Drive" },
  { name: "Gmail" },
  { name: "Outlook", state: "beta" },
  { name: "OneDrive", state: "beta" },
  { name: "Dropbox", state: "beta" },
  { name: "Supabase", state: "beta" },
  ...["GitHub", "Slack", "Notion", "Linear", "Jira & Confluence", "HubSpot", "Stripe", "Xero", "QuickBooks"].map((name) => ({ name, state: "beta" })),
];

const PROOF = [
  {
    title: "Every account in one place",
    body: "Personal and work Google accounts, each under its own label. Every request names its account, as in work:/Finance or personal:/Taxes, so nothing happens in whichever account is connected. Google today; Outlook, OneDrive, Dropbox, Supabase and nine work and money tools in beta.",
  },
  {
    title: "Safe by rule",
    body: "Read-only accounts, mail off, draft or send per account, a recipient allowlist, trash-only delete, dry runs, undo and an audit log. The server enforces each one, so a confused assistant cannot talk its way past them.",
  },
  {
    title: "Runs on your own server",
    body: "Your sign-ins and encrypted tokens stay in storage you own, with your own Google and Microsoft app. No third-party broker sits in between, and nobody else holds keys to your mail and files.",
  },
];

const CAN = [
  "Read and search every connected account, all at once",
  "Draft mail and replies for you to review",
  "Move, rename and copy files, with a dry run first",
  "Copy or move folders between accounts",
  "Send mail only from an account you set to send",
];

const CANNOT = [
  "Permanently delete a file or a message",
  "Write to an account you marked read-only",
  "Send from an account set to draft or off",
  "Send to an address outside your allowlist",
  "Change anything without an audit entry",
];

export default function Home() {
  const endpoint = `${baseUrl()}/api/mcp`;
  return (
    <div className="stack" style={{ gap: 40 }}>
      <section className="hero">
        <p className="eyebrow">Open-source MCP server, self-hosted</p>
        <h1>One connector for all your accounts.</h1>
        <p className="sub subline">
          Your AI can read everything and draft anything. It can&apos;t delete, and it can&apos;t send unless you allow it.
        </p>
        <ul className="chips" aria-label="Supported services">
          {SERVICES.map((x) => (
            <li key={x.name} className={x.state ? "chip-svc is-beta" : "chip-svc"}>
              {x.name}
              {x.state && <span>{x.state}</span>}
            </li>
          ))}
        </ul>
        <div className="row" style={{ marginTop: 24 }}>
          <Link href="/setup" className="btn btn-primary">
            Set up this instance
          </Link>
          <Link href="/connect" className="btn">
            Connect accounts
          </Link>
          <a href={GITHUB} className="btn" rel="noopener">
            View on GitHub
          </a>
        </div>
      </section>

      <section>
        <div className="grid grid-3">
          {PROOF.map((f) => (
            <div className="card" key={f.title}>
              <h3>{f.title}</h3>
              <p>{f.body}</p>
            </div>
          ))}
        </div>
      </section>

      <section>
        <h2>What your AI can and cannot do</h2>
        <div className="grid">
          <div className="card cando">
            <h3>Can</h3>
            <ul>
              {CAN.map((t) => (
                <li key={t}>{t}</li>
              ))}
            </ul>
          </div>
          <div className="card cando cannot">
            <h3>Cannot</h3>
            <ul>
              {CANNOT.map((t) => (
                <li key={t}>{t}</li>
              ))}
            </ul>
          </div>
        </div>
        <p className="muted">
          New accounts start at draft mail. Reversing moves, renames and trashes is built in; copies and sent mail
          cannot be undone.
        </p>
      </section>

      <section className="hero" style={{ padding: 0 }}>
        <div className="demo" role="img" aria-label="Example: an assistant previews and then runs a copy of an invoices folder from one drive to another">
          <div className="demo-bar">
            <i style={{ background: "var(--teal)" }} />
            <i style={{ background: "var(--amber)" }} />
            <span style={{ marginLeft: 8 }}>assistant · crossdrive</span>
          </div>
          <div className="demo-body">
            <p>
              <span className="you">you</span>
              {"\n"}Copy last year&apos;s invoices from my personal drive into the company drive.
            </p>
            <p>
              <span className="who">crossdrive · copy · dry run</span>
              {"\n"}from personal:/Invoices/2025
              {"\n"}to{"   "}work:/Finance/Invoices
              {"\n"}12 files · 1 folder · nothing written yet
            </p>
            <p>
              <span className="who">assistant</span>
              {"\n"}One folder with 12 invoices. The originals stay where they are. Copy?
            </p>
            <p>
              <span className="you">you</span>
              {"\n"}Yes.
            </p>
            <p>
              <span className="who">crossdrive · copy</span>
              {"\n"}
              <span className="ok">done · 12 copied · 0 failed · audited</span>
            </p>
          </div>
        </div>
      </section>

      <section className="card stack">
        <h2 style={{ margin: 0 }}>Who it is for</h2>
        <p style={{ margin: 0 }}>
          People with personal and work accounts, and especially anyone who runs several companies or clients:
          founders, consultants and agencies. For them, acting in the wrong account, or an unreviewed send or delete,
          is costly. Work and money tools are in beta: GitHub, Slack, Notion, Linear, Jira and Confluence, HubSpot,
          and, read only, Stripe, Xero and QuickBooks. None has been tested against live accounts yet.
        </p>
      </section>

      <section>
        <h2>Why self-hosted</h2>
        <ul>
          <li>You deploy it to your own Vercel account.</li>
          <li>It signs in to Google with your own Google Cloud project and OAuth client.</li>
          <li>Refresh tokens are encrypted at rest (AES-256-GCM) in storage you own.</li>
          <li>No third-party broker holds your tokens or sits between your assistant and your files. The code is MIT licensed.</li>
        </ul>
      </section>

      <section className="card stack">
        <h2 style={{ margin: 0 }}>Connect an assistant</h2>
        <p className="muted">
          First connect your cloud accounts on the connect page: sign in there to manage this instance, then connect each
          account under a label. Signing in alone connects nothing.
        </p>
        <p className="muted">
          Then add this URL as a custom connector (remote MCP server) in your client. It will ask you to sign in and
          approve access.
        </p>
        <pre className="endpoint" aria-label="MCP endpoint URL" title="Click to select">
          <code>{endpoint}</code>
        </pre>
        <div className="row">
          <Link href="/connect" className="btn">
            Connect cloud accounts
          </Link>
          <span className="muted" style={{ fontSize: "0.875rem" }}>
            Streamable HTTP · OAuth 2.1
          </span>
        </div>
      </section>
    </div>
  );
}
