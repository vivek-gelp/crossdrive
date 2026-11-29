/**
 * In-memory fake of the Graph API surface the whatsapp_* tools use (graph.facebook.com, version v27.0 only). Bearer
 * WHATSAPP_TOKEN is accepted; anything else answers 401 with Graph error 190. Graph errors have the shape
 * `{ error: { message, type, code, error_data: { details }, fbtrace_id } }`. Every request is recorded.
 *
 * Business number PHONE_ID (+1 555 010 0001, "Acme Solar", GREEN, TIER_250, CONNECTED) in WABA_ID, plus OTHER_PHONE_ID
 * that belongs to another account. Templates: order_update (utility, approved: text header {{1}}, body {{1}} {{2}},
 * a link button ending in a variable), welcome_named (marketing, approved, named body), brochure (marketing, approved,
 * document header), spring_offer (marketing, pending), login_code (authentication, approved, copy-code button).
 */
import { fakeToken } from "../../../testing/fake-token";

type Obj = Record<string, unknown>;

export const WHATSAPP_TOKEN = fakeToken("", "EAA", "FakeWhatsAppSystemUserTokenForTests0001xyzABC");
export const APP_SECRET = fakeToken("", "0123456789abcdef", "fedcba9876543210");
export const PHONE_ID = "106540352242922";
export const OTHER_PHONE_ID = "106540352240000";
export const WABA_ID = "102290129340398";
export const CUSTOMER = "+14155550123";
export const STRANGER = "+14155550999";
export const VERSION = "v27.0";

export interface FakeWaRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  auth: string | null;
  body?: Obj;
}

export interface FakeWhatsApp {
  fetch: typeof fetch;
  requests: FakeWaRequest[];
  hosts: Set<string>;
  /** POSTs to /<phone>/messages (sends and read receipts). */
  writes(): FakeWaRequest[];
  sent: Obj[];
  templates: Obj[];
  phone: Obj;
  /** Recipients whose window Meta considers closed (answers 131047 to free-form messages). */
  closed: Set<string>;
  /** The next N requests answer 429 with this Retry-After (seconds), or a Graph throttling code. */
  throttle: { count: number; retryAfter: number; code?: number };
  /** Answer the next request with this Graph error. */
  failNext?: { status: number; code: number; message: string };
}

const body = (text: string) => ({ type: "BODY", text });

