import { docsUrl } from "./brand";
import { env, envName, googleClientProblem, type EnvSource } from "./config";
import { byCompany } from "./groups";
import { SERVICES as KIT_SERVICES } from "./services/index";
import { SERVICE_CATEGORIES, type ConnectGuide, type ServiceCategory, type ServiceDef as KitServiceDef, type TokenField } from "./services/types";
import type { AccountStatus } from "./status";

/**
 * View model for /connect: the catalogue of services that can be connected (the five core providers, then every
 * service of the kit's registry, src/lib/services/index.ts), whether the server is set up for each, plain status
 * words for every account and the summary at the top of the page. Pure (env passed in), so it is unit-tested
 * directly. A kit service appears here by being in the registry; nothing in this file or the view names it.
 */

export type ServiceId = AccountStatus["provider"];
export type Tone = "ok" | "warn" | "err" | "neutral";
export { SERVICE_CATEGORIES, type ServiceCategory };

/** A token service's connect form, as the view renders it (no regexes, no functions). */
export interface TokenForm extends ConnectGuide {
  fields: Pick<TokenField, "name" | "label" | "secret" | "placeholder" | "help" | "optional" | "inputType">[];
}

export interface ServiceDef {
  id: ServiceId;
  name: string;
  /** One line: what connecting it gives the AI client. */
  gives: string;
  beta: boolean;
  category: ServiceCategory;
  /**
   * "redirect": a GET to startPath opens the provider's consent (core providers and oauth kit services).
   * "token": a POST to startPath with the pasted fields (token kit services, Hostinger Mail).
   */
  kind: "redirect" | "token";
  /** GET route that starts the provider's consent, or the POST route of a token form. */
  startPath: string;
  /** Second, optional field of a redirect connect form. */
  extra: "email" | "org" | "target" | "none";
  /** extra "target": the kit OAuth service's connectTarget field. */
  target?: { label: string; placeholder: string; help: string; pattern: string };
  /** Token services: fields and the where-do-I-get-this guidance. */
  token?: TokenForm;
  /** Kit services: what each level allows, in plain words. */
  levels?: { read: string; approve: string; write: string };
  /** Kit services: the level the card suggests when widening ("approve" for services that publish). */
  raiseTo?: "approve" | "write";
  /** Kit services: some write tool sends or publishes something other people will see. */
  publishes?: boolean;
  /** Kit services: optional capabilities the owner turns on per account (ServiceDef.options). */
  options?: { id: string; title: string; description: string; permissions?: string[] }[];
  /** Kit services without write tools (Stripe, Xero, QuickBooks): no level switch, always read only. */
  readOnly?: boolean;
  /** What a new connection is allowed to do. */
  startsAs: string;
  /** Kit services: a plain warning shown on the card before connecting. */
  warning?: string;
  /** Variables the server needs before Connect can work (display names). */
  envVars: { name: string; value: (src: EnvSource) => string | undefined }[];
  /**
   * Token kit services with a second way in (KitServiceDef.signIn, Notion): the GET route of the service's own
   * sign-in and the variables only that sign-in needs. The token form works without them.
   */
  signIn?: { startPath: string; envVars: { name: string; value: (src: EnvSource) => string | undefined }[] };
  guide: string;
}

const plain = (name: string) => ({ name, value: (src: EnvSource) => src[name] });
const prefixed = (key: string) => ({ name: envName(key), value: (src: EnvSource) => env(key, src) });

