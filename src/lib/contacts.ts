/**
 * Contacts, read only: Google People API (saved contacts via people:searchContacts, "Other contacts" via
 * otherContacts:search; scopes contacts.readonly and contacts.other.readonly) and, in beta, Outlook contacts (Graph
 * /me/contacts, Contacts.Read; see outlook-contacts.ts) behind one ContactsClient surface. The grant is optional:
 * accounts get it on /connect with "Reconnect (grant Contacts)". Nothing is written, so nothing is audited.
 * Also here: merging and de-duplicating results across accounts by e-mail, and the ranking contacts_resolve uses.
 */
import { baseUrl } from "./config";
import { OutlookContactsClient } from "./outlook-contacts";
import { currentProviderFetch } from "./providers/env";
import { PROVIDER_NAMES } from "./providers/guards";
import { providerAccessToken } from "./providers/tokens";
import { fetchWithRetry } from "./retry";
import { accessTokenFor, accountProvider, accountScopes, contactsGranted, getAccount, type Account } from "./store";

export type FetchLike = typeof fetch;
export type ContactSource = "contacts" | "other";

export interface ContactEmail {
  address: string;
  type?: string;
}
export interface ContactPhone {
  number: string;
  type?: string;
}

/** One person as one provider returned it. */
export interface RawContact {
  name: string;
  emails: ContactEmail[];
  phones: ContactPhone[];
  organization?: string;
  title?: string;
  source: ContactSource;
  /** Last change the provider reports (RFC 3339), when it has one. */
  updated?: string;
}

export interface ContactsClient {
  provider: "google" | "microsoft";
  search(query: string, limit: number): Promise<RawContact[]>;
}

export class ContactsError extends Error {
  constructor(
    message: string,
    public readonly status: number,
  ) {
    super(message);
  }
}

let contactsFetch: FetchLike | undefined;

/** Test seam: route every contacts client (Google and Outlook) through this fetch. */
export function setContactsFetch(f: FetchLike | undefined) {
  contactsFetch = f;
}

export function contactsNotGranted(label: string): Error {
  return new Error(`Contacts is not granted for ${label}: nothing was read. Open ${baseUrl()}/connect and use "Reconnect (grant Contacts)" on its card.`);
}

export function peopleApiDisabled(): string {
  return (
    "the People API is not enabled in the Google Cloud project of this server's OAuth client. The owner must enable it " +
    "(Google Cloud console > APIs & Services > Library > People API > Enable), wait a few minutes and retry"
  );
}

export interface ContactsCtx {
  account: Account;
  provider: "google" | "microsoft";
  client: ContactsClient;
}

/** Contacts context for `label`. Refuses non-Google/Microsoft accounts and accounts without the grant before any provider call. */
export async function contactsCtxFor(label: string): Promise<ContactsCtx> {
  const account = await getAccount(label, { fresh: true });
  const provider = accountProvider(account);
  if (provider !== "google" && provider !== "microsoft") {
    throw new Error(`"${label}" is a ${PROVIDER_NAMES[provider]} account; the contacts tools work on Google and Microsoft accounts only.`);
  }
  if (!contactsGranted(account)) throw contactsNotGranted(label);
  if (provider === "microsoft") {
    return { account, provider, client: new OutlookContactsClient(await providerAccessToken(account), contactsFetch ?? currentProviderFetch()) };
  }
  const scopes = accountScopes(account);
  const sources: ContactSource[] = [...(scopes.includes("contacts.readonly") ? (["contacts"] as const) : []), ...(scopes.includes("contacts.other.readonly") ? (["other"] as const) : [])];
  return { account, provider, client: new GoogleContactsClient(await accessTokenFor(account), label, sources, contactsFetch ?? fetch) };
}

// ---- Google People API ------------------------------------------------------------

const PEOPLE_BASE = "https://people.googleapis.com/v1";
/** The People API caps search pages at 30. */
const PEOPLE_MAX_PAGE = 30;
const WARMUP_TTL_MS = 60 * 60_000;

/** `label:source` -> when the warm-up request (empty query) last succeeded on this instance. */
const warmed = new Map<string, number>();

/** Test seam: forget every warm-up. */
export function resetContactsWarmup() {
  warmed.clear();
}

