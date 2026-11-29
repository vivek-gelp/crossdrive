/**
 * The WhatsApp inbox (BETA). The Cloud API has no call that lists messages: inbound messages reach a business only by
 * webhook. Crossdrive's webhook (webhook.ts, route app/api/hooks/whatsapp/[label]) records them here so the assistant
 * can see who wrote and so free-form replies can be held to the 24-hour customer service window.
 *
 * Storage goes through the kit's per-account records (../records.ts: encrypted with the accounts key, removed at
 * disconnect), so this service, like every other, never imports the store. One row per item:
 *   service-data/whatsapp/<label>/m/<unix seconds, 10 digits>~<contact hash>~<message hash>   inbound message
 *   service-data/whatsapp/<label>/s/<unix seconds, 10 digits>~<contact hash>~<message hash>~<status>   status of a sent message
 * The path holds no number, name or text: the contact and message hashes are HMACs keyed with the server secret, so
 * the window check needs only a listing (no decryption) and a duplicate delivery lands on the same path
 * (createIfAbsent). Rows older than 7 days, and the oldest beyond 500 per kind and label, are removed on every write and
 * read; they are Crossdrive's own bookkeeping rows, never a user's message on WhatsApp.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { jwtEnv } from "../../config";
import type { Account } from "../../store";
import { serviceAccount, serviceRecords, SERVICE_DATA_PREFIX } from "../records";
import { WINDOW_MS } from "./api";

const SERVICE = { id: "whatsapp" };
export const INBOX_PREFIX = `${SERVICE_DATA_PREFIX}whatsapp/`;
export const INBOX_CAP = 500;
export const STATUS_CAP = 500;
export const RETENTION_MS = 7 * 86_400_000;
export const MAX_STORED_TEXT = 4096;

export interface InboundRow {
  /** wamid of the inbound message. */
  id: string;
  /** Sender's number (wa_id digits) when WhatsApp sent it; users with a username may come without one. */
  from: string | null;
  /** Business-scoped user id (BSUID), when WhatsApp sent it. */
  userId: string | null;
  name: string | null;
  at: string;
  type: string;
  /** Text messages, captions, button and list replies; capped. Never media. */
  text: string | null;
  /** Media: only the type and WhatsApp's media id; Crossdrive never downloads it. */
  mediaId: string | null;
  replyTo: string | null;
}

export interface StatusRow {
  id: string;
  status: string;
  at: string;
  /** Last four digits of the recipient only. */
  to: string | null;
  errorCode: number | null;
  billable: boolean | null;
  category: string | null;
}

function secret(): string {
  return jwtEnv().secret;
}

function mac(purpose: string, value: string, len = 24): string {
  return createHmac("sha256", secret()).update(`${purpose}\0${value}`).digest("base64url").slice(0, len);
}

/** The key a conversation is filed under: the number's digits, else the BSUID. */
export function contactKey(from: string | null, userId: string | null): string {
  return from ? `n:${from.replace(/\D/g, "")}` : `u:${userId ?? "unknown"}`;
}

export const contactHash = (key: string) => mac("whatsapp-contact", key, 16);
const messageHash = (id: string) => mac("whatsapp-message", id, 22);

/** The verify token Meta must echo when the webhook is subscribed: derived from the server secret, never stored. */
export function webhookVerifyToken(label: string): string {
  return `cdwa_${mac("whatsapp-webhook-verify", label, 32)}`;
}

/** Constant-time check of `X-Hub-Signature-256: sha256=<hex>` over the raw body bytes with the app secret. */
export function signatureValid(rawBody: Uint8Array | string, header: string | null, appSecret: string): boolean {
  if (!header || !appSecret) return false;
  const m = /^sha256=([0-9a-f]{64})$/i.exec(header.trim());
  if (!m) return false;
  const want = createHmac("sha256", appSecret).update(typeof rawBody === "string" ? Buffer.from(rawBody, "utf8") : rawBody).digest();
  const got = Buffer.from(m[1]!.toLowerCase(), "hex");
  return got.length === want.length && timingSafeEqual(got, want);
}

const pad = (sec: number) => String(Math.max(0, Math.floor(sec))).padStart(10, "0");
const KEY_RE = /^(m|s)\/(\d{10})~([A-Za-z0-9_-]{16})~([A-Za-z0-9_-]{22})(?:~([a-z]{1,16}))?$/;

interface RowIndex {
  /** The record key (relative to the label's folder). */
  path: string;
  kind: "m" | "s";
  at: number;
  contact: string;
  message: string;
  status?: string;
}

function parse(key: string): RowIndex | undefined {
  const m = KEY_RE.exec(key);
  if (!m) return undefined;
  return { path: key, kind: m[1] as "m" | "s", at: Number(m[2]) * 1000, contact: m[3]!, message: m[4]!, ...(m[5] ? { status: m[5] } : {}) };
}

const records = (label: string) => serviceRecords(SERVICE, label);

