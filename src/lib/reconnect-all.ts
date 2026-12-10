import { accountProvider, calendarGranted, contactsGranted, mailSettingsGranted, type Account } from "./store";

/**
 * "Reconnect all Google accounts": one click on /connect walks through every connected Google account in turn. Each
 * Google account is its own identity, so Google still shows one consent screen per account, but the callback sends the
 * browser straight on to the next account instead of back to /connect, and the optional grants are chosen once.
 *
 * The chain travels in the signed `state` JWT (`chain`), never in a plain query parameter, so it cannot be edited on
 * the way. Every step re-reads the account list: a label removed in the meantime is skipped, never re-created.
 */

/** Optional grants asked for on every account of the chain, on top of the ones each account already has. */
export interface ChainExtras {
  calendar: boolean;
  contacts: boolean;
  mailSettings: boolean;
}

/** Carried in the state JWT of each step. `rest` are the labels after the current one; `done` those already stored. */
export interface ReconnectChain extends ChainExtras {
  rest: string[];
  done: string[];
}

/** The connected Google accounts, in label order. */
export function chainLabels(accounts: readonly Account[]): string[] {
  return accounts
    .filter((a) => accountProvider(a) === "google")
    .map((a) => a.label)
    .sort();
}

/** Consent options for one step: the chosen extras plus whatever the account already has (a reconnect never narrows). */
export function chainConsentOpts(existing: Account | undefined, extras: ChainExtras) {
  return {
    loginHint: existing?.email,
    calendar: extras.calendar || (!!existing && calendarGranted(existing)),
    contacts: extras.contacts || (!!existing && contactsGranted(existing)),
    mailSettings: extras.mailSettings || (!!existing && mailSettingsGranted(existing)),
  };
}

/** The first label of `queue` that is still a connected Google account, and the labels after it. */
export function nextInChain(queue: readonly string[], accounts: readonly Account[]): { label: string; rest: string[] } | null {
  const google = new Set(chainLabels(accounts));
  const i = queue.findIndex((l) => google.has(l));
  if (i < 0) return null;
  return { label: queue[i] as string, rest: queue.slice(i + 1) };
}

/**
 * A chain step must come back as the same Google account the label already holds. With one account after another it
 * is easy to pick the wrong one on Google's account chooser, which would silently re-point the label.
 */
export function chainEmailMismatch(existing: Account | undefined, email: string): string | null {
  if (!existing || existing.email.toLowerCase() === email.toLowerCase()) return null;
  return `"${existing.label}" is ${existing.email}, but Google signed in ${email}. Nothing was changed for "${existing.label}"`;
}

/** Message for /connect when the chain ends, finished or stopped part-way. */
export function chainSummary(chain: Pick<ReconnectChain, "done">, stopped?: { label: string; reason: string; rest: readonly string[] }): string {
  const done = chain.done.length ? `Reconnected ${chain.done.join(", ")}.` : "";
  if (!stopped) return done || "No Google accounts to reconnect.";
  const left = [stopped.label, ...stopped.rest];
  return [done, `Stopped at "${stopped.label}": ${stopped.reason}.`, `Not reconnected yet: ${left.join(", ")}. Use "Reconnect all Google accounts" again to finish.`]
    .filter(Boolean)
    .join(" ");
}

/** Reads the extras from a query string or form (`calendar=1`, `contacts=1`, `mailsettings=1`). */
export function extrasFrom(params: URLSearchParams): ChainExtras {
  return {
    calendar: params.get("calendar") === "1",
    contacts: params.get("contacts") === "1",
    mailSettings: params.get("mailsettings") === "1",
  };
}
