/**
 * In-memory fake of the Bot API methods the telegram_* tools use (api.telegram.org only). Like Telegram it takes the
 * token in the path (`/bot<token>/<method>`), accepts parameters in the query string or a JSON body, answers
 * `{ok:true,result}` or `{ok:false,error_code,description,parameters}`. Every request is recorded.
 *
 * Bot 700000001 @crossdrive_test_bot. Chats: -1001000000001 channel @acmenews (bot administrator: post, edit),
 * -1001000000002 supergroup "Acme team" (bot administrator: pin), -1001000000003 channel @othernews (bot not a member),
 * 4242 private chat with Alice. Three pending updates.
 */
import { fakeToken } from "../../../testing/fake-token";

type Obj = Record<string, unknown>;

export const TELEGRAM_TOKEN = fakeToken(":", "700000001", "AAFakeTelegramBotTokenForTests_0001x");
export const BOT_ID = 700000001;
export const CHANNEL = -1001000000001;
export const GROUP = -1001000000002;
export const FOREIGN = -1001000000003;
export const ALICE = 4242;

export interface FakeTgRequest {
  httpMethod: string;
  method: string;
  token: string;
  params: Obj;
  url: string;
}

export interface FakeTelegram {
  fetch: typeof fetch;
  requests: FakeTgRequest[];
  hosts: Set<string>;
  /** Requests to methods that change something (send*, edit*, pin*, set*, delete*, ...), whatever the HTTP verb. */
  writes(): FakeTgRequest[];
  /** Confirmations: getUpdates calls that carried an offset. */
  confirms(): FakeTgRequest[];
  sent: Obj[];
  chats: Map<number, Obj>;
  members: Map<string, Obj>;
  updates: Obj[];
  webhookUrl: string;
  /** The next N requests answer 429 with this retry_after. */
  throttle: { count: number; retryAfter: number };
}

const READS = new Set(["getme", "getwebhookinfo", "getchat", "getchatmembercount", "getchatmember", "getchatadministrators", "getupdates"]);

