import type { Metadata } from "next";
import Link from "next/link";
import { SERVICES } from "@/lib/services/index";
import { SERVICE_CATEGORIES, type ServiceDef } from "@/lib/services/types";
import { signupEnabled } from "@/lib/signup";
import { operator, OperatorStatement } from "./operator";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Privacy policy" };

const USER_DATA_POLICY = "https://developers.google.com/terms/api-services-user-data-policy";

/** Plain words per category of the service kit, about the kind of data such a connection handles. */
const CATEGORY_DATA: Record<string, string> = {
  "Work tools": "workspaces, pages, records, issues, tasks, comments and messages, and the people named in them",
  "Social & messaging": "profiles and pages, posts, scheduled posts, comments, messages and their senders, media links and analytics",
  Code: "repositories, files, issues, pull requests and comments",
  Money: "financial records such as payments, invoices, customers and reports, read only",
  Data: "projects, schemas and query results",
  "Files & mail": "files and mail",
};

/** The registry's services by category; a service named in the registry is named here (src/lib/privacy.test.ts checks it). */
function servicesByCategory(): { category: string; services: ServiceDef[] }[] {
  const all = SERVICES as readonly ServiceDef[];
  return SERVICE_CATEGORIES.map((category) => ({ category, services: all.filter((s) => s.category === category) })).filter((g) => g.services.length > 0);
}

const hasWrites = (s: ServiceDef) => s.tools.some((t) => t.level === "write");

/** Shown only while the launch news sign-up (CROSSDRIVE_SIGNUP=on) is on for this instance. */
function NewsPrivacy({ op }: { op: ReturnType<typeof operator> }) {
  return (
    <>
      <h2 id="news">Product news sign-up</h2>
      <p>
        The home page of this instance has an optional form to get Crossdrive news. If you use it, the operator keeps:
      </p>
      <ul>
        <li>your e-mail address, encrypted at rest;</li>
        <li>the wording and version of the consent you gave, and when you gave it;</li>
        <li>optionally, a short campaign name from the link you followed (for example a newsletter or a social network).</li>
      </ul>
      <p>
        Your IP address is not stored: to slow down abuse, only a keyed hash of it is kept with a count for the current
        hour. No tracking pixels are used, and the list is not sold or shared.
      </p>
      <p>
        <strong>Why:</strong> to send Crossdrive release notes, security fixes and occasional product updates
        {op.name ? <>, and invitations to try other tools from {op.name}</> : null}, as the box you ticked said.{" "}
        <strong>Legal basis:</strong> your consent, which you can withdraw at any time.{" "}
        <strong>Retention:</strong> until you unsubscribe. After that your address is removed and only an anonymised
        record (a keyed hash of the address and the dates) is kept, so you are not added again without fresh consent.
      </p>
      <p>
        <strong>Unsubscribe:</strong> use the unsubscribe link in any message, or contact the operator
        {op.contact ? <> at {op.contact}</> : <> (see above)</>} to have your address removed or to ask what is held about
        you.
      </p>
    </>
  );
}

