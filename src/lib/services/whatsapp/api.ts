/**
 * WhatsApp Business Platform (Cloud API) helpers. Every call goes through the kit's ServiceApi to graph.facebook.com,
 * pinned to one Graph API version. Graph answers errors as `{ error: { message, type, code, error_data: { details },
 * fbtrace_id } }` (often with HTTP 400 even for throttling), so graph() reads the code and maps it to a plain sentence.
 * Docs: https://developers.facebook.com/documentation/business-messaging/whatsapp/support/error-codes
 */
import { z } from "zod";
import type { ServiceApi } from "../http";

export const GRAPH_VERSION = "v27.0";
export const GRAPH_HOST = "graph.facebook.com";
export const GRAPH_API = `https://${GRAPH_HOST}/${GRAPH_VERSION}`;
export const MAX_TEXT = 4096;
export const MAX_CAPTION = 1024;
export const WINDOW_MS = 24 * 3_600_000;

type Obj = Record<string, unknown>;

export const digitsId = /^\d{5,25}$/;

export const e164Arg = z
  .string()
  .trim()
  .regex(/^\+[1-9]\d{6,14}$/, "an E.164 phone number: + then country code and number, digits only (e.g. +14155550123)")
  .describe("Recipient's WhatsApp number in E.164 form: + then country code and number, digits only (e.g. +14155550123)");

export const messageIdArg = z
  .string()
  .trim()
  .regex(/^wamid\.[A-Za-z0-9_=+/-]{8,200}$/, "a WhatsApp message id (starts with wamid.)")
  .describe("WhatsApp message id (wamid.…), as whatsapp_inbox shows it");

/** "+14155550123" -> "…0123": the only form a number takes in audit entries. */
export function maskNumber(n: string): string {
  const d = n.replace(/\D/g, "");
  return `…${d.slice(-4)}`;
}

export function digitsOf(n: string): string {
  return n.replace(/\D/g, "");
}

export class WhatsAppError extends Error {
  constructor(
    message: string,
    public readonly code: number,
    public readonly status: number,
  ) {
    super(message);
    this.name = "WhatsAppError";
  }
}

const TEMPLATE_ERRORS: Record<number, string> = {
  132000: "the number of parameter values does not match the template's placeholders",
  132001: "the template does not exist in that language or is not approved",
  132005: "the translated text is too long",
  132007: "the template content violates a WhatsApp policy",
  132012: "parameter values are formatted incorrectly for the template",
  132015: "the template is paused because of low quality",
  132016: "the template was paused too often and is now permanently disabled",
};

/** Map a Graph error body to a plain sentence. Never includes the token (the kit redacts it again anyway). */
export function graphFailure(what: string, status: number, body: unknown, retryAfter?: string | null): WhatsAppError {
  const e = ((body as Obj | undefined)?.error ?? {}) as { message?: unknown; code?: unknown; error_subcode?: unknown; error_data?: { details?: unknown } };
  const code = typeof e.code === "number" ? e.code : 0;
  const msg = [e.message, e.error_data?.details].filter((x): x is string => typeof x === "string" && x.length > 0).join(": ").slice(0, 300) || `HTTP ${status}`;
  const tail = ` (${status}${code ? `, code ${code}` : ""}: ${msg})`;
  const fail = (text: string) => new WhatsAppError(`WhatsApp: ${text}${tail}`, code, status);
  if (code === 190 || status === 401) return fail("the access token was rejected or has expired; replace it on /connect with a current System User token. Nothing was done.");
  if (code === 10 || code === 200 || (code >= 200 && code <= 299) || status === 403) {
    return fail(`the token lacks a permission for ${what}. A System User token needs whatsapp_business_messaging (to send) and whatsapp_business_management (to read the number and templates), with this app and WhatsApp account assigned to the System User. Nothing was done.`);
  }
  if (code === 131047) return fail("the recipient is outside the 24-hour customer service window; send an approved template (whatsapp_template_send) instead. Nothing was sent.");
  if (code === 131026) return fail("WhatsApp could not deliver to this number (it may not be on WhatsApp, may use an old app version, or has not accepted the latest terms). Nothing was delivered.");
  if (code === 131056) return fail("too many messages to this recipient in a short time (pair rate limit); wait before sending to them again.");
  if (code === 130429 || code === 80007 || code === 4 || status === 429) {
    return fail(`WhatsApp is rate limiting this ${code === 80007 ? "WhatsApp account" : code === 4 ? "app" : "number"}${retryAfter ? `; it asks to wait ${retryAfter} seconds` : ""}. Nothing was sent; try again later.`);
  }
  if (code in TEMPLATE_ERRORS) return fail(`template error: ${TEMPLATE_ERRORS[code]}.`);
  if (code === 133010) return fail("this business phone number is not registered on the Cloud API.");
  if (code === 131042) return fail("there is a problem with the WhatsApp account's payment method (WhatsApp Manager, Billing).");
  if (code === 368) return fail("the WhatsApp Business Account is restricted or disabled for a policy violation.");
  if (code === 131048 || code === 131049) return fail("WhatsApp held this message back (spam or ecosystem-engagement limits on this number).");
  if (status === 404 || (code === 100 && e.error_subcode === 33)) return fail(`${what}: not found, or the token cannot see it. Check the phone number id and WhatsApp account id.`);
  return fail(`${what} failed.`);
}