/** Rows of a label, oldest first, after removing expired ones and those beyond the caps. */
export async function listRows(label: string, now = Date.now()): Promise<RowIndex[]> {
  const rec = records(label);
  const rows = (await rec.list()).map(parse).filter((r): r is RowIndex => r !== undefined).sort((a, b) => a.at - b.at || a.path.localeCompare(b.path));
  const keep: RowIndex[] = [];
  const drop: RowIndex[] = [];
  for (const kind of ["m", "s"] as const) {
    const mine = rows.filter((r) => r.kind === kind);
    const fresh = mine.filter((r) => now - r.at <= RETENTION_MS);
    drop.push(...mine.filter((r) => now - r.at > RETENTION_MS));
    const cap = kind === "m" ? INBOX_CAP : STATUS_CAP;
    drop.push(...fresh.slice(0, Math.max(0, fresh.length - cap)));
    keep.push(...fresh.slice(Math.max(0, fresh.length - cap)));
  }
  for (const r of drop) await rec.remove(r.path);
  return keep.sort((a, b) => a.at - b.at || a.path.localeCompare(b.path));
}


/** Store one inbound message. False when it was already stored (a retried delivery). */
export async function recordInbound(label: string, row: InboundRow): Promise<boolean> {
  const sec = Date.parse(row.at) / 1000;
  const key = `m/${pad(sec)}~${contactHash(contactKey(row.from, row.userId))}~${messageHash(row.id)}`;
  const created = await records(label).create(key, { ...row, text: row.text ? row.text.slice(0, MAX_STORED_TEXT) : null });
  if (created) await listRows(label);
  return created;
}

/** Store one status update of a sent message (sent, delivered, read, failed). */
export async function recordStatus(label: string, row: StatusRow, contact: string): Promise<boolean> {
  const status = /^[a-z]{1,16}$/.test(row.status) ? row.status : "other";
  const key = `s/${pad(Date.parse(row.at) / 1000)}~${contactHash(contact)}~${messageHash(row.id)}~${status}`;
  const created = await records(label).create(key, row);
  if (created) await listRows(label);
  return created;
}


export interface WindowInfo {
  lastInboundAt: string | null;
  open: boolean;
  closesAt: string | null;
}

/** The customer service window for one number, from Crossdrive's own records (a listing, no decryption). */
export async function windowFor(label: string, e164: string, now = Date.now()): Promise<WindowInfo> {
  const h = contactHash(contactKey(e164, null));
  const last = (await listRows(label, now)).filter((r) => r.kind === "m" && r.contact === h).pop();
  if (!last) return { lastInboundAt: null, open: false, closesAt: null };
  return { lastInboundAt: new Date(last.at).toISOString(), open: now - last.at < WINDOW_MS, closesAt: new Date(last.at + WINDOW_MS).toISOString() };
}

/** The account's stored app secret, read fresh: the inbox exists only when one is stored. */
export async function inboxEnabled(label: string): Promise<boolean> {
  return whatsappAccountSecret(await serviceAccount(SERVICE, label)) !== undefined;
}

/** The webhook's account: read fresh, only when `label` is a WhatsApp account. */
export function hookAccountOf(label: string): Promise<Account | undefined> {
  return serviceAccount(SERVICE, label);
}

export function whatsappAccountSecret(a: Account | undefined): string | undefined {
  if (!a || a.provider !== "whatsapp") return undefined;
  const s = a.secrets?.appSecret;
  return typeof s === "string" && s.length > 0 ? s : undefined;
}

export interface Conversation {
  contact: string | null;
  userId: string | null;
  name: string | null;
  messages: number;
  lastInboundAt: string;
  windowOpen: boolean;
  windowClosesAt: string;
}

/** Recent conversations, the most recent first (one decryption per conversation). */
export async function conversations(label: string, limit: number, now = Date.now()): Promise<Conversation[]> {
  const rows = (await listRows(label, now)).filter((r) => r.kind === "m");
  const byContact = new Map<string, RowIndex[]>();
  for (const r of rows) byContact.set(r.contact, [...(byContact.get(r.contact) ?? []), r]);
  const latest = [...byContact.values()].map((list) => ({ last: list[list.length - 1]!, count: list.length })).sort((a, b) => b.last.at - a.last.at).slice(0, limit);
  const out: Conversation[] = [];
  for (const { last, count } of latest) {
    const row = await records(label).read<InboundRow>(last.path);
    out.push({
      contact: row?.from ? `+${row.from}` : null,
      userId: row?.userId ?? null,
      name: row?.name ?? null,
      messages: count,
      lastInboundAt: new Date(last.at).toISOString(),
      windowOpen: now - last.at < WINDOW_MS,
      windowClosesAt: new Date(last.at + WINDOW_MS).toISOString(),
    });
  }
  return out;
}

/** Messages and status updates of one conversation, oldest first, at most `limit` of the newest. */
export async function conversation(label: string, key: string, limit: number, now = Date.now()) {
  const h = contactHash(key);
  const rows = (await listRows(label, now)).filter((r) => r.contact === h).slice(-limit);
  const items: (({ direction: "in" } & InboundRow) | ({ direction: "status" } & StatusRow))[] = [];
  for (const r of rows) {
    if (r.kind === "m") {
      const row = await records(label).read<InboundRow>(r.path);
      if (row) items.push({ direction: "in", ...row });
    } else {
      const row = await records(label).read<StatusRow>(r.path);
      if (row) items.push({ direction: "status", ...row });
    }
  }
  return items;
}
