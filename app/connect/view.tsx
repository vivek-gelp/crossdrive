import Link from "next/link";
import {
  accessWord,
  accountHealth,
  calendarOffer,
  contactsOffer,
  mailSettingsOffer,
  reconnectDays,
  dashboardSummary,
  groupAccounts,
  groupAccountsByCompany,
  type GroupBy,
  LABEL_PATTERN,
  LABEL_RULE,
  isCoreId,
  mailWord,
  serviceDef,
  servicesByCategory,
  serviceState,
  type ServiceDef,
  type ServiceId,
  type ServiceSetup,
  type Tone,
} from "@/lib/connect-dashboard";
import {
  adminNotConnected,
  availableLabelSuggestions,
  connectedMessage,
  describeConnectError,
  progressSteps,
  suggestLabelFor,
} from "@/lib/connect-ui";
import { MAX_FROM_NAME, MAX_SIGNATURE } from "@/lib/accounts";
import { GROUP_PATTERN, GROUP_RULE } from "@/lib/groups";
import { storageInfo } from "@/lib/storage-info";
import type { AdminDetails } from "@/lib/services/types";
import type { AccountStatus } from "@/lib/status";
import type { StoreKind } from "@/lib/store";

/*
 * Presentational parts of /connect: an overview, the menu of services, and the connected accounts grouped by service.
 * Plain semantic HTML on the shared classes in app/ui.css. Every mutating control is a POST form to /connect/action
 * carrying the per-session CSRF token; connecting is a GET to the provider's start route. Confirmation steps use
 * <details>, so they work on phones without JavaScript. Everything rendered from the query string goes through React's
 * text escaping. No tokens or secrets reach this file; e-mails and labels do.
 */

function Hidden({ csrf, action, label }: { csrf: string; action: string; label?: string }) {
  return (
    <>
      <input type="hidden" name="csrf" value={csrf} />
      <input type="hidden" name="action" value={action} />
      {label !== undefined && <input type="hidden" name="label" value={label} />}
    </>
  );
}

const TONE_MARK: Record<Tone, string> = { ok: "✓", warn: "!", err: "✕", neutral: "•" };

/** Status word with a shape marker, so the state is not carried by colour alone. */
function Status({ word, tone }: { word: string; tone: Tone }) {
  return (
    <span className={`status status-${tone}`}>
      <span className="status-mark" aria-hidden="true">
        {TONE_MARK[tone]}
      </span>
      {word}
    </span>
  );
}

export function Steps({ signedIn, connected }: { signedIn: boolean; connected: number }) {
  return (
    <ol className="steps" aria-label="Progress">
      {progressSteps(signedIn, connected).map((s, i) => (
        <li key={s.label} className={`step-${s.state}`}>
          <span className="step-n">{i + 1}</span> {s.label}
          {s.state === "done" && <span className="visually-hidden"> (done)</span>}
          {s.state === "next" && <span className="step-tag">next</span>}
        </li>
      ))}
    </ol>
  );
}

// ---- setting switches ----------------------------------------------------------

interface Choice {
  value: string;
  text: string;
  /** Gives the AI client more power than the option before it. */
  widens?: boolean;
  /** A short tag under the button text ("recommended"). */
  tag?: string;
}

/**
 * A row of submit buttons; the pressed one is the current value. Each button posts `value`, so no JavaScript is
 * needed. Options that widen access are drawn differently and say so to screen readers.
 */
function Switch({ csrf, action, label, legend, hint, current, choices }: { csrf: string; action: "mode" | "mail"; label: string; legend: string; hint: string; current: string; choices: Choice[] }) {
  const hintId = `${action}-hint-${label}`;
  return (
    <form method="post" action="/connect/action" className="setting">
      <Hidden csrf={csrf} action={action} label={label} />
      <fieldset aria-describedby={hintId}>
        <legend>{legend}</legend>
        <div className="seg">
          {choices.map((c) => {
            const on = c.value === current;
            return (
              <button key={c.value} type="submit" name="value" value={c.value} aria-pressed={on} className={`seg-btn${on ? " seg-on" : ""}${c.widens && !on ? " seg-widen" : ""}`}>
                {c.text}
                {c.tag && <span className="seg-tag">{c.tag}</span>}
                {c.widens && !on && <span className="visually-hidden"> (gives more access)</span>}
              </button>
            );
          })}
        </div>
        <p className="setting-hint" id={hintId}>
          {hint}
        </p>
      </fieldset>
    </form>
  );
}

const MODE_CHOICES: Choice[] = [
  { value: "read", text: "Read only" },
  { value: "write", text: "Read and edit", widens: true },
];

/** A Hostinger mailbox has no files: its mode says whether mail may be changed at all. */
const MAILBOX_CHOICES: Choice[] = [
  { value: "read", text: "Read only" },
  { value: "write", text: "Read and organise", widens: true },
];

const MAIL_CHOICES: Choice[] = [
  { value: "off", text: "Off" },
  { value: "draft", text: "Drafts only", widens: true },
  { value: "send", text: "Can send", widens: true },
];

const LEVEL_CHOICES: Choice[] = [
  { value: "read", text: "Read only" },
  { value: "write", text: "SQL writes", widens: true },
  { value: "manage", text: "Manage projects", widens: true },
];

/** Kit services: three levels. The suggested way to widen ("approve" for services that publish) carries a tag. */
function kitChoices(raiseTo: "approve" | "write" | undefined): Choice[] {
  return [
    { value: "read", text: "Read only" },
    { value: "approve", text: "Ask me first", widens: true, ...(raiseTo === "approve" ? { tag: "recommended" } : {}) },
    { value: "write", text: "Can act directly", widens: true },
  ];
}

/** The account card's line on how a label was connected, and so what it can see. */
function connectedWithText(how: NonNullable<AccountStatus["connectedWith"]>, name: string): string {
  if (how === "sign-in") return `Signed in with ${name}: sees only the pages picked on ${name}'s screen`;
  if (how === "personal") return "Personal access token: sees everything you can see in this workspace and acts as you";
  if (how === "integration") return "Integration secret: sees only the pages shared with the integration";
  return "Connected with a pasted secret or token";
}

function kitHint(svc: ServiceDef | undefined, mode: string): string {
  const levels = svc?.levels;
  if (mode === "write") {
    const warn = svc?.publishes ? ` Messages and posts go out without you seeing them first; "Ask me first" is recommended.` : "";
    return `Can act directly: ${levels?.write ?? ""}${warn} Nothing is ever deleted.`;
  }
  if (mode === "approve") return `Ask me first: ${levels?.approve ?? ""} Items you do not approve expire after 7 days. Nothing is ever deleted.`;
  return `Read only: ${levels?.read ?? ""} Nothing is ever deleted.`;
}

const LEVEL_HINT: Record<string, string> = {
  read: "Listings, read-only SQL, logs and advisors.",
  write: "Also runs SQL that changes data. SQL can still drop tables and delete rows.",
  manage: "Also creates, pauses and restores projects. Creating a project can cost money.",
};

