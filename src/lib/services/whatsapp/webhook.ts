/**
 * The WhatsApp webhook (BETA), served at /api/hooks/whatsapp/<label> (app/api/hooks/whatsapp/[label]/route.ts).
 *
 * GET: Meta's subscription check. Answers hub.challenge only when hub.mode is "subscribe" and hub.verify_token equals
 * the label's token, which is derived from the server secret (inbox.ts webhookVerifyToken), never chosen or stored.
 * POST: deliveries. The raw body must carry a valid X-Hub-Signature-256 (HMAC-SHA256 with the label's app secret,
 * compared in constant time); anything unsigned or mismatching is refused with 401 before parsing. Only changes whose
 * metadata.phone_number_id is the label's number are kept. Inbound messages and status updates are stored encrypted
 * (inbox.ts); media is recorded as type and id only, never downloaded. Retried deliveries are ignored by message id.
 *
 * A label that is not a WhatsApp account, or has no app secret stored, has no webhook. So that nobody can probe which
 * labels exist, every refusal answers the same 404 "Not found": unknown label, wrong verify token, bad signature.
 * Bodies over MAX_BODY_BYTES are refused (413) before the label is looked up, while reading, never buffered whole.
 * Every answer is plain text with no-store. Handlers never throw: an unexpected failure answers 500, so Meta retries.
 */
import { timingSafeEqual } from "node:crypto";
import { isValidLabel } from "../../config";
import { digitsOf } from "./api";
import { contactKey, hookAccountOf, recordInbound, recordStatus, signatureValid, webhookVerifyToken, whatsappAccountSecret, type InboundRow } from "./inbox";

type Obj = Record<string, unknown>;

/** Meta allows up to 3 MB per delivery. */
export const MAX_BODY_BYTES = 3_500_000;

const plain = (status: number, text: string) => new Response(text, { status, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });

async function hookAccount(label: string) {
  if (!isValidLabel(label)) return undefined;
  const a = await hookAccountOf(label);
  const appSecret = whatsappAccountSecret(a);
  return a && appSecret ? { account: a, appSecret, phoneNumberId: a.service?.config?.phoneNumberId ?? "" } : undefined;
}

export async function handleVerify(req: Request, label: string): Promise<Response> {
  try {
    if (!(await hookAccount(label))) return plain(404, "Not found");
    const q = new URL(req.url).searchParams;
    const challenge = q.get("hub.challenge") ?? "";
    if (q.get("hub.mode") !== "subscribe" || !sameText(q.get("hub.verify_token") ?? "", webhookVerifyToken(label)) || !/^[A-Za-z0-9_-]{1,200}$/.test(challenge)) return plain(404, "Not found");
    return plain(200, challenge);
  } catch {
    return plain(500, "Error");
  }
}

function sameText(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** The raw body bytes, or undefined once more than `max` bytes arrived (the rest is not read). */
export async function readCapped(req: Request, max: number): Promise<Uint8Array | undefined> {
  if (!req.body) return new Uint8Array();
  const reader = req.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => undefined);
      return undefined;
    }
    parts.push(value);
  }
  return Buffer.concat(parts);
}

const TEXT_TYPES = ["text", "button", "interactive", "reaction"];
const MEDIA_TYPES = ["image", "video", "audio", "document", "sticker", "voice"];

function str(v: unknown): string | null {
  return typeof v === "string" && v.length > 0 ? v : null;
}

/** One inbound message of a delivery, as stored. */
export function inboundRow(m: Obj, contacts: Obj[]): InboundRow | undefined {
  const id = str(m.id);
  if (!id || !/^wamid\./.test(id)) return undefined;
  const from = str(m.from);
  const userId = str(m.from_user_id);
  const c = contacts.find((x) => (from && x.wa_id === from) || (userId && x.user_id === userId)) ?? contacts[0];
  const type = str(m.type) ?? "unknown";
  const sec = Number(m.timestamp);
  const at = Number.isFinite(sec) && sec > 0 ? new Date(sec * 1000).toISOString() : new Date().toISOString();
  let text: string | null = null;
  const body = m[type] as Obj | undefined;
  if (type === "text") text = str((body as { body?: unknown } | undefined)?.body);
  else if (type === "button") text = str((body as { text?: unknown } | undefined)?.text);
  else if (type === "interactive") {
    const r = (body?.button_reply ?? body?.list_reply) as { title?: unknown } | undefined;
    text = str(r?.title);
  } else if (type === "reaction") text = str((body as { emoji?: unknown } | undefined)?.emoji);
  else if (MEDIA_TYPES.includes(type)) text = str((body as { caption?: unknown } | undefined)?.caption);
  const mediaId = MEDIA_TYPES.includes(type) ? str((body as { id?: unknown } | undefined)?.id) : null;
  return {
    id,
    from: from ? digitsOf(from) : null,
    userId,
    name: str((c?.profile as { name?: unknown } | undefined)?.name),
    at,
    type: TEXT_TYPES.includes(type) || MEDIA_TYPES.includes(type) ? type : type.slice(0, 32),
    text,
    mediaId,
    replyTo: str((m.context as { id?: unknown } | undefined)?.id),
  };
}