interface GPerson {
  names?: { displayName?: string; unstructuredName?: string; metadata?: { primary?: boolean } }[];
  emailAddresses?: { value?: string; type?: string; formattedType?: string; metadata?: { primary?: boolean } }[];
  phoneNumbers?: { value?: string; canonicalForm?: string; type?: string; formattedType?: string }[];
  organizations?: { name?: string; title?: string }[];
  metadata?: { sources?: { updateTime?: string }[] };
}

interface GoogleErrorBody {
  error?: { message?: string; status?: string; errors?: { reason?: string }[]; details?: { reason?: string }[] };
}

const SEARCH: Record<ContactSource, { path: string; readMask: string }> = {
  contacts: { path: "/people:searchContacts", readMask: "names,emailAddresses,phoneNumbers,organizations,metadata" },
  // otherContacts:search accepts only emailAddresses, metadata, names, phoneNumbers and photos.
  other: { path: "/otherContacts:search", readMask: "names,emailAddresses,phoneNumbers,metadata" },
};

export class GoogleContactsClient implements ContactsClient {
  readonly provider = "google" as const;

  constructor(
    private readonly accessToken: string,
    private readonly label: string,
    private readonly sources: ContactSource[],
    private readonly fetchImpl: FetchLike = fetch,
  ) {}

  private async get<T>(source: ContactSource, query: string, pageSize: number): Promise<T> {
    const q = new URLSearchParams({ query, pageSize: String(pageSize), readMask: SEARCH[source].readMask });
    const res = await fetchWithRetry(this.fetchImpl, `${PEOPLE_BASE}${SEARCH[source].path}?${q}`, { headers: { Authorization: `Bearer ${this.accessToken}` } }, { idempotent: true });
    if (!res.ok) {
      let body: GoogleErrorBody = {};
      try {
        body = (await res.json()) as GoogleErrorBody;
      } catch {
        /* ignore */
      }
      const reasons = [...(body.error?.errors ?? []), ...(body.error?.details ?? [])].map((e) => e.reason ?? "");
      if (res.status === 403 && reasons.some((r) => r === "SERVICE_DISABLED" || r === "accessNotConfigured")) {
        throw new ContactsError(`People API 403 for ${this.label}: ${peopleApiDisabled()}`, 403);
      }
      if (res.status === 403 && (reasons.includes("insufficientPermissions") || reasons.includes("ACCESS_TOKEN_SCOPE_INSUFFICIENT") || body.error?.status === "PERMISSION_DENIED")) {
        throw new ContactsError(`People API 403 for ${this.label}: Contacts is not granted; open ${baseUrl()}/connect and use "Reconnect (grant Contacts)"`, 403);
      }
      const detail = body.error?.message ?? "";
      throw new ContactsError(`People API ${res.status}${detail ? `: ${detail}` : ""}`, res.status);
    }
    return res.json() as Promise<T>;
  }

  /** The People API answers searches from a cache that an empty-query request refreshes; send it once per account and source per instance (hourly). */
  private async warmUp(source: ContactSource): Promise<void> {
    const key = `${this.label}:${source}`;
    const at = warmed.get(key);
    if (at !== undefined && Date.now() - at < WARMUP_TTL_MS) return;
    await this.get(source, "", 1);
    warmed.set(key, Date.now());
  }

  private async searchSource(source: ContactSource, query: string, limit: number): Promise<RawContact[]> {
    await this.warmUp(source);
    const r = await this.get<{ results?: { person?: GPerson }[] }>(source, query, Math.min(limit, PEOPLE_MAX_PAGE));
    return (r.results ?? []).flatMap((x) => (x.person ? [fromPerson(x.person, source)] : []));
  }

  async search(query: string, limit: number): Promise<RawContact[]> {
    const parts = await Promise.all(this.sources.map((s) => this.searchSource(s, query, limit)));
    return parts.flat();
  }
}

function primaryFirst<T extends { metadata?: { primary?: boolean } }>(xs: T[] | undefined): T[] {
  return [...(xs ?? [])].sort((a, b) => Number(b.metadata?.primary === true) - Number(a.metadata?.primary === true));
}

