import Link from "next/link";
import { byCompany } from "@/lib/groups";
import type { PendingView } from "@/lib/services/outbox";
import type { MailScheduleView } from "@/lib/mail-schedule";
import type { SchedulerHealth } from "@/lib/services/schedule";
import { GroupByToggle } from "../connect/view";

/*
 * Markup of /outbox: what the AI client prepared on accounts set to "Ask me first", grouped by account, with the full
 * preview of what would be sent. Everything from an item is rendered as text through React's escaping: no HTML is
 * rendered, no image is embedded and no URL is fetched (media URLs are shown as text). Approve and Reject are POST
 * forms to /outbox/action with the per-session CSRF token; no JavaScript, no dialogs.
 */

export interface OutboxRow {
  view: PendingView;
  /** The tool's title and the service's name, from the registry. */
  toolTitle: string;
  serviceName: string;
}

export interface OutboxProps {
  csrf: string;
  rows: OutboxRow[];
  notice: string | null;
  error: string | null;
  /** Could not read the outbox at all. */
  loadError?: string;
  now?: Date;
  /** `?by=`: "service" lists accounts A-Z; "company" puts them under the company the owner gave each label on /connect. */
  by?: "service" | "company";
  /** Company per label (Account.group), for by=company. */
  groupOf?: Record<string, string>;
  /** Scheduled sending: the timer's state (a banner when it has stalled). */
  scheduler?: SchedulerHealth;
  /** Scheduled mail (drafts with a send time), from mail-schedule.ts. */
  mail?: MailScheduleView[];
}

const MAIL_STATE: Record<MailScheduleView["state"], string> = {
  scheduled: "Goes out at",
  missed: "Missed its time, not sent",
  failed: "Not sent",
  unknown: "May have been sent",
  gone: "Draft no longer there, not sent",
};

function MailItems({ items, csrf, now }: { items: MailScheduleView[]; csrf: string; now: Date }) {
  return (
    <section className="stack ob-group" aria-labelledby="ob-mail">
      <div className="ob-group-head">
        <h2 id="ob-mail">
          Scheduled mail <span className="group-count">{items.length}</span>
        </h2>
      </div>
      <p className="muted">Drafts your AI client scheduled with a send time. Each is a real draft in the mailbox: edit it there, or remove the schedule here (the draft stays). Mail mode and allowed recipients are checked again when it goes out.</p>
      <div className="ob-list">
        {items.map((m) => (
          <article key={m.scheduleId} className="card ob-item">
            <p className={`ob-when ob-when-${m.state}`}>
              <b>{m.account}</b> · {MAIL_STATE[m.state]} <time dateTime={m.sendAt}>{when(m.sendAt)}</time>
              {m.state === "scheduled" && Date.parse(m.sendAt) > now.getTime() ? <> ({until(m.sendAt, now)})</> : null} · {m.recipients === 1 ? "1 recipient" : `${m.recipients} recipients`}
              {m.mergeId ? <> · mail merge</> : null}
            </p>
            {m.why && <p className="muted">{m.why}</p>}
            <form method="post" action="/outbox/action" className="ob-actions">
              <Hidden csrf={csrf} action="mail-cancel" label={m.account} id={m.scheduleId} />
              {m.webLink && (
                <a href={m.webLink} target="_blank" rel="noreferrer">
                  Open drafts
                </a>
              )}{" "}
              <button type="submit" className="btn">
                {m.state === "scheduled" ? "Cancel schedule" : "Dismiss"}
              </button>
            </form>
          </article>
        ))}
      </div>
    </section>
  );
}

function AccountItems({ label, items, csrf, now, sub }: { label: string; items: OutboxRow[]; csrf: string; now: Date; sub: boolean }) {
  const H = sub ? "h3" : "h2";
  return (
    <section className="stack ob-group" aria-labelledby={`ob-g-${label}`}>
      <div className="ob-group-head">
        <H id={`ob-g-${label}`}>
          <code>{label}</code> <span className="muted">{items[0]!.serviceName}</span> <span className="group-count">{items.length}</span>
        </H>
        {items.length > 1 && (
          <details className="danger">
            <summary className="btn btn-danger">Reject all for {label}…</summary>
            <form method="post" action="/outbox/action" className="stack danger-body">
              <Hidden csrf={csrf} action="reject-all" label={label} />
              <p>Drops all {items.length} items waiting for {label}. Nothing is sent.</p>
              <button type="submit" className="btn btn-danger btn-solid-danger">
                Reject all {items.length}
              </button>
            </form>
          </details>
        )}
      </div>
      <div className="ob-list">
        {items.map((r) => (
          <Item key={r.view.id} row={r} csrf={csrf} now={now} />
        ))}
      </div>
    </section>
  );
}