export interface DeliveryCounts {
  messages: number;
  duplicates: number;
  statuses: number;
  ignored: number;
}

/** Store what a verified delivery carries for `phoneNumberId`; changes for other numbers are counted as ignored. */
export async function ingest(label: string, phoneNumberId: string, payload: unknown): Promise<DeliveryCounts> {
  const counts: DeliveryCounts = { messages: 0, duplicates: 0, statuses: 0, ignored: 0 };
  const p = payload as { object?: unknown; entry?: unknown };
  if (p?.object !== "whatsapp_business_account" || !Array.isArray(p.entry)) return { ...counts, ignored: 1 };
  for (const entry of p.entry as Obj[]) {
    for (const change of (Array.isArray(entry?.changes) ? entry.changes : []) as Obj[]) {
      const value = (change?.value ?? {}) as Obj;
      const meta = (value.metadata ?? {}) as Obj;
      if (change?.field !== "messages" || !phoneNumberId || String(meta.phone_number_id ?? "") !== phoneNumberId) {
        counts.ignored++;
        continue;
      }
      const contacts = (Array.isArray(value.contacts) ? value.contacts : []) as Obj[];
      for (const m of (Array.isArray(value.messages) ? value.messages : []) as Obj[]) {
        const row = inboundRow(m, contacts);
        if (!row) {
          counts.ignored++;
          continue;
        }
        if (await recordInbound(label, row)) counts.messages++;
        else counts.duplicates++;
      }
      for (const s of (Array.isArray(value.statuses) ? value.statuses : []) as Obj[]) {
        const id = str(s.id);
        const status = str(s.status);
        if (!id || !status) {
          counts.ignored++;
          continue;
        }
        const recipient = str(s.recipient_id);
        const sec = Number(s.timestamp);
        const pricing = (s.pricing ?? {}) as Obj;
        const err = (Array.isArray(s.errors) ? s.errors[0] : undefined) as Obj | undefined;
        const created = await recordStatus(
          label,
          {
            id,
            status,
            at: Number.isFinite(sec) && sec > 0 ? new Date(sec * 1000).toISOString() : new Date().toISOString(),
            to: recipient ? digitsOf(recipient).slice(-4) : null,
            errorCode: typeof err?.code === "number" ? err.code : null,
            billable: typeof pricing.billable === "boolean" ? pricing.billable : null,
            category: str(pricing.category),
          },
          contactKey(recipient, str(s.recipient_user_id)),
        );
        if (created) counts.statuses++;
        else counts.duplicates++;
      }
    }
  }
  return counts;
}

const SIGNATURE_RE = /^sha256=[0-9a-f]{64}$/i;

export async function handleDelivery(req: Request, label: string): Promise<Response> {
  try {
    const len = Number(req.headers.get("content-length") ?? "0");
    if (len > MAX_BODY_BYTES) return plain(413, "Too large");
    const raw = await readCapped(req, MAX_BODY_BYTES);
    if (!raw) return plain(413, "Too large");
    // Meta always signs: an absent or malformed signature is refused before the store is touched.
    const signature = req.headers.get("x-hub-signature-256");
    if (!signature || !SIGNATURE_RE.test(signature)) return plain(404, "Not found");
    const hook = await hookAccount(label);
    if (!hook || !signatureValid(raw, signature, hook.appSecret)) return plain(404, "Not found");
    let payload: unknown;
    try {
      payload = JSON.parse(new TextDecoder().decode(raw));
    } catch {
      return plain(400, "Bad JSON");
    }
    await ingest(label, hook.phoneNumberId, payload);
    return plain(200, "OK");
  } catch {
    return plain(500, "Error");
  }
}