export function fakeWhatsApp(): FakeWhatsApp {
  const requests: FakeWaRequest[] = [];
  const hosts = new Set<string>();
  const sent: Obj[] = [];
  let nextId = 1;
  const templates: Obj[] = [
    {
      id: "9001",
      name: "order_update",
      language: "en_US",
      category: "UTILITY",
      status: "APPROVED",
      parameter_format: "POSITIONAL",
      components: [
        { type: "HEADER", format: "TEXT", text: "Order {{1}}" },
        body("Hi {{1}}, your order is {{2}}."),
        { type: "FOOTER", text: "Acme Solar" },
        { type: "BUTTONS", buttons: [{ type: "URL", text: "Track", url: "https://acme.example.com/track/{{1}}" }, { type: "QUICK_REPLY", text: "Thanks" }] },
      ],
    },
    { id: "9002", name: "welcome_named", language: "en_US", category: "MARKETING", status: "APPROVED", parameter_format: "NAMED", components: [body("Welcome {{first_name}} to {{company}}!")] },
    { id: "9003", name: "brochure", language: "de", category: "MARKETING", status: "APPROVED", parameter_format: "POSITIONAL", components: [{ type: "HEADER", format: "DOCUMENT" }, body("Unser Katalog.")] },
    { id: "9004", name: "spring_offer", language: "en_US", category: "MARKETING", status: "PENDING", parameter_format: "POSITIONAL", components: [body("Spring sale: {{1}} off")] },
    { id: "9005", name: "login_code", language: "en_US", category: "AUTHENTICATION", status: "APPROVED", parameter_format: "POSITIONAL", components: [body("{{1}} is your code."), { type: "BUTTONS", buttons: [{ type: "OTP", otp_type: "COPY_CODE", text: "Copy code" }] }] },
  ];
  const phone: Obj = {
    id: PHONE_ID,
    display_phone_number: "+1 555-010-0001",
    verified_name: "Acme Solar",
    quality_rating: "GREEN",
    whatsapp_business_manager_messaging_limit: "TIER_250",
    status: "CONNECTED",
    name_status: "APPROVED",
    code_verification_status: "VERIFIED",
    platform_type: "CLOUD_API",
    throughput: { level: "STANDARD" },
    health_status: { can_send_message: "AVAILABLE", entities: [{ entity_type: "PHONE_NUMBER", id: PHONE_ID, can_send_message: "AVAILABLE" }, { entity_type: "WABA", id: WABA_ID, can_send_message: "AVAILABLE" }] },
  };
  const err = (status: number, code: number, message: string, extra: Obj = {}, headers: Record<string, string> = {}) =>
    Response.json({ error: { message, type: "OAuthException", code, error_data: { messaging_product: "whatsapp", details: message }, fbtrace_id: "Atrace", ...extra } }, { status, headers });

  const f: FakeWhatsApp = {
    requests,
    hosts,
    sent,
    templates,
    phone,
    closed: new Set(),
    throttle: { count: 0, retryAfter: 1 },
    writes: () => requests.filter((r) => r.method !== "GET" && r.method !== "HEAD"),
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
      hosts.add(u.hostname);
      const method = (init?.method ?? "GET").toUpperCase();
      const h = new Headers(init?.headers);
      const req: FakeWaRequest = { method, path: u.pathname, query: u.searchParams, auth: h.get("authorization") };
      if (typeof init?.body === "string" && init.body) req.body = JSON.parse(init.body) as Obj;
      requests.push(req);
      if (u.hostname !== "graph.facebook.com") return err(404, 100, "unknown host");
      if (req.auth !== `Bearer ${WHATSAPP_TOKEN}`) return err(401, 190, "Error validating access token: The session has been invalidated.");
      if (f.throttle.count > 0) {
        f.throttle.count--;
        return f.throttle.code ? err(400, f.throttle.code, "(#130429) Rate limit hit") : err(429, 130429, "Rate limit hit", {}, { "Retry-After": String(f.throttle.retryAfter) });
      }
      if (f.failNext) {
        const x = f.failNext;
        f.failNext = undefined;
        return err(x.status, x.code, x.message);
      }
      const parts = u.pathname.split("/").filter(Boolean);
      if (parts[0] !== VERSION) return err(400, 2635, "unsupported version");
      const [, node, edge] = parts;
      if (method === "GET" && node === PHONE_ID && !edge) return Response.json(phone);
      if (method === "GET" && node === OTHER_PHONE_ID && !edge) return Response.json({ ...phone, id: OTHER_PHONE_ID, display_phone_number: "+1 555-010-0002" });
      if (method === "GET" && node === WABA_ID && edge === "phone_numbers") return Response.json({ data: [{ id: PHONE_ID }], paging: { cursors: { before: "b", after: "a" } } });
      if (method === "GET" && node === PHONE_ID && edge === "whatsapp_business_profile") {
        return Response.json({ data: [{ messaging_product: "whatsapp", about: "Solar for homes", description: "Installers since 2010", address: "1 Sun St", email: "hello@acme.example.com", websites: ["https://acme.example.com"], vertical: "OTHER" }] });
      }
      if (method === "GET" && node === WABA_ID && edge === "message_templates") {
        const q = u.searchParams;
        let list = templates.filter(
          (t) =>
            (!q.get("name") || String(t.name).includes(q.get("name")!)) &&
            (!q.get("status") || q.get("status")!.toUpperCase() === t.status) &&
            (!q.get("category") || q.get("category") === t.category) &&
            (!q.get("language") || q.get("language") === t.language),
        );
        const start = Number(q.get("after") ?? 0);
        const limit = Number(q.get("limit") ?? 25);
        const more = start + limit < list.length;
        list = list.slice(start, start + limit);
        return Response.json({ data: list, paging: { cursors: { before: String(start), after: String(start + limit) }, ...(more ? { next: `https://graph.facebook.com/${VERSION}/${WABA_ID}/message_templates?after=${start + limit}` } : {}) } });
      }
      if (method === "POST" && node === PHONE_ID && edge === "messages") {
        const b = req.body ?? {};
        if (b.messaging_product !== "whatsapp") return err(400, 100, "(#100) The parameter messaging_product is required.");
        if (b.status === "read") return /^wamid\./.test(String(b.message_id)) ? Response.json({ success: true }) : err(400, 100, "(#100) Invalid parameter");
        const to = String(b.to ?? "");
        if (!/^\+?\d{7,15}$/.test(to)) return err(400, 131009, "(#131009) Parameter value is not valid");
        if (b.type === "template") {
          const t = b.template as { name?: string; language?: { code?: string }; components?: Obj[] };
          const tpl = templates.find((x) => x.name === t.name && x.language === t.language?.code);
          if (!tpl || tpl.status !== "APPROVED") return err(400, 132001, "(#132001) Template name does not exist in the translation");
        } else {
          if (f.closed.has(to)) return err(400, 131047, "Re-engagement message");
          if (b.type === "text" && !(b.text as Obj | undefined)?.body) return err(400, 131008, "(#131008) Required parameter is missing");
          if ((b.type === "image" || b.type === "document") && !String((b[b.type as string] as Obj | undefined)?.link ?? "").startsWith("https://")) return err(400, 131009, "(#131009) Parameter value is not valid");
        }
        const id = `wamid.HBgLMTQxNTU1NTAxMjMVAgARGBI${String(nextId++).padStart(6, "0")}A`;
        sent.push({ ...b, id });
        return Response.json({ messaging_product: "whatsapp", contacts: [{ input: to, wa_id: to.replace(/\D/g, "") }], messages: [{ id, ...(b.type === "template" ? { message_status: "accepted" } : {}) }] });
      }
      return err(400, 100, `Unsupported request - method type: ${method.toLowerCase()}`, { error_subcode: 33 });
    }) as typeof fetch,
  };
  return f;
}