const CORE_SERVICES: readonly ServiceDef[] = [
  {
    id: "google",
    name: "Google Drive & Gmail",
    gives: "Find, read and organise Drive files; search, read and draft Gmail.",
    beta: false,
    category: "Files & mail",
    kind: "redirect",
    startPath: "/connect/start",
    extra: "email",
    startsAs: "New accounts can read and edit files; mail starts as drafts only.",
    envVars: [plain("GOOGLE_CLIENT_ID"), plain("GOOGLE_CLIENT_SECRET")],
    guide: docsUrl("setup-google.md"),
  },
  {
    id: "microsoft",
    name: "Microsoft OneDrive & Outlook",
    gives: "OneDrive files and Outlook mail, with the same rules as Google.",
    beta: true,
    category: "Files & mail",
    kind: "redirect",
    startPath: "/connect/microsoft/start",
    extra: "email",
    startsAs: "New accounts can read and edit files; mail starts as drafts only.",
    envVars: [plain("MS_CLIENT_ID"), plain("MS_CLIENT_SECRET")],
    guide: docsUrl("providers.md"),
  },
  {
    id: "dropbox",
    name: "Dropbox",
    gives: "Find, read and organise Dropbox files.",
    beta: true,
    category: "Files & mail",
    kind: "redirect",
    startPath: "/connect/dropbox/start",
    extra: "email",
    startsAs: "New accounts can read and edit files.",
    envVars: [plain("DROPBOX_CLIENT_ID"), plain("DROPBOX_CLIENT_SECRET")],
    guide: docsUrl("providers.md"),
  },
  {
    id: "supabase",
    name: "Supabase",
    gives: "List projects, run read-only SQL, read logs and advisors of one organisation.",
    beta: true,
    category: "Data",
    kind: "redirect",
    startPath: "/connect/supabase/start",
    extra: "org",
    startsAs: "New organisations start read only.",
    envVars: [prefixed("SUPABASE_OAUTH_CLIENT_ID"), prefixed("SUPABASE_OAUTH_CLIENT_SECRET")],
    guide: docsUrl("setup-supabase-orgs.md"),
  },
  {
    // A core provider connected with a pasted token: the form posts to /connect/hostinger (hostinger-connect.ts),
    // whose field names these are. Needs no server setup.
    id: "hostinger",
    name: "Hostinger Mail",
    gives: "Search, read, draft and send the mail of one Hostinger mailbox, with the same mail tools as Gmail.",
    beta: true,
    category: "Files & mail",
    kind: "token",
    startPath: "/connect/hostinger",
    extra: "none",
    startsAs: "New mailboxes start with mail as drafts only.",
    envVars: [],
    guide: docsUrl("setup-hostinger.md"),
    token: {
      fields: [
        { name: "apiToken", label: "Mail API token", secret: true, placeholder: "Paste the token", help: "A Mail API token of the mailbox's e-mail domain. hPanel and Hostinger API tokens do not work here." },
        { name: "mailbox", label: "Mailbox address", secret: false, optional: true, inputType: "email", placeholder: "hello@example.com", help: "Only needed when the token covers more than one mailbox. One label is one mailbox." },
      ],
      createUrl: "https://hpanel.hostinger.com/",
      steps: [
        "In Hostinger, open the e-mail domain of the mailbox, then Agentic Mail in its sidebar, then API access.",
        "Create a token named Crossdrive. Scope it to this mailbox only, with the SMTP/IMAP (mail) permission; it needs no webhook permission.",
        "Copy the token and paste it here. Hostinger shows it only once.",
      ],
      readPermissions: ["SMTP/IMAP actions, scoped to this one mailbox"],
      writePermissions: ["Nothing more: the same permission covers drafts and sending. The Mail switch on the mailbox's card decides what the AI client may do."],
    },
  },
];

/** A kit ServiceDef as a catalogue entry. */
export function kitEntry(k: KitServiceDef): ServiceDef {
  const readOnly = !k.tools.some((t) => t.level === "write");
  const publishes = k.tools.some((t) => t.level === "write" && t.publishes === true);
  const startsAs = readOnly ? "Read only: this service has no write tools." : `New accounts start read only; choose "Ask me first" or "Can act directly" on the account's card.`;
  const levels = { read: k.levels.read, write: k.levels.write, approve: k.levels.approve ?? `The AI prepares changes; nothing reaches ${k.name} until you approve it on the Outbox page.` };
  const raiseTo = k.defaultRaiseTo ?? (publishes ? "approve" : "write");
  const base = { id: k.id as ServiceId, name: k.name, gives: k.blurb, beta: k.beta, category: k.category, levels, raiseTo, publishes, readOnly, guide: docsUrl(k.docs), startsAs };
  const a = k.auth;
  if (k.warning) Object.assign(base, { warning: k.warning });
  if (k.options?.length) Object.assign(base, { options: k.options.map((o) => ({ id: o.id, title: o.title, description: o.description, ...(o.permissions ? { permissions: [...o.permissions] } : {}) })) });
  if (a.kind === "oauth") {
    const { clientId, clientSecret } = a.env;
    const t = a.connectTarget;
    return {
      ...base,
      kind: "redirect",
      startPath: `/connect/service/${k.id}/start`,
      extra: t ? "target" : "none",
      ...(t ? { target: { label: t.label, placeholder: t.placeholder, help: t.help, pattern: t.pattern.source.replace(/^\^|\$$/g, "") } } : {}),
      envVars: [prefixed(clientId), prefixed(clientSecret)],
    };
  }
  if (a.kind === "steps") {
    // Opt-in flag: offered only when the variable is exactly "1".
    const flag = { name: `${envName(a.enableEnv)}=1`, value: (src: EnvSource) => (env(a.enableEnv, src)?.trim() === "1" ? "1" : undefined) };
    return { ...base, kind: "redirect", startPath: a.startPath, extra: "none", envVars: [flag] };
  }
  const signIn = k.signIn ? { signIn: { startPath: `/connect/service/${k.id}/start`, envVars: [prefixed(k.signIn.env.clientId), prefixed(k.signIn.env.clientSecret)] } } : {};
  return {
    ...base,
    ...signIn,
    kind: "token",
    startPath: `/connect/service/${k.id}`,
    extra: "none",
    envVars: [],
    token: {
      fields: a.fields.map((f) => ({ name: f.name, label: f.label, secret: f.secret, placeholder: f.placeholder, help: f.help, optional: f.optional, inputType: f.inputType })),
      createUrl: a.createUrl,
      steps: a.steps,
      readPermissions: a.readPermissions,
      writePermissions: a.writePermissions,
    },
  };
}