function Disconnect({ csrf, a, what }: { csrf: string; a: AccountStatus; what: string }) {
  return (
    <details className="danger">
      <summary className="btn btn-danger">Disconnect…</summary>
      <form method="post" action="/connect/action" className="stack danger-body">
        <Hidden csrf={csrf} action="disconnect" label={a.label} />
        <p>
          Revokes Crossdrive&apos;s access and deletes the stored sign-in for <code>{a.label}</code>. {what}
        </p>
        <button type="submit" className="btn btn-danger btn-solid-danger">
          Disconnect {a.label}
        </button>
      </form>
    </details>
  );
}

function reconnectHref(a: AccountStatus, grant?: "calendar" | "contacts" | "mailsettings"): string {
  const path = a.provider === "google" ? "/connect/start" : isCoreId(a.provider) ? `/connect/${a.provider}/start` : serviceDef(a.provider).startPath;
  return `${path}?label=${encodeURIComponent(a.label)}&reconnect=1${grant ? `&${grant}=1` : ""}`;
}

function AdminFacts({ d }: { d: AdminDetails }) {
  return (
    <div className="acct-facts">
      <p className="setting-legend">{d.title}</p>
      {d.note && <p className="setting-hint">{d.note}</p>}
      <dl>
        {d.items.map((i) => (
          <div key={i.name}>
            <dt>{i.name}</dt>
            <dd>
              <code translate="no">{i.value}</code>
            </dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

/** The account's company (groups.ts): a free-text field the owner sets; no tool can change it. */
function GroupForm({ a, csrf, by }: { a: AccountStatus; csrf: string; by: GroupBy }) {
  const id = `group-${a.label}`;
  return (
    <form method="post" action="/connect/action" className="setting">
      <Hidden csrf={csrf} action="group" label={a.label} />
      {by === "company" && <input type="hidden" name="by" value="company" />}
      <label className="setting-legend" htmlFor={id}>
        Company
      </label>
      <div className="row">
        <input id={id} name="value" defaultValue={a.group ?? ""} placeholder="e.g. Acme" pattern={GROUP_PATTERN} maxLength={40} title={GROUP_RULE} aria-describedby={`${id}-hint`} />
        <button type="submit" className="btn">
          Save
        </button>
      </div>
      <p className="setting-hint" id={`${id}-hint`}>
        Groups this account with the others of the same company, here and for your AI client. Leave empty to remove it.
      </p>
    </form>
  );
}

/**
 * Kit services with options (ServiceDef.options): one checkbox per extra capability, saved together. Owner only; no
 * tool can change them. Off by default; the level still applies (read only refuses them all).
 */
function OptionsForm({ a, svc, csrf, by }: { a: AccountStatus; svc: ServiceDef; csrf: string; by: GroupBy }) {
  const on = new Set(a.options ?? []);
  const id = `options-${a.label}`;
  return (
    <form method="post" action="/connect/action" className="setting">
      <Hidden csrf={csrf} action="options" label={a.label} />
      {by === "company" && <input type="hidden" name="by" value="company" />}
      <fieldset aria-describedby={`${id}-hint`}>
        <legend>Extra abilities</legend>
        <ul className="stack options-list">
          {(svc.options ?? []).map((o) => (
            <li key={o.id}>
              <label>
                <input type="checkbox" name="option" value={o.id} defaultChecked={on.has(o.id)} /> <b>{o.title}</b>
              </label>
              <p className="setting-hint">
                {o.description}
                {o.permissions?.length ? ` Token permissions: ${o.permissions.join("; ")}.` : ""}
              </p>
            </li>
          ))}
        </ul>
        <p className="setting-hint" id={`${id}-hint`}>
          Off unless ticked. They add to the level above: on &quot;Ask me first&quot; each such call still waits for you on the Outbox page, and on
          &quot;Read only&quot; nothing changes. Nothing is ever deleted.
        </p>
        <button type="submit" className="btn">
          Save abilities
        </button>
      </fieldset>
    </form>
  );
}

/** Sender name and signature for outgoing mail (accounts.ts): owner-only settings; no tool can change them. */
function MailIdentityForm({ a, csrf, by, identity }: { a: AccountStatus; csrf: string; by: GroupBy; identity?: MailIdentity }) {
  const nameId = `from-name-${a.label}`;
  const sigId = `signature-${a.label}`;
  const google = a.provider === "google";
  const hostinger = a.provider === "hostinger";
  return (
    <>
      <form method="post" action="/connect/action" className="setting">
        <Hidden csrf={csrf} action="mail-from-name" label={a.label} />
        {by === "company" && <input type="hidden" name="by" value="company" />}
        <label className="setting-legend" htmlFor={nameId}>
          Sender name
        </label>
        <div className="row">
          <input id={nameId} name="value" defaultValue={identity?.fromName ?? ""} placeholder="e.g. Alex Doe" maxLength={MAX_FROM_NAME} aria-describedby={`${nameId}-hint`} />
          <button type="submit" className="btn">
            Save
          </button>
        </div>
        <p className="setting-hint" id={`${nameId}-hint`}>
          Shown as the From name on mail sent from {a.email}.{" "}
          {hostinger ? "Leave empty to send with the address alone." : `Leave empty to use the name ${google ? "set in Gmail" : "of the Microsoft account"}.`}
        </p>
      </form>
      <form method="post" action="/connect/action" className="setting">
        <Hidden csrf={csrf} action="mail-signature" label={a.label} />
        {by === "company" && <input type="hidden" name="by" value="company" />}
        <label className="setting-legend" htmlFor={sigId}>
          Signature
        </label>
        <textarea id={sigId} name="value" rows={4} defaultValue={identity?.signature ?? ""} maxLength={MAX_SIGNATURE} aria-describedby={`${sigId}-hint`} />
        <div className="row">
          <button type="submit" className="btn">
            Save
          </button>
        </div>
        <p className="setting-hint" id={`${sigId}-hint`}>
          Plain text or HTML, added below drafts, sent mail, replies and forwards unless the AI client passes signature=false.{" "}
          {google
            ? "Leave empty to use the signature set in Gmail."
            : hostinger
              ? "Hostinger's webmail signature is out of reach, so set it here."
              : "Outlook keeps its signature on your devices, out of reach, so set it here."}
        </p>
      </form>
    </>
  );
}

/**
 * One button that reconnects every Google account in a row (see src/lib/reconnect-all.ts): the optional grants are
 * ticked once here, and after each Google consent screen the browser goes straight on to the next account.
 */
export function ReconnectAll({ accounts }: { accounts: readonly AccountStatus[] }) {
  const google = accounts.filter((a) => a.provider === "google");
  if (google.length < 2) return null;
  return (
    <form method="get" action="/connect/start" className="card stack reconnect-all">
      <input type="hidden" name="all" value="1" />
      <p style={{ margin: 0 }}>
        <b>Reconnect all {google.length} Google accounts in one go.</b> Google shows one consent screen per account
        ({google.map((a) => a.label).join(", ")}); after each one you go straight on to the next. Grants an account
        already has are kept.
      </p>
      <label className="row" htmlFor="all-calendar">
        <input id="all-calendar" type="checkbox" name="calendar" value="1" /> Also grant Calendar on every account
      </label>
      <label className="row" htmlFor="all-contacts">
        <input id="all-contacts" type="checkbox" name="contacts" value="1" /> Also grant Contacts (read only) on every account
      </label>
      <label className="row" htmlFor="all-mailsettings">
        <input id="all-mailsettings" type="checkbox" name="mailsettings" value="1" /> Also grant Mail settings on every account
      </label>
      <div>
        <button type="submit" className="btn">
          Reconnect all Google accounts
        </button>
      </div>
    </form>
  );
}

function AccountCard({
  a,
  csrf,
  details,
  identity,
  by = "service",
  patLabels = [],
  signInReady = false,
}: {
  a: AccountStatus;
  csrf: string;
  details?: AdminDetails;
  identity?: MailIdentity;
  /** Services with a second way in (Notion): the server is set up for that sign-in. */
  signInReady?: boolean;
  by?: GroupBy;
  /** Supabase labels connected with an access token (offered as "use the same token as"). */
  patLabels?: string[];
}) {
  const health = accountHealth(a);
  const access = accessWord(a);
  const mail = mailWord(a);
  const supabase = a.provider === "supabase";
  const hostinger = a.provider === "hostinger";
  const kit = !isCoreId(a.provider);
  const svc = kit ? serviceDef(a.provider) : undefined;
  const mailSwitch = a.provider === "google" || hostinger || (a.provider === "microsoft" && a.mailGranted);
  const needsMailGrant = (a.provider === "google" || a.provider === "microsoft") && !a.mailGranted;
  const who = supabase
    ? a.organization
      ? `${a.organization.name} (${a.organization.slug})`
      : "Organisation unknown"
    : kit
      ? `${a.identity ?? a.email}${a.detail ? ` (${a.detail})` : ""}`
      : a.email;
  return (
    <article className="card acct" id={`account-${a.label}`} aria-labelledby={`acct-h-${a.label}`}>
      <header className="acct-head">
        <div className="acct-id">
          <h4 id={`acct-h-${a.label}`}>
            <code>{a.label}</code>
          </h4>
          <p className="acct-who">{who}</p>
          {supabase && a.email && <p className="acct-meta">Authorised by {a.email}</p>}
          {supabase && <p className="acct-meta">{a.supabaseAuth === "access-token" ? "Signed in with a personal access token" : "Signed in with OAuth"}</p>}
          {a.connectedWith && <p className="acct-meta">{connectedWithText(a.connectedWith, svc?.name ?? a.provider)}</p>}
        </div>
        <Status word={health.word} tone={health.tone} />
      </header>
      <ul className="tags" aria-label="What the AI client may do">
        {a.group && <li className="tag tag-neutral">Company: {a.group}</li>}
        <li className={`tag tag-${access.tone}`}>{access.word}</li>
        {mail && <li className={`tag tag-${mail.tone}`}>{mail.word}</li>}
        {a.calendarGranted && <li className="tag tag-ok">Calendar</li>}
        {a.contactsGranted && <li className="tag tag-ok">Contacts</li>}
        {a.mailSettingsGranted && <li className="tag tag-ok">Mail settings</li>}
        {kit &&
          (a.options ?? []).map((o) => (
            <li key={o} className="tag tag-warn">
              {svc?.options?.find((x) => x.id === o)?.title ?? o}
            </li>
          ))}
      </ul>
      {health.detail && (
        <p className="acct-problem">
          <b>What happened:</b> {health.detail}
        </p>
      )}
      {a.reconnectBy && health.tone === "ok" && (
        <p className="acct-meta">
          Reconnect by {a.reconnectBy.slice(0, 10)} (in {reconnectDays(a)} days): this sign-in cannot renew itself.
        </p>
      )}
      <p className="acct-meta">
        Connected {a.connectedAt.slice(0, 10)} ({a.ageDays === 0 ? "today" : a.ageDays === 1 ? "1 day ago" : `${a.ageDays} days ago`})
      </p>
      {details && <AdminFacts d={details} />}
      <div className="settings">
        {supabase ? (
          <Switch csrf={csrf} action="mode" label={a.label} legend="Level" current={a.mode} choices={LEVEL_CHOICES} hint={`${LEVEL_HINT[a.mode] ?? ""} No level can delete a project, branch, organisation or backup.`} />
        ) : kit && svc?.readOnly ? (
          <div className="setting">
            <p className="setting-legend">Level: read only</p>
            <p className="setting-hint">
              {svc.levels?.read ?? ""} Crossdrive has no write tools for {svc.name}, so nothing there can be changed.
            </p>
          </div>
        ) : kit ? (
          <Switch
            csrf={csrf}
            action="mode"
            label={a.label}
            legend="Level"
            current={a.mode === "write" ? "write" : a.mode === "approve" ? "approve" : "read"}
            choices={kitChoices(svc?.raiseTo)}
            hint={kitHint(svc, a.mode)}
          />
        ) : hostinger ? (
          <Switch
            csrf={csrf}
            action="mode"
            label={a.label}
            legend="Mailbox"
            current={a.mode === "read" ? "read" : "write"}
            choices={MAILBOX_CHOICES}
            hint={
              a.mode === "read"
                ? "The AI client can search and read mail but change nothing: no drafts, no sending, no moving."
                : "The AI client can also mark, move and trash mail; the Mail switch below decides drafts and sending. Nothing is ever deleted for good."
            }
          />
        ) : (
          <Switch
            csrf={csrf}
            action="mode"
            label={a.label}
            legend="Files"
            current={a.mode === "read" ? "read" : "write"}
            choices={MODE_CHOICES}
            hint={a.mode === "read" ? "The AI client can find and read files but change nothing." : "The AI client can also create, move, rename, share and trash files. Nothing is ever deleted for good."}
          />
        )}
        {kit && svc?.options?.length ? <OptionsForm a={a} svc={svc} csrf={csrf} by={by} /> : null}
        {mailSwitch && (
          <Switch
            csrf={csrf}
            action="mail"
            label={a.label}
            legend="Mail"
            current={a.mail}
            choices={MAIL_CHOICES}
            hint={
              a.mail === "send"
                ? "The AI client can send e-mail as this account without you seeing it first."
                : a.mail === "draft"
                  ? "The AI client can read mail and write drafts; you send them yourself."
                  : "Mail is hidden from the AI client."
            }
          />
        )}
        {mailSwitch && a.mail !== "off" && <MailIdentityForm a={a} csrf={csrf} by={by} identity={identity} />}
        <GroupForm a={a} csrf={csrf} by={by} />
      </div>
      <div className="acct-actions">
        {supabase ? (
          <>
            {a.supabaseAuth !== "access-token" && (
              <a className="btn" href={reconnectHref(a)}>
                Reconnect
              </a>
            )}
            <details className="danger reconnect" open={(a.supabaseAuth !== "access-token" && !a.token.ok) || undefined}>
              <summary className="btn">{a.supabaseAuth === "access-token" ? "Replace access token…" : "Use an access token…"}</summary>
              <div className="reconnect-body">
                <SupabaseTokenForm csrf={csrf} reconnectLabel={a.label} patLabels={patLabels.filter((l) => l !== a.label)} />
              </div>
            </details>
          </>
        ) : hostinger ? (
          <details className="danger reconnect" open={!a.token.ok || undefined}>
            <summary className="btn">Replace token…</summary>
            <div className="reconnect-body">
              <TokenForm s={secretFieldsOnly(serviceDef("hostinger"))} csrf={csrf} reconnectLabel={a.label} />
            </div>
          </details>
        ) : svc?.kind === "token" && svc.signIn && a.connectedWith === "sign-in" && signInReady ? (
          <>
            <a className="btn" href={`${svc.signIn.startPath}?label=${encodeURIComponent(a.label)}&reconnect=1`} title={a.detail ? `On ${svc.name}'s screen, pick ${a.detail} again` : undefined}>
              Reconnect
            </a>
            <details className="danger reconnect">
              <summary className="btn">Use a token instead…</summary>
              <div className="reconnect-body">
                <TokenForm s={svc} csrf={csrf} reconnectLabel={a.label} />
              </div>
            </details>
          </>
        ) : svc?.kind === "token" ? (
          <>
            <details className="danger reconnect" open={(a.connectedWith === "sign-in" && !a.token.ok) || undefined}>
              <summary className="btn">{a.connectedWith === "sign-in" ? "Use a token instead…" : "Replace token…"}</summary>
              <div className="reconnect-body">
                <TokenForm s={svc} csrf={csrf} reconnectLabel={a.label} />
              </div>
            </details>
            {svc.signIn && signInReady && (
              <a className="btn" href={`${svc.signIn.startPath}?label=${encodeURIComponent(a.label)}&reconnect=1`}>
                Sign in with {svc.name} instead
              </a>
            )}
          </>
        ) : (
          <>
            <a className="btn" href={reconnectHref(a)}>
              {needsMailGrant ? "Grant mail access" : "Reconnect"}
            </a>
            {calendarOffer(a) && (
              <a className="btn" href={reconnectHref(a, "calendar")}>
                Reconnect (grant Calendar)
              </a>
            )}
            {contactsOffer(a) && (
              <a className="btn" href={reconnectHref(a, "contacts")}>
                Reconnect (grant Contacts)
              </a>
            )}
            {mailSettingsOffer(a) && (
              <a className="btn" href={reconnectHref(a, "mailsettings")}>
                Reconnect (grant Mail settings)
              </a>
            )}
          </>
        )}
        <Disconnect
          csrf={csrf}
          a={a}
          what={
            supabase
              ? a.supabaseAuth === "access-token"
                ? "Projects are not touched. Supabase has no revoke call for access tokens: delete the token under Account, Access tokens once no other label uses it."
                : "Projects are not touched."
              : hostinger
                ? "Mail is not touched. Hostinger has no revoke call for a Mail API token: revoke it in Hostinger under Agentic Mail, API access."
                : kit
                ? a.connectedWith === "sign-in"
                  ? `Nothing in ${svc?.name ?? a.provider} is touched. The sign-in is ended at ${svc?.name ?? "the service"} where it allows that; you can also remove the connection in that workspace's settings.`
                  : `Nothing in ${svc?.name ?? a.provider} is touched. If ${svc?.name ?? "the service"} has no revoke call, also delete the token there.`
                : "Files and mail are not touched."
          }
        />
      </div>
    </article>
  );
}

// ---- services menu ---------------------------------------------------------------

function LabelField({ id, defaultValue, placeholder, list, autoFocus }: { id: string; defaultValue?: string; placeholder: string; list?: string; autoFocus?: boolean }) {
  return (
    <label className="field" htmlFor={id}>
      <span>Label</span>
      <input
        id={id}
        name="label"
        required
        pattern={LABEL_PATTERN}
        maxLength={24}
        placeholder={placeholder}
        defaultValue={defaultValue}
        list={list}
        title={LABEL_RULE}
        aria-describedby={`${id}-rule`}
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
        autoFocus={autoFocus}
      />
      <small id={`${id}-rule`}>{LABEL_RULE}</small>
    </label>
  );
}

/** A token form reduced to its secret fields: replacing a token keeps everything else the label was connected with. */
function secretFieldsOnly(s: ServiceDef): ServiceDef {
  return s.token ? { ...s, token: { ...s.token, fields: s.token.fields.filter((f) => f.secret) } } : s;
}

/** Connect form of a token service: pasted credentials, POSTed with the CSRF token; secrets are password inputs. */
function TokenForm({ s, csrf, reconnectLabel, primary }: { s: ServiceDef; csrf: string; reconnectLabel?: string; primary?: boolean }) {
  const t = s.token!;
  const fid = `${reconnectLabel ? `re-${reconnectLabel}` : "connect"}-${s.id}`;
  return (
    <form method="post" action={s.startPath} className="connect-form" autoComplete="off">
      <input type="hidden" name="csrf" value={csrf} />
      {reconnectLabel ? (
        <>
          <input type="hidden" name="label" value={reconnectLabel} />
          <input type="hidden" name="reconnect" value="1" />
        </>
      ) : (
        <LabelField id={`${fid}-label`} placeholder={s.id === "github" ? "code" : s.id === "hostinger" ? "hello" : s.id.slice(0, 12)} />
      )}
      {t.fields.map((f) => (
        <label key={f.name} className="field" htmlFor={`${fid}-${f.name}`}>
          <span>
            {f.label}
            {f.optional && <span className="optional"> (optional)</span>}
          </span>
          <input
            id={`${fid}-${f.name}`}
            name={f.name}
            type={f.secret ? "password" : (f.inputType ?? "text")}
            required={!f.optional}
            autoComplete="off"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            placeholder={f.placeholder}
            maxLength={4096}
          />
          {f.help && <small>{f.help}</small>}
        </label>
      ))}
      <details className="howto">
        <summary>Where do I get this?</summary>
        <ol className="howto-steps">
          {t.steps.map((st) => (
            <li key={st}>{st}</li>
          ))}
        </ol>
        <p>
          <a href={t.createUrl} rel="noopener noreferrer" target="_blank">
            Create it on {s.name}
          </a>{" "}
          · <a href={s.guide} rel="noopener">Setup guide</a>
        </p>
        <div className="perm-cols">
          <div>
            <p className="perm-h">For read only, grant</p>
            <ul>
              {t.readPermissions.map((x) => (
                <li key={x}>{x}</li>
              ))}
            </ul>
          </div>
          <div>
            <p className="perm-h">To allow writes, also grant</p>
            <ul>
              {t.writePermissions.map((x) => (
                <li key={x}>{x}</li>
              ))}
            </ul>
          </div>
        </div>
      </details>
      {(s.id === "google" || s.id === "microsoft") && (
        <label className="row" htmlFor={`${fid}-calendar`}>
          <input id={`${fid}-calendar`} type="checkbox" name="calendar" value="1" /> Also grant Calendar (events: read, create, update, respond)
        </label>
      )}
      {(s.id === "google" || s.id === "microsoft") && (
        <label className="row" htmlFor={`${fid}-contacts`}>
          <input id={`${fid}-contacts`} type="checkbox" name="contacts" value="1" /> Also grant Contacts (read only: find and resolve names to addresses)
        </label>
      )}
      {(s.id === "google" || s.id === "microsoft") && (
        <label className="row" htmlFor={`${fid}-mailsettings`}>
          <input id={`${fid}-mailsettings`} type="checkbox" name="mailsettings" value="1" /> Also grant Mail settings (filters on Gmail, auto-replies, Outlook categories; never forwarding)
        </label>
      )}
      <div className="connect-submit">
        <button type="submit" className={`btn${primary ? " btn-primary" : ""}`}>
          {reconnectLabel ? `Replace token for ${reconnectLabel}` : `Connect ${s.name}`}
        </button>
        <p className="service-note">
          Stored encrypted on this server only and never shown again. {reconnectLabel ? (s.id === "hostinger" ? "The mailbox and its settings stay as they are." : "The level stays as it is.") : s.startsAs}
        </p>
      </div>
    </form>
  );
}

/**
 * Supabase with a personal access token (POST /connect/supabase/token). One token reaches every organisation of its
 * Supabase user and is not ended when another organisation connects (OAuth keeps one authorisation per user, so each
 * new OAuth label ends the previous one). Paste it once; other labels can reuse it with "same token as".
 */
function SupabaseTokenForm({ csrf, reconnectLabel, patLabels, primary }: { csrf: string; reconnectLabel?: string; patLabels: string[]; primary?: boolean }) {
  const fid = `${reconnectLabel ? `re-${reconnectLabel}` : "connect"}-supabase-pat`;
  return (
    <form method="post" action="/connect/supabase/token" className="connect-form" autoComplete="off">
      <input type="hidden" name="csrf" value={csrf} />
      {reconnectLabel ? (
        <>
          <input type="hidden" name="label" value={reconnectLabel} />
          <input type="hidden" name="reconnect" value="1" />
        </>
      ) : (
        <>
          <LabelField id={`${fid}-label`} placeholder="db-main" />
          <label className="field" htmlFor={`${fid}-org`}>
            <span>Organisation slug</span>
            <input id={`${fid}-org`} name="org" pattern="[A-Za-z0-9_\-]{1,64}" maxLength={64} placeholder="from supabase.com/dashboard/org/…" autoCapitalize="none" autoCorrect="off" spellCheck={false} />
            <small>Binds the label to this organisation. Needed when the token reaches more than one (the error lists them).</small>
          </label>
        </>
      )}
      {patLabels.length > 0 && (
        <label className="field" htmlFor={`${fid}-same`}>
          <span>Use the token of</span>
          <select id={`${fid}-same`} name="sameAs" defaultValue={patLabels[0]}>
            {patLabels.map((l) => (
              <option key={l} value={l}>
                {l}
              </option>
            ))}
            <option value="">(paste a new token below)</option>
          </select>
          <small>A pasted token below wins over this choice.</small>
        </label>
      )}
      <label className="field" htmlFor={`${fid}-token`}>
        <span>Personal access token{patLabels.length > 0 && <span className="optional"> (optional)</span>}</span>
        <input
          id={`${fid}-token`}
          name="token"
          type="password"
          required={patLabels.length === 0}
          autoComplete="off"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          placeholder="sbp_…"
          maxLength={256}
        />
        <small>One token reaches all your organisations; each label is still bound to one.</small>
      </label>
      <details className="howto">
        <summary>Where do I get this?</summary>
        <ol className="howto-steps">
          <li>In the Supabase dashboard open your account menu, then Account preferences, Access tokens.</li>
          <li>Generate new token, name it Crossdrive, and pick an expiry you are happy to renew.</li>
          <li>Copy the sbp_… value and paste it here. Supabase shows it only once.</li>
        </ol>
      </details>
      <div className="connect-submit">
        <button type="submit" className={`btn${primary ? " btn-primary" : ""}`}>
          {reconnectLabel ? `Use access token for ${reconnectLabel}` : "Connect with access token"}
        </button>
        <p className="service-note">
          Stored encrypted on this server only and never shown again. {reconnectLabel ? "The level and organisation stay as they are." : "New organisations start read only."}
        </p>
      </div>
    </form>
  );
}

function RedirectForm({ s, primary, prefill, suggestions, submit, idPrefix }: { s: ServiceDef; primary: boolean; prefill: { label?: string; email?: string }; suggestions: string[]; submit?: string; idPrefix?: string }) {
  const fid = idPrefix ?? `connect-${s.id}`;
  const short = s.id === "google" ? "Google" : s.id === "microsoft" ? "Microsoft" : s.id === "dropbox" ? "Dropbox" : s.id === "supabase" ? "Supabase" : s.name;
  return (
    <form method="get" action={s.startPath} className="connect-form">
      <LabelField
        id={`${fid}-label`}
        defaultValue={s.id === "google" ? prefill.label : undefined}
        placeholder={s.id === "supabase" ? "db-main" : s.id === "google" ? (suggestions[0] ?? "work") : s.id === "dropbox" ? "files" : s.id === "microsoft" ? "office" : s.id.slice(0, 12)}
        list={s.id === "google" && suggestions.length > 0 ? "label-suggestions" : undefined}
      />
      {s.extra === "email" && (
        <label className="field" htmlFor={`${fid}-email`}>
          <span>
            E-mail <span className="optional">(optional)</span>
          </span>
          <input id={`${fid}-email`} name="email" type="email" maxLength={254} placeholder="alex@example.com" defaultValue={s.id === "google" ? prefill.email : undefined} />
          <small>Pre-selects this account on the sign-in screen.</small>
        </label>
      )}
      {s.extra === "target" && s.target && (
        <label className="field" htmlFor={`${fid}-target`}>
          <span>
            {s.target.label} <span className="optional">(optional)</span>
          </span>
          <input id={`${fid}-target`} name="target" pattern={s.target.pattern} maxLength={120} placeholder={s.target.placeholder} autoCapitalize="none" autoCorrect="off" spellCheck={false} />
          <small>{s.target.help}</small>
        </label>
      )}
      {s.extra === "org" && (
        <label className="field" htmlFor={`${fid}-org`}>
          <span>
            Organisation slug <span className="optional">(optional)</span>
          </span>
          <input id={`${fid}-org`} name="org" pattern="[A-Za-z0-9_\-]{1,64}" maxLength={64} placeholder="from supabase.com/dashboard/org/…" autoCapitalize="none" autoCorrect="off" spellCheck={false} />
          <small>Binds the label to this organisation. Needed when you can see more than one.</small>
        </label>
      )}
      {(s.id === "google" || s.id === "microsoft") && (
        <label className="row" htmlFor={`${fid}-calendar`}>
          <input id={`${fid}-calendar`} type="checkbox" name="calendar" value="1" /> Also grant Calendar (events: read, create, update, respond)
        </label>
      )}
      {(s.id === "google" || s.id === "microsoft") && (
        <label className="row" htmlFor={`${fid}-contacts`}>
          <input id={`${fid}-contacts`} type="checkbox" name="contacts" value="1" /> Also grant Contacts (read only: find and resolve names to addresses)
        </label>
      )}
      {(s.id === "google" || s.id === "microsoft") && (
        <label className="row" htmlFor={`${fid}-mailsettings`}>
          <input id={`${fid}-mailsettings`} type="checkbox" name="mailsettings" value="1" /> Also grant Mail settings (filters on Gmail, auto-replies, Outlook categories; never forwarding)
        </label>
      )}
      <div className="connect-submit">
        <button type="submit" className={`btn${primary ? " btn-primary" : ""}`}>
          {submit ?? `Connect ${short}`}
        </button>
        <p className="service-note">{s.startsAs}</p>
      </div>
    </form>
  );
}

function NeedsSetup({ s, setup }: { s: ServiceDef; setup: ServiceSetup }) {
  return (
    <div className="needs-setup">
      {setup.problem ? (
        <p>{setup.problem}</p>
      ) : (
        <p>
          This server is missing{" "}
          {setup.missing.map((m, i) => (
            <span key={m}>
              {i > 0 && (i === setup.missing.length - 1 ? " and " : ", ")}
              <code>{m}</code>
            </span>
          ))}
          . Set {setup.missing.length === 1 ? "it" : "them"} in the hosting settings and redeploy.
        </p>
      )}
      <p>
        <a href={s.guide} rel="noopener">
          Setup guide for {s.name}
        </a>
      </p>
    </div>
  );
}

/**
 * One service in the catalogue: name, blurb, Beta badge, state, and its connect form behind <details> (no JavaScript).
 * `open` keeps the form expanded (the first Google connection, a prefilled label).
 */
/** A service's warning: the first sentence always visible (the risk), the rest one click away. */
function ServiceWarning({ text }: { text: string }) {
  const cut = text.indexOf(". ");
  if (cut < 0) return <p className="service-warning notice notice-warn">{text}</p>;
  return (
    <div className="service-warning notice notice-warn">
      <p>
        <b>{text.slice(0, cut + 1)}</b>
      </p>
      <details>
        <summary>More about the risk</summary>
        <p>{text.slice(cut + 2)}</p>
      </details>
    </div>
  );
}

function ServiceCard({
  s,
  setup,
  count,
  primary,
  open,
  csrf,
  prefill,
  suggestions,
  patLabels = [],
}: {
  s: ServiceDef;
  setup: ServiceSetup;
  patLabels?: string[];
  count: number;
  primary: boolean;
  open: boolean;
  csrf: string;
  prefill: { label?: string; email?: string };
  suggestions: string[];
}) {
  // Supabase connects with an access token without any server setup; only its OAuth form needs the client id and secret.
  const usable = setup.ready || s.id === "supabase";
  const state = serviceState(usable ? { ...setup, ready: true } : setup, count);
  return (
    <article className={`card service${usable ? "" : " service-off"}${primary ? " service-primary" : ""}`} id={`service-${s.id}`} aria-labelledby={`connect-${s.id}-h`}>
      <header className="service-head">
        <h4 id={`connect-${s.id}-h`}>{s.name}</h4>
        {s.beta && <span className="badge">Beta</span>}
        <span className="service-count">
          <Status word={state.word} tone={state.tone} />
        </span>
      </header>
      <p className="service-gives">{s.gives}</p>
      {s.warning && <ServiceWarning text={s.warning} />}
      {!usable && setup.missing.length > 0 && (
        <p className="service-missing">
          Missing:{" "}
          {setup.missing.map((m, i) => (
            <span key={m}>
              {i > 0 && " "}
              <code>{m}</code>
            </span>
          ))}
        </p>
      )}
      {count > 0 && (
        <a className="btn btn-quiet" href={`/connect?open=${s.id}#group-${s.id}`}>
          Manage {count === 1 ? "the connected account" : `the ${count} connected accounts`}
        </a>
      )}
      <details className="service-connect" open={open || undefined}>
        <summary className="btn btn-quiet">{usable ? (count > 0 ? "Connect another…" : "Connect…") : "How to set up…"}</summary>
        <div className="service-body">
          {s.id === "supabase" ? (
            <>
              <h5>With a personal access token (recommended for several organisations)</h5>
              <SupabaseTokenForm csrf={csrf} patLabels={patLabels} />
              <h5>Or with OAuth (one organisation per Supabase user)</h5>
              <p className="service-note">
                Supabase keeps one OAuth authorisation per user: connecting a second organisation this way ends the first label&apos;s sign-in. Use an access token for more than one.
              </p>
              {setup.ready ? <RedirectForm s={s} primary={false} prefill={prefill} suggestions={suggestions} /> : <NeedsSetup s={s} setup={setup} />}
            </>
          ) : s.signIn && s.kind === "token" ? (
            setup.signIn?.ready ? (
              <>
                <h5>Sign in with {s.name} (any workspace you belong to)</h5>
                <p className="service-note">The label sees only the pages you pick on {s.name}&apos;s own screen. One label per workspace.</p>
                <RedirectForm s={{ ...s, startPath: s.signIn.startPath, extra: "none" }} primary prefill={prefill} suggestions={suggestions} submit={`Sign in with ${s.name}`} idPrefix={`connect-${s.id}-signin`} />
                <h5>Or paste an integration secret or personal access token</h5>
                <TokenForm s={s} csrf={csrf} />
              </>
            ) : (
              <>
                <TokenForm s={s} csrf={csrf} primary={primary} />
                <h5>Sign in with {s.name} (not set up on this server)</h5>
                <p className="service-note">
                  Lets you connect workspaces you belong to but do not own, without creating anything in them. Set up once per server: a public connection in {s.name} with the redirect URI ending in <code>{s.signIn.startPath.replace(/\/start$/, "/callback")}</code>.
                </p>
                <NeedsSetup s={s} setup={{ ready: false, missing: setup.signIn?.missing ?? [] }} />
              </>
            )
          ) : !setup.ready ? (
            <NeedsSetup s={s} setup={setup} />
          ) : s.kind === "token" ? (
            <TokenForm s={s} csrf={csrf} primary={primary} />
          ) : (
            <RedirectForm s={s} primary={primary} prefill={prefill} suggestions={suggestions} />
          )}
        </div>
      </details>
    </article>
  );
}

// ---- pages ---------------------------------------------------------------------

export function SignedOutView({ error, googleProblem }: { error: string | null; googleProblem: string | null }) {
  return (
    <main className="stack page-connect" aria-labelledby="page-h">
      <Steps signedIn={false} connected={0} />
      <header className="page-head">
        <h1 id="page-h">Connect a cloud account</h1>
        <p className="lede">Two steps, kept apart on purpose:</p>
        <ol className="stack plain-steps">
          <li>Sign in to manage this instance.</li>
          <li>Then connect each cloud account under a label. Signing in does not connect anything by itself.</li>
        </ol>
      </header>
      {error && (
        <p className="notice notice-err" role="alert">
          {describeConnectError(error)}
        </p>
      )}
      {googleProblem === null ? (
        <p>
          <a href="/connect/login" className="btn btn-primary">
            Step 1: Sign in with Google
          </a>
        </p>
      ) : (
        <p className="notice notice-err">
          {googleProblem} See <a href="/setup">/setup</a>.
        </p>
      )}
      <p className="page-links">
        <Link href="/">Home</Link> · <a href="/setup">Setup</a>
      </p>
    </main>
  );
}

export interface AdminViewProps {
  email: string;
  csrf: string;
  accounts: AccountStatus[];
  warnings: string[];
  /** Per service: is the server configured for it, and if not, which variables are missing. */
  setups: Record<ServiceId, ServiceSetup>;
  storage: StoreKind;
  version: string;
  mcpUrl: string;
  /** `connected=` from a provider callback. */
  connected: string | null;
  /** `notice=` from /connect/action. */
  notice: string | null;
  error: string | null;
  prefill: { label?: string; email?: string };
  /** Outbox items waiting for approval (or null when the count could not be read). */
  waiting: number | null;
  /** Owner-only setup facts per label (ServiceDef.adminDetails), e.g. a webhook URL and verify token. */
  details?: Record<string, AdminDetails>;
  /** How the connected accounts are grouped (`?by=`). */
  by?: GroupBy;
  /** `?open=`: a service id or account label whose account group starts open (Manage links, after card actions). */
  open?: string;
  /** Owner-set sender name and signature per mail label (never part of the status tool). */
  mailIdentity?: Record<string, MailIdentity>;
}

export interface MailIdentity {
  fromName?: string;
  signature?: string;
}

/** Plain links between the two groupings: works without JavaScript. */
export function GroupByToggle({ by, base }: { by: GroupBy; base: string }) {
  return (
    <p className="row chips" aria-label="Group by">
      <span className="muted">Group by:</span>
      {(["service", "company"] as const).map((v) =>
        v === by ? (
          <span key={v} className="chip" aria-current="page">
            {v}
          </span>
        ) : (
          <a key={v} className="chip" href={v === "service" ? base : `${base}?by=company`}>
            {v}
          </a>
        ),
      )}
    </p>
  );
}

function Overview({ p }: { p: AdminViewProps }) {
  const sum = dashboardSummary(p.accounts, p.setups, p.warnings);
  const store = storageInfo(p.storage);
  const storeTone: Tone = store.tone === "ok" ? "ok" : store.tone === "warn" ? "err" : "neutral";
  return (
    <section className="overview" aria-labelledby="overview-h">
      <h2 id="overview-h" className="visually-hidden">
        Overview
      </h2>
      <div className="tiles">
        {(p.waiting === null || p.waiting > 0 || p.accounts.some((a) => a.mode === "approve")) && (
          <a className={`tile tile-link${p.waiting ? " tile-wait" : ""}`} href="/outbox">
            <p className="tile-label">Waiting for you</p>
            <p className="tile-value">{p.waiting ?? "?"}</p>
            <p className="tile-note">
              {p.waiting === null ? "Could not read the outbox." : p.waiting === 0 ? "Nothing to approve." : p.waiting === 1 ? "1 item is waiting for your approval." : `${p.waiting} items are waiting for your approval.`}{" "}
              <span className="tile-cta">Open the outbox →</span>
            </p>
          </a>
        )}
        <Link className="tile tile-link" href="/upload">
          <p className="tile-label">Upload a file</p>
          <p className="tile-note">
            From this computer into a Drive, to attach to an e-mail from your chat. <span className="tile-cta">Open the upload page →</span>
          </p>
        </Link>
        <div className="tile tile-count">
          <p className="tile-label">Connected accounts</p>
          <p className="tile-value">{sum.total}</p>
          {sum.byService.length > 0 && (
            <ul className="tile-list">
              {sum.byService.map((b) => (
                <li key={b.id}>
                  <span>{b.name}</span> <b>{b.count}</b>
                </li>
              ))}
            </ul>
          )}
        </div>
        {sum.byCompany.length > 0 && (
          <div className="tile tile-count">
            <p className="tile-label">Companies</p>
            <p className="tile-value">{sum.byCompany.filter((c) => c.company !== "No company").length}</p>
            <ul className="tile-list">
              {sum.byCompany.map((c) => (
                <li key={c.company}>
                  <span>{c.company}</span> <b>{c.count}</b>
                </li>
              ))}
            </ul>
          </div>
        )}
        <div className="tile">
          <p className="tile-label">Health</p>
          <p className="tile-status">
            <Status word={sum.healthy ? "Everything works" : sum.attention.length === 1 ? "1 thing needs attention" : `${sum.attention.length} things need attention`} tone={sum.healthy ? "ok" : "warn"} />
          </p>
          <p className="tile-note">
            {sum.healthy
              ? sum.total === 0
                ? "Nothing is connected yet, so your AI client sees no accounts."
                : "Every connected account answered just now."
              : "Details are listed below."}
          </p>
        </div>
        <div className="tile">
          <p className="tile-label">Data is kept in</p>
          <p className="tile-status">
            <Status word={store.name} tone={storeTone} />
          </p>
          <p className="tile-note">
            {store.consequence}
            {store.guide && (
              <>
                {" "}
                <a href="/setup#storage">Storage options</a>
              </>
            )}
          </p>
        </div>
        <div className="tile">
          <p className="tile-label">Server</p>
          <p className="tile-value tile-value-sm">v{p.version}</p>
          <p className="tile-note">
            <a href="/setup">Setup checklist</a> · <a href="/health">Health</a>
          </p>
        </div>
      </div>
      {!sum.healthy && (
        <div className="notice notice-warn attention" role="status">
          <h3>Needs attention</h3>
          <ul>
            {sum.attention.map((t) => (
              <li key={t}>{t}</li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}

export function AdminView(p: AdminViewProps) {
  const { email, csrf, accounts } = p;
  const labels = accounts.map((a) => a.label);
  const suggestions = availableLabelSuggestions(labels);
  const meMissing = p.setups.google.ready && adminNotConnected(email, accounts);
  const meLabel = suggestLabelFor(email, labels);
  const none = accounts.length === 0;
  // With nothing connected the Google form is the only primary control, so it carries the admin's own account.
  const formEmail = p.prefill.email ?? (none && meMissing ? email : undefined);
  const formLabel = p.prefill.label ?? (none && meMissing ? meLabel : undefined);
  const justConnected = p.connected ? accounts.find((a) => a.label === p.connected) : undefined;
  // Right after a connect, the new account's group opens too, so its level and options are in view.
  const openGroup = p.open ?? justConnected?.label;
  const groups = groupAccounts(accounts, openGroup);
  const by: GroupBy = p.by ?? "service";
  const count = (id: ServiceId) => accounts.filter((a) => a.provider === id).length;
  const patLabels = accounts.filter((a) => a.provider === "supabase" && a.supabaseAuth === "access-token").map((a) => a.label);

  return (
    <main className="stack page-connect page-wide" aria-labelledby="page-h">
      <header className="page-head">
        <h1 id="page-h">Connections</h1>
        <p className="lede">
          Signed in as <b>{email}</b> to manage this instance.
        </p>
        <form method="post" action="/connect/logout" className="inline-form">
          <input type="hidden" name="csrf" value={csrf} />
          <button type="submit" className="btn">
            Sign out
          </button>
        </form>
      </header>

      {p.connected && (
        <section className="notice notice-ok stack" role="status">
          <p>
            <b>{connectedMessage(p.connected, justConnected)}</b>
          </p>
          {justConnected && (
            <p>
              <a href={`/connect?open=${justConnected.label}#account-${justConnected.label}`}>Set its level and options on its card →</a>
            </p>
          )}
          <p>Next: connect another account below, or add this URL to your AI client as a custom connector (remote MCP server):</p>
          <pre className="endpoint" aria-label="MCP endpoint URL" title="Click to select">
            <code>{p.mcpUrl}</code>
          </pre>
        </section>
      )}
      {p.notice && (
        <p className="notice notice-ok" role="status">
          {p.notice}
        </p>
      )}
      {p.error && (
        <p className="notice notice-err" role="alert">
          <b>Not connected.</b> {describeConnectError(p.error)}
        </p>
      )}

      {meMissing && (
        <section className="notice notice-info stack">
          <p>
            Signing in only opens this page: <b>{email}</b> is not connected yet.
          </p>
          {none ? (
            <p>The Google form below is filled in for it; check the label and press Connect Google.</p>
          ) : (
            <form method="get" action="/connect/start" className="row">
              <input type="hidden" name="email" value={email} />
              <label className="row" htmlFor="me-label">
                Connect {email} as
              </label>
              <input
                id="me-label"
                className="input-label"
                name="label"
                required
                pattern={LABEL_PATTERN}
                maxLength={24}
                defaultValue={meLabel}
                title={LABEL_RULE}
                autoCapitalize="none"
                autoCorrect="off"
                aria-label="Label"
              />
              <button type="submit" className="btn btn-primary">
                Connect
              </button>
            </form>
          )}
        </section>
      )}

      <Overview p={p} />

      <section className="stack" id="add" aria-labelledby="services-h">
        <div className="section-head">
          <h2 id="services-h">{none ? "Connect your first account" : "Connect a service"}</h2>
          <p className="section-sub">
            Give each account a short <b>label</b> such as <code>work</code> or <code>personal</code>; your AI client then addresses it as <code>work:/Folder</code>. You can connect
            several accounts of the same service under different labels.
          </p>
        </div>
        <datalist id="label-suggestions">
          {suggestions.map((s) => (
            <option key={s} value={s} />
          ))}
        </datalist>
        {suggestions.length > 0 && p.setups.google.ready && (
          <p className="row chips">
            <span className="muted">Label ideas:</span>
            {suggestions.map((s) => (
              <a key={s} className="chip" href={`/connect?label=${s}${formEmail ? `&email=${encodeURIComponent(formEmail)}` : ""}#service-google`}>
                {s}
              </a>
            ))}
          </p>
        )}
        {servicesByCategory().map((g) => (
          <section key={g.category} className="svc-cat" aria-labelledby={`cat-${g.category.replace(/\W+/g, "-")}`}>
            <h3 id={`cat-${g.category.replace(/\W+/g, "-")}`} className="svc-cat-h">
              {g.category}
            </h3>
            <div className="services">
              {g.services.map((s) => (
                <ServiceCard
                  key={s.id}
                  s={s}
                  setup={p.setups[s.id] ?? { ready: false, missing: [] }}
                  count={count(s.id)}
                  primary={s.id === "google" && none}
                  open={s.id === "google" && (none || formLabel !== undefined || formEmail !== undefined)}
                  csrf={csrf}
                  prefill={{ label: formLabel, email: formEmail }}
                  suggestions={suggestions}
                  patLabels={patLabels}
                />
              ))}
            </div>
          </section>
        ))}
      </section>

      <section className="stack" id="accounts" aria-labelledby="accounts-h">
        <div className="section-head">
          <h2 id="accounts-h">Connected accounts</h2>
          <p className="section-sub">
            Changes apply at once. Options marked with a dashed amber border give the AI client more power.
          </p>
        </div>
        {!none && <GroupByToggle by={by} base="/connect" />}
        <ReconnectAll accounts={accounts} />
        {none ? (
          <p className="empty">None yet. Connect one above.</p>
        ) : by === "company" ? (
          groupAccountsByCompany(accounts, openGroup).map((g) => (
            <details key={`company-${g.key}`} className="acct-group" open={g.open || undefined}>
              <summary>
                <h3 id={`company-${g.key.replace(/\W+/g, "-") || "none"}`}>
                  {g.company} <span className="group-count">{g.accounts.length}</span>
                  {g.attention && <Status word="Needs attention" tone="warn" />}
                  <span className="group-toggle" aria-hidden="true" />
                </h3>
              </summary>
              <div className="acct-grid">
                {g.accounts.map((a) => (
                  <AccountCard key={a.label} a={a} csrf={csrf} details={p.details?.[a.label]} identity={p.mailIdentity?.[a.label]} by={by} patLabels={patLabels} signInReady={p.setups[a.provider]?.signIn?.ready} />
                ))}
              </div>
            </details>
          ))
        ) : (
          groups.map((g) => (
            <details key={g.service.id} className="acct-group" open={g.open || undefined}>
              <summary>
                <h3 id={`group-${g.service.id}`}>
                  {g.service.name} <span className="group-count">{g.accounts.length}</span>
                  {g.attention && <Status word="Needs attention" tone="warn" />}
                  <span className="group-toggle" aria-hidden="true" />
                </h3>
              </summary>
              <div className="acct-grid">
                {g.accounts.map((a) => (
                  <AccountCard key={a.label} a={a} csrf={csrf} details={p.details?.[a.label]} identity={p.mailIdentity?.[a.label]} patLabels={patLabels} signInReady={p.setups[a.provider]?.signIn?.ready} />
                ))}
              </div>
            </details>
          ))
        )}
      </section>

      {!none && (
        <section className="card stack" aria-labelledby="client-h">
          <h2 id="client-h">Add Crossdrive to your AI client</h2>
          <p className="muted">Add this URL as a custom connector (remote MCP server). The client asks you to sign in and approve it.</p>
          <pre className="endpoint" aria-label="MCP endpoint URL" title="Click to select">
            <code>{p.mcpUrl}</code>
          </pre>
        </section>
      )}

      {!none && (
        <section className="card card-danger stack" aria-labelledby="kill-h">
          <h2 id="kill-h">Disconnect everything</h2>
          <p className="muted">
            Kill switch: revokes every connected account&apos;s access and deletes all stored sign-ins. AI clients keep their Crossdrive login but see no accounts; to sign
            them out as well, rotate CROSSDRIVE_JWT_SECRET and redeploy.
          </p>
          <details className="danger">
            <summary className="btn btn-danger">Disconnect everything…</summary>
            <form method="post" action="/connect/action" className="stack danger-body">
              <Hidden csrf={csrf} action="disconnect-all" />
              <label className="row">
                <input type="checkbox" name="confirm" value="yes" required /> Yes, disconnect all {accounts.length} account(s)
              </label>
              <button type="submit" className="btn btn-danger btn-solid-danger">
                Disconnect everything
              </button>
            </form>
          </details>
        </section>
      )}

      <p className="page-links">
        <Link href="/">Home</Link> · <a href="/setup">Setup</a> · <a href="/health">Health</a>
      </p>
    </main>
  );
}