export default function Privacy() {
  const op = operator();
  return (
    <article className="prose">
      <h1>Privacy policy</h1>

      <h2>Who runs this service</h2>
      <OperatorStatement op={op} />

      <h2>What Crossdrive does</h2>
      <p>
        Crossdrive lets an AI client that you have approved (for example Claude or ChatGPT) work with the cloud accounts
        and services you connect to this instance: files and mail, work tools, money services, social networks and
        messaging. It only acts when that client calls one of its tools on your behalf, and only on accounts the
        operator has connected on <Link href="/connect">/connect</Link>.
      </p>

      <h2>Data it accesses</h2>
      <ul>
        <li>
          <strong>Google Drive:</strong> file and folder names, metadata, contents and sharing settings, to list, search,
          read, create, move, copy, rename, share and trash files.
        </li>
        <li>
          <strong>Gmail:</strong> messages, threads, drafts, labels and attachments, and the send-as settings (addresses,
          display names, signatures), to search and read mail, create, change and discard drafts, create and apply
          labels and, only if you enable it for an account, send and forward mail.
        </li>
        <li>
          <strong>OneDrive and Outlook, Dropbox (beta):</strong> file and folder names, metadata and contents, for the
          same file operations; on Microsoft accounts, Outlook mail with the same rules as Gmail.
        </li>
        <li>
          <strong>Google Sheets and Docs:</strong> cell values and document text of Google Sheets and Docs, to read them
          and, when asked, add rows, update cells, append or replace text, create files from templates and convert files.
        </li>
        <li>
          <strong>Calendar (Google and, in beta, Outlook; only if you grant it for an account):</strong> calendars,
          events, attendees and free/busy times, to list events, find free slots, create and update events and respond to
          invitations. Events are never deleted.
        </li>
        <li>
          <strong>Contacts (Google and, in beta, Outlook; only if you grant it for an account):</strong> names, e-mail
          addresses, phone numbers, companies and job titles of saved contacts and, on Google, &quot;Other contacts&quot;
          (people the account has e-mailed), read only, to find people and suggest addresses for mail. Nothing is
          changed or stored.
        </li>
        <li>
          <strong>Mail settings (Gmail and, in beta, Outlook; only if you grant it for an account):</strong> Gmail
          filters and the out-of-office reply (its text, dates and audience), and on Outlook the categories, to list,
          create and remove filters, set or turn off the out-of-office reply and create categories when asked. Filters
          never forward mail; the audit log never keeps the reply text.
        </li>
        <li>
          <strong>Supabase organisations (beta):</strong> the organisation&apos;s projects, their database schemas,
          logs, advisors and the results of read-only queries; changes only at the level the operator sets.
        </li>
        <li>
          <strong>Your sign-in:</strong> the email address of the account you sign in with, to check that you are
          allowed to use this instance.
        </li>
      </ul>

      <h3 id="services">Work, money, social and messaging services (beta)</h3>
      <p>
        Each of these is connected under its own label with a credential the operator provides (a token, an API key or
        a sign-in with the platform). A new connection can only read. The operator can allow writes per label, either
        &quot;Ask me first&quot; (the AI client prepares a change and nothing reaches the platform until the operator
        approves it) or &quot;Can act directly&quot;.
      </p>
      {servicesByCategory()
        .filter((g) => g.category !== "Files & mail")
        .map((g) => (
          <section key={g.category}>
            <h4>{g.category}</h4>
            <p>Kind of data: {CATEGORY_DATA[g.category] ?? "the records of the service"}.</p>
            <ul>
              {g.services.map((s) => (
                <li key={s.id}>
                  <strong>{s.name}:</strong> reads: {s.levels.read} {hasWrites(s) ? <>When allowed: {s.levels.write}</> : <>Crossdrive has no write tools for it.</>}
                </li>
              ))}
            </ul>
          </section>
        ))}
      <p>
        Data is fetched from the platform when a request needs it and returned to the AI client that asked. Media for a
        post or message is passed to the platform as a link for the platform to fetch; Crossdrive does not download it.
        Crossdrive does not keep copies of files, messages or posts, except as listed below.
      </p>

      <h2>Data it stores</h2>
      <p>Everything below is kept in storage the operator controls (the store of this deployment), never by the authors of Crossdrive.</p>
      <ul>
        <li>
          Credentials for each connected account (OAuth refresh tokens, pasted tokens and API keys, and for a Telegram
          personal account its session), encrypted (AES-256-GCM), with the label, the level and non-secret settings such
          as a site address or Page id.
        </li>
        <li>
          <strong>The approval queue (outbox):</strong> a change prepared on an &quot;Ask me first&quot; label, including
          its text, waits encrypted (AES-256-GCM) until the operator approves or rejects it. Items expire after 7 days
          without a decision. Approved, rejected and expired items are removed; only the audit entry stays.
        </li>
        <li>
          <strong>Scheduled items:</strong> a post or message given a time (sendAt) is kept the same way, encrypted, until
          it is sent at that time or cancelled; scheduled items do not expire. One that missed its time waits 7 days for
          the operator, then is removed. A small row records when the timer last ran (a time only).
        </li>
        <li>
          <strong>Staged media:</strong> when a post sent to a platform that fetches media by link (Instagram, WhatsApp,
          Telegram, Facebook) uses a file from a connected Google Drive, a copy of that one file is made public, at a
          random unguessable link in the operator&apos;s Supabase Storage, only at the moment it is sent, so the platform
          can download it. Anyone holding that link can open the file until the copy is removed, 24 hours later (or at
          once if the send fails). Nothing is copied while a post is only previewed, queued or approved for later.
          LinkedIn, Bluesky and Mastodon posts upload Drive files straight to the platform instead. The audit log records the file id and size.
        </li>
        <li>
          <strong>WhatsApp inbox (only when the operator sets up its webhook):</strong> incoming message text, captions
          and replies and delivery statuses, encrypted, at most 500 of each per label and for 7 days; older rows are
          removed. Media is recorded as type and id only.
        </li>
        <li>
          An audit log of actions that change something: time, client, account label, service, action, ids, names and
          targets, and for mail the recipients and subject. File contents, mail and message bodies, post text and
          credentials are not logged.
        </li>
        <li>
          Visit counts for the public pages: per day and page, views, an estimate of unique visitors, the referring
          site&apos;s host and any utm_ campaign tags. No cookies, no IP addresses and no third-party scripts; visits
          sending Do Not Track or Global Privacy Control are never included in unique visitors. Details in{" "}
          <a href="https://github.com/vivek-gelp/crossdrive/blob/main/docs/stats.md">docs/stats.md</a>.
        </li>
      </ul>
      <p>Short-lived access tokens are cached in memory and expire within an hour.</p>

      <h2>Sharing</h2>
      <p>
        Data is not sold, rented or shared with anyone, and is not used for advertising. It goes only to the AI client
        the operator connected, at its request, and to the platform it belongs to (for example a post goes to the
        network it is published on). Crossdrive does not use any data to train or improve AI or machine-learning
        models. There are no analytics or tracking scripts on this site.
      </p>

      <h2>No permanent deletion</h2>
      <p>
        No tool of Crossdrive permanently deletes a file, message, post or record on any platform. Where a platform has
        a trash or archive, removing something moves it there, where it can be restored.
      </p>

      <h2>Google API Services: Limited Use</h2>
      <p>
        Crossdrive&apos;s use and transfer to any other app of information received from Google APIs will adhere to the{" "}
        <a href={USER_DATA_POLICY}>Google API Services User Data Policy</a>, including the Limited Use requirements.
      </p>
      <p>
        In particular, Google user data is used only to provide the file, mail and YouTube features you request through
        your AI client; it is not transferred to others except as needed to provide those features, to comply with law,
        or as part of a merger or acquisition; it is not used for advertising; it is not used to develop, improve or
        train generalised AI or machine-learning models; and no person reads it except with your explicit agreement, when
        needed for security purposes such as investigating abuse, or to comply with applicable law.
      </p>

      <h2>Revoking access</h2>
      <ul>
        <li>
          Use <strong>Disconnect</strong> on <Link href="/connect">/connect</Link> to remove an account: its stored
          credential is deleted, and revoked with the platform where the platform offers a revoke call.
        </li>
        <li>
          Remove the app on the platform&apos;s own page of apps with access, for example{" "}
          <a href="https://myaccount.google.com/permissions">Google</a>,{" "}
          <a href="https://account.live.com/consent/Manage">Microsoft</a>,{" "}
          <a href="https://www.dropbox.com/account/connected_apps">Dropbox</a>,{" "}
          <a href="https://www.facebook.com/settings/?tab=business_tools">Facebook and Instagram</a> or{" "}
          <a href="https://www.linkedin.com/psettings/permitted-services">LinkedIn</a>. For a token or API key, delete
          or rotate it where it was created (the connect form on /connect names the place). Either stops the stored
          credential from working.
        </li>
        <li>Remove the connector in your AI client to stop that client from calling Crossdrive.</li>
      </ul>

      <h2 id="data-deletion">Data deletion instructions</h2>
      <p>To have the data this instance holds about an account deleted:</p>
      <ol>
        <li>
          The operator signs in on <Link href="/connect">/connect</Link> and presses <strong>Disconnect</strong> on the
          account (or <strong>Disconnect everything</strong>). This deletes its stored credential, its per-account
          records such as the WhatsApp inbox, and revokes access where the platform allows it.
        </li>
        <li>Pending items of that account in the outbox are rejected on /outbox, or expire within 7 days, and are then removed.</li>
        <li>
          Audit log entries hold no content, only ids, names and targets; the operator deletes them on request. If you
          are a user of a connected platform and not the operator, contact the operator (above) and also remove the app
          on the platform&apos;s apps page, which takes effect at once.
        </li>
      </ol>

      {signupEnabled() && <NewsPrivacy op={op} />}

      <h2>Retention</h2>
      <p>
        Credentials are kept until the account is disconnected. Outbox items and WhatsApp inbox rows are kept for at
        most 7 days. Audit log entries are kept by the operator for as long as the instance runs, so that changes can be
        reviewed and undone; ask the operator to delete them.
      </p>
    </article>
  );
}