/** Every service on /connect: the core five, then the kit registry in its order. */
export const SERVICES: readonly ServiceDef[] = [...CORE_SERVICES, ...(KIT_SERVICES as readonly KitServiceDef[]).map(kitEntry)];

/** Services grouped by category, in category order; empty categories left out. */
export function servicesByCategory(list: readonly ServiceDef[] = SERVICES): { category: ServiceCategory; services: ServiceDef[] }[] {
  return SERVICE_CATEGORIES.map((category) => ({ category, services: list.filter((s) => s.category === category) })).filter((g) => g.services.length > 0);
}

export function serviceDef(id: ServiceId): ServiceDef {
  return SERVICES.find((s) => s.id === id)!;
}

/** Label rule, as the input's pattern and in plain words. */
export const LABEL_PATTERN = "[a-z][a-z0-9\\-]{0,23}";
export const LABEL_RULE = "Lower-case letters, digits and hyphens, starting with a letter; up to 24 characters.";

export interface ServiceSetup {
  ready: boolean;
  /** Variable names that are not set. Never values. */
  missing: string[];
  /** Set but unusable (for example placeholder text), in words. */
  problem?: string;
  /** Services with a second way in (ServiceDef.signIn): whether that sign-in is set up. `ready` is the token form's. */
  signIn?: { ready: boolean; missing: string[] };
}

export function serviceSetup(s: ServiceDef, src: EnvSource = process.env): ServiceSetup {
  const missing = s.envVars.filter((v) => !v.value(src)?.trim()).map((v) => v.name);
  if (s.signIn) {
    const m = s.signIn.envVars.filter((v) => !v.value(src)?.trim()).map((v) => v.name);
    return { ready: missing.length === 0, missing, signIn: { ready: m.length === 0, missing: m } };
  }
  if (missing.length) return { ready: false, missing };
  if (s.id === "google") {
    const problem = googleClientProblem(src);
    if (problem) return { ready: false, missing: [], problem };
  }
  return { ready: true, missing: [] };
}

export function allServiceSetups(src: EnvSource = process.env): Record<ServiceId, ServiceSetup> {
  return Object.fromEntries(SERVICES.map((s) => [s.id, serviceSetup(s, src)])) as Record<ServiceId, ServiceSetup>;
}

export interface Word {
  word: string;
  tone: Tone;
}

/** Overall state of one account, in words a non-developer understands. */
/** Days until a sign-in that cannot renew itself must be redone (OAuthAuth.trackReconnect), or undefined. */
export function reconnectDays(a: Pick<AccountStatus, "reconnectBy">, now = Date.now()): number | undefined {
  if (!a.reconnectBy) return undefined;
  const t = Date.parse(a.reconnectBy);
  return Number.isFinite(t) ? Math.floor((t - now) / 86_400_000) : undefined;
}

export const RECONNECT_WARN_DAYS = 10;

