import { docsUrl } from "./brand";
import { env, envName, googleClientProblem, type EnvSource } from "./config";
import type { AccountStatus } from "./status";

/**
 * View model for /connect: the list of services that can be connected, whether the server is set up for each, plain
 * status words for every account and the summary at the top of the page. Pure (env passed in), so it is unit-tested
 * directly. Adding a service is one entry in SERVICES.
 */

export type ServiceId = AccountStatus["provider"];
export type Tone = "ok" | "warn" | "err" | "neutral";

export interface ServiceDef {
  id: ServiceId;
  name: string;
  /** One line: what connecting it gives the AI client. */
  gives: string;
  beta: boolean;
  /** GET route that starts the provider's consent. */
  startPath: string;
  /** Second, optional field of the connect form. */
  extra: "email" | "org";
  /** What a new connection is allowed to do. */
  startsAs: string;
  /** Variables the server needs before Connect can work (display names). */
  envVars: { name: string; value: (src: EnvSource) => string | undefined }[];
  guide: string;
}

const plain = (name: string) => ({ name, value: (src: EnvSource) => src[name] });
const prefixed = (key: string) => ({ name: envName(key), value: (src: EnvSource) => env(key, src) });

export const SERVICES: readonly ServiceDef[] = [
  {
    id: "google",
    name: "Google Drive & Gmail",
    gives: "Find, read and organise Drive files; search, read and draft Gmail.",
    beta: false,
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
    startPath: "/connect/supabase/start",
    extra: "org",
    startsAs: "New organisations start read only.",
    envVars: [prefixed("SUPABASE_OAUTH_CLIENT_ID"), prefixed("SUPABASE_OAUTH_CLIENT_SECRET")],
    guide: docsUrl("setup-supabase-orgs.md"),
  },
];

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
}

export function serviceSetup(s: ServiceDef, src: EnvSource = process.env): ServiceSetup {
  const missing = s.envVars.filter((v) => !v.value(src)?.trim()).map((v) => v.name);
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
export function accountHealth(a: AccountStatus): Word & { detail?: string } {
  if (!a.token.ok) return { word: "Needs reconnecting", tone: "err", detail: a.token.error };
  if (a.provider === "supabase" && !a.organization) return { word: "Needs reconnecting", tone: "warn", detail: "The organisation is not recorded; reconnect to bind it." };
  return { word: "Working", tone: "ok" };
}

/** What the AI client may do with the account's files (or, on Supabase, the organisation). */
export function accessWord(a: Pick<AccountStatus, "provider" | "mode">): Word {
  if (a.provider === "supabase") {
    if (a.mode === "manage") return { word: "Can manage projects", tone: "warn" };
    if (a.mode === "write") return { word: "SQL writes allowed", tone: "warn" };
    return { word: "Read only", tone: "neutral" };
  }
  return a.mode === "read" ? { word: "Read only", tone: "neutral" } : { word: "Read and edit", tone: "neutral" };
}

/** Mail state, or null for services without mail. */
export function mailWord(a: Pick<AccountStatus, "provider" | "mail" | "mailGranted">): Word | null {
  if (a.provider !== "google" && a.provider !== "microsoft") return null;
  if (!a.mailGranted) return { word: "Mail not granted", tone: "warn" };
  if (a.mail === "off") return { word: "Mail off", tone: "neutral" };
  if (a.mail === "draft") return { word: "Drafts only", tone: "neutral" };
  return { word: "Can send mail", tone: "warn" };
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
  byService: { id: ServiceId; name: string; count: number; ready: boolean }[];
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
    byService: SERVICES.map((s) => ({ id: s.id, name: s.name, count: accounts.filter((a) => a.provider === s.id).length, ready: setups[s.id].ready })),
    attention,
    healthy: attention.length === 0,
    notSetUp: SERVICES.filter((s) => s.id !== "google" && !setups[s.id].ready).map((s) => s.name),
  };
}

/** Accounts grouped by service in SERVICES order; services without accounts are left out. */
export function groupAccounts(accounts: AccountStatus[]): { service: ServiceDef; accounts: AccountStatus[] }[] {
  return SERVICES.map((service) => ({ service, accounts: accounts.filter((a) => a.provider === service.id) })).filter((g) => g.accounts.length > 0);
}