function fromPerson(p: GPerson, source: ContactSource): RawContact {
  const n = primaryFirst(p.names)[0];
  const org = p.organizations?.[0];
  const updated = (p.metadata?.sources ?? [])
    .map((s) => s.updateTime)
    .filter((t): t is string => !!t && !Number.isNaN(Date.parse(t)))
    .sort()
    .pop();
  return {
    name: n?.displayName ?? n?.unstructuredName ?? "",
    emails: primaryFirst(p.emailAddresses)
      .filter((e) => e.value)
      .map((e) => ({ address: e.value!.trim().toLowerCase(), ...((e.formattedType ?? e.type) ? { type: e.formattedType ?? e.type } : {}) })),
    phones: (p.phoneNumbers ?? []).filter((x) => x.value || x.canonicalForm).map((x) => ({ number: (x.canonicalForm ?? x.value)!, ...((x.formattedType ?? x.type) ? { type: x.formattedType ?? x.type } : {}) })),
    ...(org?.name ? { organization: org.name } : {}),
    ...(org?.title ? { title: org.title } : {}),
    source,
    ...(updated ? { updated } : {}),
  };
}

// ---- merging and ranking -------------------------------------------------------------

const MAX_FIELD = 200;
const MAX_EMAILS = 5;
const MAX_PHONES = 5;

/** A person as the tools return it: merged across accounts and sources. */
export interface Contact {
  name: string;
  emails: ContactEmail[];
  phones: ContactPhone[];
  organization?: string;
  title?: string;
  /** Labels of the accounts that know this person. */
  seenIn: string[];
  /** "contacts" when any account saved them, else "other" (only e-mailed). */
  source: ContactSource;
  updated?: string;
}

const clip = (s: string) => (s.length > MAX_FIELD ? s.slice(0, MAX_FIELD) : s);

/**
 * Merge results from several accounts: entries sharing any e-mail address are one person (contacts without an
 * e-mail merge on name and first phone). The saved-contact name and organisation win over "Other contacts".
 */
export function mergeContacts(results: { account: string; contacts: RawContact[] }[]): Contact[] {
  const groups: { emails: Set<string>; key?: string; items: { account: string; c: RawContact }[] }[] = [];
  for (const { account, contacts } of results) {
    for (const c of contacts) {
      const emails = c.emails.map((e) => e.address);
      const key = emails.length ? undefined : `${norm(c.name)}|${c.phones[0]?.number ?? ""}`;
      if (key === "|") continue;
      const hits = groups.filter((g) => (key ? g.key === key : emails.some((e) => g.emails.has(e))));
      const target = hits[0] ?? { emails: new Set<string>(), ...(key ? { key } : {}), items: [] };
      if (!hits.length) groups.push(target);
      for (const other of hits.slice(1)) {
        other.emails.forEach((e) => target.emails.add(e));
        target.items.push(...other.items);
        groups.splice(groups.indexOf(other), 1);
      }
      emails.forEach((e) => target.emails.add(e));
      target.items.push({ account, c });
    }
  }
  return groups.map((g) => {
    const items = [...g.items].sort((a, b) => Number(b.c.source === "contacts") - Number(a.c.source === "contacts"));
    const named = items.find((i) => i.c.name && !i.c.name.includes("@"))?.c.name ?? items.find((i) => i.c.name)?.c.name ?? "";
    const emails = new Map<string, ContactEmail>();
    const phones = new Map<string, ContactPhone>();
    for (const { c } of items) {
      for (const e of c.emails) if (!emails.has(e.address) || (!emails.get(e.address)!.type && e.type)) emails.set(e.address, { address: clip(e.address), ...(e.type ? { type: clip(e.type) } : {}) });
      for (const p of c.phones) {
        const k = p.number.replace(/[^\d+]/g, "");
        if (k && !phones.has(k)) phones.set(k, { number: clip(p.number), ...(p.type ? { type: clip(p.type) } : {}) });
      }
    }
    const org = items.find((i) => i.c.organization)?.c;
    const updated = items
      .map((i) => i.c.updated)
      .filter((t): t is string => !!t)
      .sort()
      .pop();
    return {
      name: clip(named),
      emails: [...emails.values()].slice(0, MAX_EMAILS),
      phones: [...phones.values()].slice(0, MAX_PHONES),
      ...(org?.organization ? { organization: clip(org.organization) } : {}),
      ...(org?.title ? { title: clip(org.title) } : {}),
      seenIn: [...new Set(items.map((i) => i.account))].sort(),
      source: items.some((i) => i.c.source === "contacts") ? "contacts" : "other",
      ...(updated ? { updated } : {}),
    };
  });
}