export function accountHealth(a: AccountStatus, now = Date.now()): Word & { detail?: string } {
  if (!a.token.ok) return { word: "Needs reconnecting", tone: "err", detail: a.token.error };
  const days = reconnectDays(a, now);
  if (days !== undefined && days < 0) return { word: "Needs reconnecting", tone: "err", detail: `The sign-in expired on ${a.reconnectBy!.slice(0, 10)}. Reconnect it; nothing is sent until then.` };
  if (days !== undefined && days < RECONNECT_WARN_DAYS) return { word: "Needs attention", tone: "warn", detail: `Reconnect in ${days === 0 ? "less than a day" : days === 1 ? "1 day" : `${days} days`} (by ${a.reconnectBy!.slice(0, 10)}): this sign-in cannot renew itself, and scheduled posts fail once it runs out.` };
  if (a.provider === "supabase" && !a.organization) return { word: "Needs reconnecting", tone: "warn", detail: "The organisation is not recorded; reconnect to bind it." };
  return { word: "Working", tone: "ok" };
}

const CORE_IDS = new Set(["google", "microsoft", "dropbox", "supabase", "hostinger"]);
/** Core provider (Google, Microsoft, Dropbox, Supabase, Hostinger Mail) rather than a kit service. */
export function isCoreId(id: string): boolean {
  return CORE_IDS.has(id);
}

/** What the AI client may do with the account's files (or, on Supabase, the organisation). */
export function accessWord(a: Pick<AccountStatus, "provider" | "mode">): Word {
  if (a.provider === "supabase") {
    if (a.mode === "manage") return { word: "Can manage projects", tone: "warn" };
    if (a.mode === "write") return { word: "SQL writes allowed", tone: "warn" };
    return { word: "Read only", tone: "neutral" };
  }
  if (!isCoreId(a.provider)) return a.mode === "write" ? { word: "Can act directly", tone: "warn" } : a.mode === "approve" ? { word: "Ask me first", tone: "neutral" } : { word: "Read only", tone: "neutral" };
  // A Hostinger mailbox has no files: the mode decides whether mail may be changed (labels, drafts) at all.
  if (a.provider === "hostinger") return a.mode === "read" ? { word: "Read only", tone: "neutral" } : { word: "Read and organise", tone: "neutral" };
  return a.mode === "read" ? { word: "Read only", tone: "neutral" } : { word: "Read and edit", tone: "neutral" };
}

/** Mail state, or null for services without mail. */
export function mailWord(a: Pick<AccountStatus, "provider" | "mail" | "mailGranted">): Word | null {
  if (a.provider !== "google" && a.provider !== "microsoft" && a.provider !== "hostinger") return null;
  if (!a.mailGranted) return { word: "Mail not granted", tone: "warn" };
  if (a.mail === "off") return { word: "Mail off", tone: "neutral" };
  if (a.mail === "draft") return { word: "Drafts only", tone: "neutral" };
  return { word: "Can send mail", tone: "warn" };
}

/** Whether the card offers "Reconnect (grant Calendar)": a Google or Microsoft account without the calendar grant. */
export function calendarOffer(a: Pick<AccountStatus, "provider" | "calendarGranted">): boolean {
  return (a.provider === "google" || a.provider === "microsoft") && a.calendarGranted !== true;
}

/** Whether the card offers "Reconnect (grant Contacts)": a Google or Microsoft account without the contacts grant. */
export function contactsOffer(a: Pick<AccountStatus, "provider" | "contactsGranted">): boolean {
  return (a.provider === "google" || a.provider === "microsoft") && a.contactsGranted !== true;
}

/** Whether the card offers "Reconnect (grant Mail settings)": a Google or Microsoft account without the mail settings grant. */
export function mailSettingsOffer(a: Pick<AccountStatus, "provider" | "mailSettingsGranted">): boolean {
  return (a.provider === "google" || a.provider === "microsoft") && a.mailSettingsGranted !== true;
}

/** Things on one account that the owner should act on. */
export function accountAttention(a: AccountStatus): string[] {
  const out: string[] = [];
  const h = accountHealth(a);
  if (h.tone !== "ok") out.push(`${a.label}: ${h.word.toLowerCase()}${a.token.ok ? "" : " (the stored sign-in no longer works)"}.`);
  if (a.token.ok && (a.provider === "google" || a.provider === "microsoft") && !a.mailGranted) {
    out.push(`${a.label}: ${a.provider === "google" ? "Gmail" : "Outlook mail"} not granted; use "Grant mail access" on its card if you want mail.`);
  }
  return out;
}