export function fakeTelegram(): FakeTelegram {
  const requests: FakeTgRequest[] = [];
  const hosts = new Set<string>();
  const sent: Obj[] = [];
  let nextId = 500;
  const bot = { id: BOT_ID, is_bot: true, first_name: "Crossdrive test", username: "crossdrive_test_bot", can_join_groups: true, can_read_all_group_messages: false, supports_inline_queries: false };
  const alice = { id: ALICE, is_bot: false, first_name: "Alice", username: "alice" };
  const chats = new Map<number, Obj>([
    [CHANNEL, { id: CHANNEL, type: "channel", title: "Acme news", username: "acmenews", description: "Company news" }],
    [GROUP, { id: GROUP, type: "supergroup", title: "Acme team" }],
    [FOREIGN, { id: FOREIGN, type: "channel", title: "Other news", username: "othernews" }],
    [ALICE, { id: ALICE, type: "private", first_name: "Alice", username: "alice" }],
  ]);
  const members = new Map<string, Obj>([
    [`${CHANNEL}:${BOT_ID}`, { status: "administrator", user: bot, can_post_messages: true, can_edit_messages: true, can_delete_messages: false }],
    [`${GROUP}:${BOT_ID}`, { status: "administrator", user: bot, can_pin_messages: true, can_delete_messages: false }],
    [`${CHANNEL}:${ALICE}`, { status: "creator", user: alice }],
    [`${GROUP}:${ALICE}`, { status: "creator", user: alice, custom_title: "Founder" }],
  ]);
  const updates: Obj[] = [
    { update_id: 9001, channel_post: { message_id: 10, date: 1764400000, chat: chats.get(CHANNEL), text: "Launch is on Monday" } },
    { update_id: 9002, message: { message_id: 77, date: 1764400100, chat: chats.get(GROUP), from: alice, text: "/status please" } },
    { update_id: 9003, message: { message_id: 3, date: 1764400200, chat: chats.get(ALICE), from: alice, photo: [{ file_id: "f" }], caption: "Receipt" } },
  ];

  const ok = (result: unknown) => Response.json({ ok: true, result });
  const err = (code: number, description: string, parameters?: Obj) => Response.json({ ok: false, error_code: code, description, ...(parameters ? { parameters } : {}) }, { status: code });

  const resolve = (v: unknown): Obj | undefined => {
    const s = String(v ?? "");
    if (s.startsWith("@")) return [...chats.values()].find((c) => String(c.username ?? "").toLowerCase() === s.slice(1).toLowerCase());
    return chats.get(Number(s));
  };

  const f: FakeTelegram = {
    requests,
    hosts,
    sent,
    chats,
    members,
    updates,
    webhookUrl: "",
    throttle: { count: 0, retryAfter: 1 },
    writes: () => requests.filter((r) => !READS.has(r.method)),
    confirms: () => requests.filter((r) => r.method === "getupdates" && r.params.offset !== undefined),
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
      hosts.add(u.hostname);
      const m = /^\/bot([^/]+)\/([A-Za-z]+)$/.exec(u.pathname);
      const httpMethod = (init?.method ?? "GET").toUpperCase();
      const params: Obj = Object.fromEntries(u.searchParams.entries());
      if (typeof init?.body === "string" && init.body) Object.assign(params, JSON.parse(init.body) as Obj);
      const method = (m?.[2] ?? "").toLowerCase();
      requests.push({ httpMethod, method, token: m?.[1] ?? "", params, url: u.toString() });
      if (u.hostname !== "api.telegram.org" || !m) return err(404, "Not Found");
      if (m[1] !== TELEGRAM_TOKEN) return err(401, "Unauthorized");
      if (f.throttle.count > 0) {
        f.throttle.count--;
        return err(429, `Too Many Requests: retry after ${f.throttle.retryAfter}`, { retry_after: f.throttle.retryAfter });
      }
      const chat = params.chat_id !== undefined ? resolve(params.chat_id) : undefined;
      const needChat = () => (chat ? undefined : err(400, "Bad Request: chat not found"));
      const botIn = (c: Obj | undefined) => (c ? members.get(`${String(c.id)}:${BOT_ID}`) : undefined);
      const visible = (c: Obj) => c.type === "private" || botIn(c) !== undefined;
      switch (method) {
        case "getme":
          return ok(bot);
        case "getwebhookinfo":
          return ok({ url: f.webhookUrl, has_custom_certificate: false, pending_update_count: f.webhookUrl ? 5 : updates.length });
        case "getchat":
          return needChat() ?? (visible(chat!) ? ok(chat) : err(403, "Forbidden: bot is not a member of the channel chat"));
        case "getchatmembercount":
          return needChat() ?? (visible(chat!) ? ok(chat!.type === "channel" ? 1200 : 14) : err(403, "Forbidden: bot is not a member of the channel chat"));
        case "getchatmember": {
          if (needChat()) return needChat()!;
          if (!visible(chat!)) return err(403, "Forbidden: bot is not a member of the channel chat");
          const mem = members.get(`${String(chat!.id)}:${String(params.user_id)}`);
          return mem ? ok(mem) : ok({ status: "left", user: { id: Number(params.user_id), is_bot: false, first_name: "?" } });
        }
        case "getchatadministrators":
          if (needChat()) return needChat()!;
          if (!visible(chat!)) return err(403, "Forbidden: bot is not a member of the channel chat");
          return ok([...members.entries()].filter(([k, v]) => k.startsWith(`${String(chat!.id)}:`) && ["administrator", "creator"].includes(String(v.status))).map(([, v]) => v));
        case "getupdates": {
          if (f.webhookUrl) return err(409, "Conflict: can't use getUpdates method while webhook is active; use deleteWebhook to delete the webhook first");
          if (params.offset !== undefined) {
            const off = Number(params.offset);
            for (let i = updates.length - 1; i >= 0; i--) if ((updates[i]!.update_id as number) < off) updates.splice(i, 1);
          }
          return ok(updates.slice(0, Number(params.limit ?? 100)));
        }
        case "sendmessage":
        case "sendphoto":
        case "senddocument": {
          if (httpMethod !== "POST") return err(400, "test: writes must be POST");
          if (needChat()) return needChat()!;
          if (!visible(chat!)) return err(403, "Forbidden: bot is not a member of the channel chat");
          if (method === "sendmessage" && !params.text) return err(400, "Bad Request: message text is empty");
          if (params.parse_mode === "HTML" && /<(?!\/?(b|i|code|a)( href="https:\/\/[^"]+")?>)/.test(String(params.text ?? params.caption ?? ""))) return err(400, "Bad Request: can't parse entities");
          const msg = { message_id: nextId++, date: 1764500000, chat, ...(params.text ? { text: params.text } : {}), ...(params.caption ? { caption: params.caption } : {}) };
          sent.push({ method, ...params, message_id: msg.message_id });
          return ok(msg);
        }
        case "editmessagetext":
          if (needChat()) return needChat()!;
          if (Number(params.message_id) < 500 && chat!.type !== "channel") return err(400, "Bad Request: message can't be edited");
          sent.push({ method, ...params });
          return ok({ message_id: Number(params.message_id), date: 1764500000, chat, text: params.text });
        case "pinchatmessage":
          if (needChat()) return needChat()!;
          sent.push({ method, ...params });
          return ok(true);
        default:
          return err(404, "Not Found: method not found");
      }
    }) as typeof fetch,
  };
  return f;
}
