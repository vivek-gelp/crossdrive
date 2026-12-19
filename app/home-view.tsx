import Link from "next/link";
import type { ReactNode } from "react";
import { HERO_SENTENCE, HERO_STATIC, HERO_STEP, HERO_WORDS, HOME_SERVICES as SERVICES, PAID_FROM, PRICING, SCREENSHOTS } from "@/lib/home";

export const GITHUB = "https://github.com/vivek-gelp/crossdrive";

const PROOF = [
  {
    title: "Every account in one place",
    body: "Personal and work Google accounts, each under its own label. Every request names its account, as in work:/Finance or personal:/Taxes, so nothing happens in whichever account is connected. Google today; Outlook, OneDrive, Dropbox, Supabase, nine work and money tools and five social and messaging services in beta.",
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

/**
 * The home page body. `site` is the public-site layout (src/lib/public-site.ts): sign-up right under the hero, then
 * screenshots, and nothing that points at this instance's own setup, connect page or MCP endpoint.
 */
export function HomeView({ site, endpoint, news }: { site: boolean; endpoint: string; news: ReactNode }) {
  return (
    <div className="stack" style={{ gap: 40 }}>
      <section className="hero">
        <h1 className="hero-title">
          <span className="visually-hidden">{HERO_SENTENCE}</span>
          <span aria-hidden="true">
            <span className="hero-line">
              Multiple accounts across{" "}
              <span className="rot" style={{ ["--rot-n" as string]: HERO_WORDS.length, ["--rot-step" as string]: `${HERO_STEP}s` }}>
                {HERO_WORDS.map((w, i) => (
                  <span key={w} className="rot-word" style={{ ["--rot-i" as string]: i }}>
                    {w}
                  </span>
                ))}
              </span>
              <span className="rot-static">{HERO_STATIC}</span>
            </span>
            <span className="hero-line">all connected to any AI of your choice.</span>
          </span>
        </h1>
        <p className="hero-kicker">Self-hosted MCP server · Source-available</p>
        <p className="sub subline">
          Your AI can read everything and draft anything. It can&apos;t delete, and it can&apos;t send unless you allow it.
        </p>
        <p className="sub hero-ask">
          Set an account to <b>Ask me first</b> and every message or post waits in your outbox until you approve it.
        </p>
        <ul className="chips" aria-label="Supported services">
          {SERVICES.map((x) => (
            <li key={x.name} className={x.state ? "chip-svc is-beta" : "chip-svc"}>
              {x.name}
              {x.state && <span>{x.state}</span>}
            </li>
          ))}
        </ul>
        {site ? (
          <div className="row" style={{ marginTop: 24 }}>
            <a href={GITHUB} className="btn btn-primary" rel="noopener">
              Self-host it (GitHub)
            </a>
            {news && (
              <a href="#news" className="btn">
                Get news
              </a>
            )}
          </div>
        ) : (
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
        )}
      </section>

      {site && news}
      {site && <Screenshots />}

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
          and, read only, Stripe, Xero and QuickBooks. So are social and messaging: Telegram, WhatsApp Business, Facebook
          Pages, Instagram, YouTube, LinkedIn, Bluesky, Mastodon, Threads and Postiz. Approve now, post at a set time: Crossdrive holds approved posts
          and sends them when their time comes, poked by a timer you already run. Wider platform coverage comes through
          a self-hosted Postiz, with Crossdrive&apos;s approval in front of it. None has been tested against live
          accounts yet.
        </p>
      </section>

      <section>
        <h2>Why self-hosted</h2>
        <ul>
          <li>You deploy it to your own Vercel account.</li>
          <li>It signs in to Google with your own Google Cloud project and OAuth client.</li>
          <li>Refresh tokens are encrypted at rest (AES-256-GCM) in storage you own.</li>
          <li>No third-party broker holds your tokens or sits between your assistant and your files. The code is source-available (fair-code) under the Sustainable Use License.</li>
        </ul>
      </section>

      {!site && (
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
          <p className="muted" style={{ margin: 0 }}>
            Works with AI clients that support MCP connectors. Tested with Claude.
          </p>
          <div className="row">
            <Link href="/connect" className="btn">
              Connect cloud accounts
            </Link>
            <span className="muted" style={{ fontSize: "0.875rem" }}>
              Streamable HTTP · OAuth 2.1
            </span>
          </div>
        </section>
      )}

      {site && <Pricing news={Boolean(news)} />}

      {!site && news}
    </div>
  );
}

function Pricing({ news }: { news: boolean }) {
  return (
    <section id="pricing" className="stack" aria-labelledby="pricing-h">
      <h2 id="pricing-h" style={{ margin: 0 }}>
        Pricing
      </h2>
      <p className="muted" style={{ margin: 0 }}>
        Free during launch. Paid options open on {PAID_FROM}; until then everything here is free. Crossdrive itself stays free to self-host.
      </p>
      <div className="grid pricing">
        {PRICING.map((p) => (
          <div className="card stack" key={p.name} style={{ gap: 8 }}>
            <h3 style={{ margin: 0 }}>{p.name}</h3>
            <p className="price" style={{ margin: 0 }}>
              <b>{p.price}</b> <span className="muted">{p.per}</span>
            </p>
            <p style={{ margin: 0 }}>{p.body}</p>
            {p.paid ? (
              <p className="muted" style={{ margin: 0, fontSize: "0.875rem" }}>
                Opens {PAID_FROM}
              </p>
            ) : (
              <a href={GITHUB} className="btn" rel="noopener">
                Self-host it
              </a>
            )}
          </div>
        ))}
      </div>
      {news && (
        <p className="muted" style={{ margin: 0 }}>
          Want to hear when paid options open? <a href="#news">Get news</a>.
        </p>
      )}
    </section>
  );
}

function Screenshots() {
  return (
    <section id="see" className="stack" aria-labelledby="see-h">
      <h2 id="see-h" style={{ margin: 0 }}>
        See it
      </h2>
      <p className="muted" style={{ margin: 0 }}>
        Screens from a Crossdrive instance with demo accounts. Your instance runs on your own Vercel project.
      </p>
      <div className="shots">
        {SCREENSHOTS.map((s) => (
          <figure key={s.src} className="shot">
            <a href={s.src}>
              {/* Plain img: the files are already sized WebP, and next/image would spend the host's image-optimisation quota. */}
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={s.src} alt={s.alt} width={s.width} height={s.height} loading="lazy" decoding="async" />
            </a>
            <figcaption>{s.caption}</figcaption>
          </figure>
        ))}
      </div>
    </section>
  );
}