export interface DashboardSummary {
  total: number;
  /** Services that have accounts, in catalogue order. */
  byService: { id: ServiceId; name: string; count: number; ready: boolean }[];
  /** Companies (account groups) A-Z with their account counts; "No company" last. Empty when no account has a group. */
  byCompany: { company: string; count: number }[];
  /** Plain sentences, most important first. Empty when everything works. */
  attention: string[];
  healthy: boolean;
  /** Optional services the server is not set up for (not a problem by itself). */
  notSetUp: string[];
}

/** Warnings from accountStatus that the per-account lines already cover. */
const TOKEN_WARNING = /^[a-z][a-z0-9-]{0,23}: token check failed/;

export function dashboardSummary(accounts: AccountStatus[], setups: Record<ServiceId, ServiceSetup>, warnings: string[] = []): DashboardSummary {
  const attention: string[] = [];
  const google = setups.google;
  if (!google.ready) {
    attention.push(google.problem ?? `Google sign-in is not set up: ${google.missing.join(", ")} missing. Nobody can sign in or connect Google until it is.`);
  }
  attention.push(...warnings.filter((w) => !TOKEN_WARNING.test(w)));
  for (const a of accounts) attention.push(...accountAttention(a));
  return {
    total: accounts.length,
    byService: SERVICES.map((s) => ({ id: s.id, name: s.name, count: accounts.filter((a) => a.provider === s.id).length, ready: setups[s.id]?.ready ?? false })).filter((b) => b.count > 0),
    byCompany: accounts.some((a) => a.group) ? byCompany(accounts).map((g) => ({ company: g.company ?? NO_COMPANY, count: g.accounts.length })) : [],
    attention,
    healthy: attention.length === 0,
    notSetUp: SERVICES.filter((s) => s.id !== "google" && setups[s.id]?.ready === false).map((s) => s.name),
  };
}

/** Above this many accounts, account groups start collapsed (groups with something to fix stay open). */
export const COLLAPSE_ABOVE = 8;
/** Groups this small always start open: folding one or two cards saves no space and hides their settings. */
export const SMALL_GROUP = 3;

/**
 * Accounts grouped by service in SERVICES order; services without accounts are left out. `open` (from `?open=`, set by
 * the catalogue's Manage link and after every card action) is a service id or a label whose group starts open.
 */
export function groupAccounts(accounts: AccountStatus[], open?: string): { service: ServiceDef; accounts: AccountStatus[]; attention: boolean; open: boolean }[] {
  const many = accounts.length > COLLAPSE_ABOVE;
  return SERVICES.map((service) => {
    const list = accounts.filter((a) => a.provider === service.id);
    const attention = list.some((a) => accountAttention(a).length > 0);
    const named = open !== undefined && (service.id === open || list.some((a) => a.label === open));
    return { service, accounts: list, attention, open: !many || attention || list.length <= SMALL_GROUP || named };
  }).filter((g) => g.accounts.length > 0);
}

export type GroupBy = "service" | "company";
export const NO_COMPANY = "No company";

/** `?by=` of /connect and /outbox: "company" or the default "service". */
export function parseGroupBy(v: unknown): GroupBy {
  return v === "company" ? "company" : "service";
}

/** Accounts grouped by company (groups.ts): companies A-Z, then accounts without one; within a company by label. */
export function groupAccountsByCompany(accounts: AccountStatus[], open?: string): { key: string; company: string; accounts: AccountStatus[]; attention: boolean; open: boolean }[] {
  const many = accounts.length > COLLAPSE_ABOVE;
  return byCompany(accounts).map((g) => {
    const list = [...g.accounts].sort((x, y) => x.label.localeCompare(y.label));
    const attention = list.some((a) => accountAttention(a).length > 0);
    const named = open !== undefined && list.some((a) => a.label === open || a.provider === open);
    return { key: g.company ?? "", company: g.company ?? NO_COMPANY, accounts: list, attention, open: !many || attention || list.length <= SMALL_GROUP || named };
  });
}

/** Catalogue state of one service, in words. */
export function serviceState(setup: ServiceSetup | undefined, count: number): Word {
  if (count > 0) return { word: `${count} connected`, tone: "ok" };
  if (!setup?.ready) return { word: "Needs setup", tone: "neutral" };
  return { word: "Ready to connect", tone: "neutral" };
}