const when = (iso: string) => `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;

function ago(iso: string, now: Date): string {
  const min = Math.max(0, Math.round((now.getTime() - Date.parse(iso)) / 60_000));
  if (min < 1) return "just now";
  if (min < 60) return `${min} min ago`;
  const h = Math.round(min / 60);
  if (h < 48) return `${h} h ago`;
  return `${Math.round(h / 24)} days ago`;
}

function until(iso: string, now: Date): string {
  const h = Math.max(0, Math.round((Date.parse(iso) - now.getTime()) / 3_600_000));
  return h < 48 ? `in ${h} h` : `in ${Math.round(h / 24)} days`;
}

/** "photoUrl" -> "Photo url" */
export function argLabel(key: string): string {
  const words = key.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function ArgValue({ name, value }: { name: string; value: unknown }) {
  if (typeof value === "string") {
    const long = value.length > 80 || value.includes("\n");
    if (/url$/i.test(name) || /^https?:\/\//.test(value)) {
      return (
        <code className="ob-url" translate="no">
          {value}
        </code>
      );
    }
    return long ? <pre className="ob-text">{value}</pre> : <span className="ob-short">{value}</span>;
  }
  if (typeof value === "boolean") return <span className="ob-short">{value ? "yes" : "no"}</span>;
  if (typeof value === "number") return <span className="ob-short">{String(value)}</span>;
  return <pre className="ob-text">{JSON.stringify(value, null, 2)}</pre>;
}

function Hidden({ csrf, action, label, id }: { csrf: string; action: string; label: string; id?: string }) {
  return (
    <>
      <input type="hidden" name="csrf" value={csrf} />
      <input type="hidden" name="action" value={action} />
      <input type="hidden" name="label" value={label} />
      {id && <input type="hidden" name="id" value={id} />}
    </>
  );
}

/** The planned time in UTC, the offset it was given with, and what happens next. */
function SendTime({ it, state, now }: { it: PendingView["item"]; state: PendingView["state"]; now: Date }) {
  const at = it.sendAt!;
  const offset = it.sendAtGiven && !it.sendAtGiven.endsWith("Z") ? it.sendAtGiven.slice(-6) : null;
  const left = Date.parse(at) - now.getTime();
  const rel = left > 0 ? (left < 3_600_000 ? `in ${Math.max(1, Math.round(left / 60_000))} min` : until(at, now)) : `${ago(at, now)}`;
  return (
    <p className={`ob-when ob-when-${state}`}>
      <b>{state === "missed" ? "Was planned for" : state === "scheduled" ? "Goes out at" : "To go out at"}</b> <time dateTime={at}>{when(at)}</time> ({rel})
      {offset && (
        <>
          {" "}
          · given as <code>{it.sendAtGiven}</code> (offset {offset})
        </>
      )}
      {state === "pending" && <> · approving does not send it now; it is sent at this time</>}
      {state === "missed" && it.missedWhy && <> · {it.missedWhy}</>}
    </p>
  );
}

function Item({ row, csrf, now }: { row: OutboxRow; csrf: string; now: Date }) {
  const { view } = row;
  const it = view.item;
  const args = Object.entries(it.args).filter(([, v]) => v !== undefined);
  const warning = typeof it.details?.warning === "string" ? it.details.warning : undefined;
  return (
    <article className="card ob-item" id={`item-${it.id}`} aria-labelledby={`ob-h-${it.id}`}>
      <header className="ob-head">
        <h3 id={`ob-h-${it.id}`}>{row.toolTitle}</h3>
        {view.state === "scheduled" ? (
          <span className="status status-ok">
            <span className="status-mark" aria-hidden="true">
              ◷
            </span>
            Scheduled
          </span>
        ) : view.state === "missed" ? (
          <span className="status status-err">
            <span className="status-mark" aria-hidden="true">
              ✕
            </span>
            Missed its time, not sent
          </span>
        ) : view.state === "unknown" ? (
          <span className="status status-err">
            <span className="status-mark" aria-hidden="true">
              ?
            </span>
            May have been sent
          </span>
        ) : view.state === "failed" ? (
          <span className="status status-err">
            <span className="status-mark" aria-hidden="true">
              ✕
            </span>
            Failed, not sent
          </span>
        ) : (
          <span className="status status-warn">
            <span className="status-mark" aria-hidden="true">
              !
            </span>
            Waiting for you
          </span>
        )}
      </header>
      <p className="ob-summary">{it.summary}</p>
      {it.sendAt && <SendTime it={it} state={view.state} now={now} />}
      {warning && <p className="notice notice-warn">{warning}</p>}
      {view.state === "unknown" && (
        <div className="notice notice-err ob-unknown" role="alert">
          <p>
            <b>Check {row.serviceName} before you retry.</b> The last try reached {row.serviceName}, but Crossdrive did not get a clear answer, so this may already have been sent. Sending again could send it twice.
          </p>
        </div>
      )}
      {it.error && (
        <p className="acct-problem" role="status">
          <b>Last try{it.triedAt ? ` (${when(it.triedAt)})` : ""}:</b> {it.error}
        </p>
      )}
      <dl className="ob-args" aria-label="What will be sent">
        {args.map(([k, v]) => (
          <div key={k} className="ob-arg">
            <dt>{argLabel(k)}</dt>
            <dd>
              <ArgValue name={k} value={v} />
            </dd>
          </div>
        ))}
      </dl>
      <p className="ob-meta">
        Requested by <b>{it.requestedBy}</b>
        {it.client && it.client !== it.requestedBy ? <> (client {it.client})</> : null} · {ago(it.createdAt, now)} ({when(it.createdAt)})
        {view.state === "scheduled" ? (
          <>
            {" "}
            · approved by <b>{it.approvedBy ?? it.requestedBy}</b>
          </>
        ) : (
          <> · expires {until(it.expiresAt, now)}</>
        )}{" "}
        · <code>{it.tool}</code>
      </p>
      <div className="ob-actions">
        {view.state === "scheduled" ? null : view.state === "missed" ? (
          <form method="post" action="/outbox/action">
            <Hidden csrf={csrf} action="send-now" label={it.label} id={it.id} />
            <button type="submit" className="btn btn-primary">
              Send now
            </button>
          </form>
        ) : view.state === "unknown" ? (
          <details className="danger">
            <summary className="btn">Send again anyway…</summary>
            <form method="post" action="/outbox/action" className="stack danger-body">
              <Hidden csrf={csrf} action="approve" label={it.label} id={it.id} />
              <input type="hidden" name="confirm" value="unknown" />
              <p>Only if you checked {row.serviceName} and it was not sent. If it was, reject this item instead.</p>
              <button type="submit" className="btn btn-danger btn-solid-danger">
                I checked: send it again
              </button>
            </form>
          </details>
        ) : (
          <form method="post" action="/outbox/action">
            <Hidden csrf={csrf} action="approve" label={it.label} id={it.id} />
            <button type="submit" className="btn btn-primary">
              {view.state === "failed" ? (it.sendAt ? "Try again: send now" : "Try again: approve and send") : it.sendAt ? `Approve for ${when(it.sendAt)}` : "Approve and send"}
            </button>
          </form>
        )}
        <form method="post" action="/outbox/action">
          <Hidden csrf={csrf} action="reject" label={it.label} id={it.id} />
          <button type="submit" className="btn">
            {it.sendAt ? "Cancel" : "Reject"}
          </button>
        </form>
      </div>
    </article>
  );
}

export function OutboxSignedOut() {
  return (
    <main className="stack" aria-labelledby="page-h">
      <h1 id="page-h">Outbox</h1>
      <p>This page is for the owner of this Crossdrive. Sign in with an allowed Google account to approve what your AI client prepared.</p>
      <p>
        <a className="btn btn-primary" href="/connect/login?next=/outbox">
          Sign in
        </a>
      </p>
    </main>
  );
}

export function OutboxView({ csrf, rows: all, notice, error, loadError, now = new Date(), by = "service", groupOf = {}, scheduler, mail = [] }: OutboxProps) {
  const scheduled = all.filter((r) => r.view.state === "scheduled").sort((a, b) => (a.view.sendAt ?? "").localeCompare(b.view.sendAt ?? ""));
  const rows = all.filter((r) => r.view.state !== "scheduled");
  const unknown = rows.filter((r) => r.view.state === "unknown").length;
  const missed = rows.filter((r) => r.view.state === "missed").length;
  const groups = new Map<string, OutboxRow[]>();
  for (const r of rows) groups.set(r.view.label, [...(groups.get(r.view.label) ?? []), r]);
  const labels = [...groups.keys()].sort((a, b) => a.localeCompare(b));
  return (
    <main className="stack page-wide page-outbox" aria-labelledby="page-h">
      <header className="page-head">
        <h1 id="page-h">Outbox</h1>
        <p className="lede">
          What your AI client prepared on accounts set to <b>Ask me first</b>, and posts scheduled for a set time. Nothing here has been sent{unknown > 0 ? ", except possibly the items marked May have been sent" : ""}. Approve sends it as shown (or, for an item with a time, approves it for that time); reject drops it.
        </p>
      </header>
      {scheduler?.state === "stalled" && (
        <div className="notice notice-err attention" role="alert">
          <p>
            <b>The scheduling timer has stopped.</b> {scheduler.scheduled === 1 ? "1 item is" : `${scheduler.scheduled} items are`} scheduled, but the dispatcher has not run
            {scheduler.lastTickAt ? ` since ${when(scheduler.lastTickAt)} (${ago(scheduler.lastTickAt, now)})` : " yet"}. Nothing goes out until it runs again.
          </p>
          <p>
            Check the timer that calls <code>/api/cron/dispatch</code> (n8n, Supabase pg_cron or crontab; see <a href="/setup#scheduling">Setup</a>). Items more than a few hours late are not sent; they show here as missed.
          </p>
        </div>
      )}
      {missed > 0 && (
        <p className="notice notice-warn" role="status">
          <b>{missed === 1 ? "1 item" : `${missed} items`} missed {missed === 1 ? "its" : "their"} time</b> and {missed === 1 ? "was" : "were"} not sent. Send now or cancel below.
        </p>
      )}
      {unknown > 0 && (
        <p className="notice notice-err" role="alert">
          <b>
            {unknown === 1 ? "1 item" : `${unknown} items`} may have been sent already.
          </b>{" "}
          The service accepted the request but Crossdrive got no clear answer. Check the service, then reject or send again below.
        </p>
      )}
      {notice && (
        <p className="notice notice-ok" role="status">
          {notice}
        </p>
      )}
      {error && (
        <p className="notice notice-err" role="alert">
          {error}
        </p>
      )}
      {loadError && (
        <div className="notice notice-err">
          <p>Could not read the outbox: {loadError}</p>
          <p>Check /health for the store status, then reload this page.</p>
        </div>
      )}
      {!loadError && rows.length === 0 && (
        <section className="card stack">
          <h2>Nothing is waiting for you</h2>
          <p className="muted">
            When an account is set to Ask me first on <Link href="/connect">Connections</Link>, the messages and changes your AI client prepares appear here until you approve or reject them. Items expire after 7 days; scheduled items wait for their time.
          </p>
        </section>
      )}
      {rows.length > 0 && <GroupByToggle by={by} base="/outbox" />}
      {by === "company"
        ? byCompany(labels.map((label) => ({ label, ...(groupOf[label] ? { group: groupOf[label] } : {}) }))).map((g) => (
            <section key={`c-${g.company ?? ""}`} className="stack" aria-labelledby={`ob-c-${(g.company ?? "none").replace(/\W+/g, "-")}`}>
              <h2 id={`ob-c-${(g.company ?? "none").replace(/\W+/g, "-")}`}>{g.company ?? "No company"}</h2>
              {g.accounts.map((a) => (
                <AccountItems key={a.label} label={a.label} items={groups.get(a.label)!} csrf={csrf} now={now} sub />
              ))}
            </section>
          ))
        : labels.map((label) => <AccountItems key={label} label={label} items={groups.get(label)!} csrf={csrf} now={now} sub={false} />)}
      {scheduled.length > 0 && (
        <section className="stack ob-group" aria-labelledby="ob-scheduled">
          <div className="ob-group-head">
            <h2 id="ob-scheduled">
              Scheduled <span className="group-count">{scheduled.length}</span>
            </h2>
          </div>
          <p className="muted">Approved and waiting for their time, earliest first. Each goes out on the first timer tick at or after its time. Cancel stops it; nothing is sent.</p>
          <div className="ob-list">
            {scheduled.map((r) => (
              <Item key={r.view.id} row={r} csrf={csrf} now={now} />
            ))}
          </div>
        </section>
      )}
      {mail.length > 0 && <MailItems items={mail} csrf={csrf} now={now} />}
      <p className="page-links">
        <Link href="/connect">Connections</Link> · <a href="/health">Health</a>
      </p>
    </main>
  );
}