/** Lower case, accents removed, punctuation to spaces. */
export function norm(s: string): string {
  return s
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}@.+-]+/gu, " ")
    .trim()
    .replace(/\s+/g, " ");
}

function tokens(s: string): string[] {
  return norm(s)
    .split(/[\s.@_+-]+/)
    .filter(Boolean);
}

export interface Scored {
  contact: Contact;
  score: number;
  /** Whether every word of the query matched the name, organisation, e-mail or domain. */
  matchedAll: boolean;
  why: string[];
  /** The address that fits the query best (an e-mail whose domain or local part matched, else the first). */
  email?: string;
}

/**
 * How well `contact` fits `query`: an exact name (or e-mail) match ranks first, then words matching the name, then the
 * company or e-mail domain; saved contacts, contacts several accounts know and recent changes break ties.
 */
export function scoreContact(query: string, contact: Contact, now = Date.now()): Scored {
  const q = norm(query);
  const why: string[] = [];
  let score = 0;
  let matchedAll = true;
  const emails = contact.emails.map((e) => e.address);
  if (q.includes("@") && emails.includes(q)) {
    score += 120;
    why.push("exact e-mail");
  } else if (q && norm(contact.name) === q) {
    score += 100;
    why.push("exact name");
  }
  const nameT = tokens(contact.name);
  const orgT = tokens(contact.organization ?? "");
  const locals = emails.map((e) => e.split("@")[0] ?? "");
  const domainT = emails.flatMap((e) => (e.split("@")[1] ?? "").split("."));
  let preferred: string | undefined;
  if (!why.length) {
    for (const t of q.includes("@") ? [q] : tokens(query)) {
      if (nameT.includes(t)) {
        score += 30;
        why.push(`name "${t}"`);
      } else if (nameT.some((n) => n.startsWith(t))) {
        score += 20;
        why.push(`name starts "${t}"`);
      } else if (orgT.some((o) => o.startsWith(t)) || domainT.some((d) => d.startsWith(t))) {
        score += 15;
        why.push(`company/domain "${t}"`);
        preferred ??= emails.find((e) => (e.split("@")[1] ?? "").split(".").some((d) => d.startsWith(t)));
      } else if (locals.some((l) => l.startsWith(t)) || emails.some((e) => e.startsWith(t))) {
        score += 10;
        why.push(`e-mail "${t}"`);
        preferred ??= emails.find((e) => e.startsWith(t));
      } else {
        score -= 25;
        matchedAll = false;
      }
    }
  }
  if (contact.source === "contacts") score += 5;
  score += Math.min(contact.seenIn.length - 1, 3) * 2;
  if (contact.updated) {
    const age = now - Date.parse(contact.updated);
    if (age < 90 * 86_400_000) score += 3;
    else if (age < 365 * 86_400_000) score += 1;
  }
  const email = preferred ?? emails[0];
  return { contact, score, matchedAll, why, ...(email ? { email } : {}) };
}

/** Candidates whose score is this close to the best one make a name ambiguous. */
export const AMBIGUITY_MARGIN = 20;

/** Ranked candidates for one name, and whether the choice is ambiguous (several plausible people, or only weak matches). */
export function rankCandidates(query: string, contacts: Contact[], max: number, now = Date.now()): { candidates: Scored[]; ambiguous: boolean } {
  const scored = contacts
    .map((c) => scoreContact(query, c, now))
    .filter((s) => s.matchedAll && s.email)
    .sort((a, b) => b.score - a.score || a.contact.name.localeCompare(b.contact.name));
  const top = scored[0];
  const second = scored[1];
  const exact = !!top && top.why.some((w) => w.startsWith("exact"));
  const close = !!second && top!.score - second.score < AMBIGUITY_MARGIN;
  return { candidates: scored.slice(0, max), ambiguous: !!top && (close || (!exact && top.why.every((w) => !w.startsWith("name")))) };
}
