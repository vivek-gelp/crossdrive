/**
 * Per-account records a service keeps on the server (the WhatsApp inbox its webhook fills). Service modules never
 * import the store (CLAUDE.md invariant 11); they use this instead:
 * - rows live under `service-data/<service id>/<label>/<key>`; a key is the service's own, path-safe and short, and
 *   must not hold content (numbers, names, text): put those in the value;
 * - every value is encrypted with the accounts key (AES-256-GCM), so the rows are as private as the tokens;
 * - `serviceAccount` reads the account fresh and only when it belongs to the service (for webhooks, which run outside
 *   a tool call);
 * - disconnecting the account removes its records (accounts.ts `disconnectAccount`).
 * These are Crossdrive's own bookkeeping rows, never a user's data on the service, so removing them is not a delete in
 * the sense of the "trash is the only delete" rule.
 */
import { encKey, isValidLabel } from "../config";
import { decryptJson, encryptJson } from "../crypto";
import { accountProvider, getAccount, getStore, type Account } from "../store";

export const SERVICE_DATA_PREFIX = "service-data/";
const KEY_RE = /^[A-Za-z0-9_~.-]+(\/[A-Za-z0-9_~.-]+){0,3}$/;

export interface ServiceRecords {
  /** Keys under `prefix` (relative to the account's folder), unsorted. */
  list(prefix?: string): Promise<string[]>;
  /** Store `value` under `key` unless the key exists. False when it already existed (a retried delivery). */
  create(key: string, value: unknown): Promise<boolean>;
  read<T>(key: string): Promise<T | undefined>;
  remove(key: string): Promise<void>;
}

function folder(serviceId: string, label: string): string {
  if (!/^[a-z][a-z0-9]{1,19}$/.test(serviceId) || !isValidLabel(label)) throw new Error("service records: bad service id or label");
  return `${SERVICE_DATA_PREFIX}${serviceId}/${label}/`;
}

function checkKey(key: string): string {
  if (key.length > 200 || !KEY_RE.test(key) || key.split("/").some((s) => s === "." || s === "..")) throw new Error("service records: bad key");
  return key;
}

export function serviceRecords(def: { id: string }, label: string): ServiceRecords {
  const base = folder(def.id, label);
  const store = () => getStore();
  return {
    async list(prefix = "") {
      if (prefix) checkKey(prefix.replace(/\/$/, ""));
      return (await store().listPaths(`${base}${prefix}`)).filter((p) => p.startsWith(base)).map((p) => p.slice(base.length));
    },
    async create(key, value) {
      const path = `${base}${checkKey(key)}`;
      const text = encryptJson(value, encKey());
      const s = store();
      if (s.createIfAbsent) return s.createIfAbsent(path, text);
      if ((await s.read(path)) !== null) return false;
      await s.write(path, text);
      return true;
    },
    async read<T>(key: string) {
      const text = await store().read(`${base}${checkKey(key)}`);
      if (!text) return undefined;
      try {
        return decryptJson<T>(text, encKey());
      } catch {
        return undefined;
      }
    },
    async remove(key) {
      const s = store();
      const path = `${base}${checkKey(key)}`;
      if (s.remove) await s.remove(path);
      else await s.write(path, "");
    },
  };
}

/** The account `label`, read fresh, when it is connected to this service; else undefined. */
export async function serviceAccount(def: { id: string }, label: string): Promise<Account | undefined> {
  if (!isValidLabel(label)) return undefined;
  const a = await getAccount(label, { fresh: true }).catch(() => undefined);
  return a && accountProvider(a) === def.id ? a : undefined;
}

/** Remove every record of one account (at disconnect). Never throws. */
export async function removeServiceRecords(serviceId: string, label: string): Promise<void> {
  try {
    const s = getStore();
    if (!s.remove) return;
    for (const p of await s.listPaths(folder(serviceId, label))) await s.remove(p).catch(() => undefined);
  } catch {
    // Bookkeeping only; the account itself is gone either way.
  }
}