/** One Graph call. GET with a query, or POST with a JSON body. Resolves to the parsed JSON. */
export async function graph<T = Obj>(api: ServiceApi, what: string, path: string, opts: { query?: Record<string, string | number | undefined>; json?: unknown } = {}): Promise<T> {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(opts.query ?? {})) if (v !== undefined) q.set(k, String(v));
  const qs = q.toString();
  const target = qs ? `${path}?${qs}` : path;
  const res = opts.json !== undefined ? await api.fetch(target, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(opts.json) }) : await api.fetch(target);
  const text = await res.text();
  let j: unknown;
  try {
    j = text ? JSON.parse(text) : {};
  } catch {
    throw new WhatsAppError(`WhatsApp ${what}: unexpected answer (HTTP ${res.status}).`, 0, res.status);
  }
  if (!res.ok || (j as Obj).error) throw graphFailure(what, res.status, j, res.headers.get("retry-after"));
  return j as T;
}

export interface PhoneNumber {
  id: string;
  display_phone_number?: string;
  verified_name?: string;
  quality_rating?: string;
  whatsapp_business_manager_messaging_limit?: string;
  status?: string;
  name_status?: string;
  code_verification_status?: string;
  platform_type?: string;
  throughput?: { level?: string };
  health_status?: { can_send_message?: string; entities?: { entity_type?: string; id?: string; can_send_message?: string; errors?: { error_code?: number; error_description?: string; possible_solution?: string }[]; additional_info?: string[] }[] };
}

export const PHONE_FIELDS = "id,display_phone_number,verified_name,quality_rating,whatsapp_business_manager_messaging_limit,status,name_status,code_verification_status,platform_type,throughput,health_status";

export async function getPhoneNumber(api: ServiceApi, phoneNumberId: string, fields = PHONE_FIELDS): Promise<PhoneNumber> {
  return graph<PhoneNumber>(api, "reading the phone number", phoneNumberId, { query: { fields } });
}

/** Whether the phone number id is one of the WhatsApp account's numbers (follows up to 5 pages). */
export async function numberInWaba(api: ServiceApi, wabaId: string, phoneNumberId: string): Promise<boolean> {
  let after: string | undefined;
  for (let page = 0; page < 5; page++) {
    const r = await graph<{ data?: { id?: string }[]; paging?: { cursors?: { after?: string }; next?: string } }>(api, "listing the WhatsApp account's phone numbers", `${wabaId}/phone_numbers`, { query: { fields: "id", limit: 100, after } });
    if ((r.data ?? []).some((p) => p.id === phoneNumberId)) return true;
    after = r.paging?.next ? r.paging.cursors?.after : undefined;
    if (!after) return false;
  }
  return false;
}

/** The checks every send runs in plan(): the number is connected and WhatsApp says it can send. */
export async function checkSender(api: ServiceApi, phoneNumberId: string): Promise<PhoneNumber> {
  const p = await getPhoneNumber(api, phoneNumberId, "id,display_phone_number,verified_name,status,health_status");
  if (p.status && !["CONNECTED", "FLAGGED"].includes(p.status)) throw new Error(`The business number ${p.display_phone_number ?? phoneNumberId} has status ${p.status}; it must be CONNECTED to send. Nothing was done.`);
  if (p.health_status?.can_send_message === "BLOCKED") {
    const why = (p.health_status.entities ?? []).flatMap((e) => e.errors ?? []).map((x) => x.error_description).filter(Boolean).join("; ");
    throw new Error(`WhatsApp reports that this number cannot send messages right now (health status BLOCKED${why ? `: ${why.slice(0, 200)}` : ""}). Nothing was done.`);
  }
  return p;
}

export function senderName(p: PhoneNumber): string {
  return [p.verified_name, p.display_phone_number].filter(Boolean).join(", ") || p.id;
}

export interface SendResult {
  contacts?: { input?: string; wa_id?: string }[];
  messages?: { id?: string; message_status?: string }[];
}

export function sentResult(r: SendResult, to: string, extra: Obj = {}) {
  return { to, waId: r.contacts?.[0]?.wa_id ?? null, messageId: r.messages?.[0]?.id ?? null, messageStatus: r.messages?.[0]?.message_status ?? null, ...extra };
}

export const PRICING_URL = "https://developers.facebook.com/documentation/business-messaging/whatsapp/pricing";
