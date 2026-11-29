/**
 * Test double of the guarded MTProto connection (mtproto.ts) and of the sign-in client. No network. It implements the
 * same operations with the same gate (send only to existing chats or saved contacts), records every call, and counts
 * writes by what an operation does (send, markRead).
 */
import { fakeToken } from "../../../testing/fake-token";
import type { RpcConnection, ServiceCreds } from "../../types";
import { describeTelegramError, TelegramUserError, type ChatRef, type DialogItem, type Msg, type Person } from "../api";
import type { LoginClient, LoginOpener } from "../mtproto";

export const FAKE_API_ID = "123456";
export const fakeApiHash = () => fakeToken("", "0123456789abcdef", "0123456789abcdef");
export const fakeSession = () => fakeToken("", "1BQANOTAREALSESSION", "x".repeat(40));

export interface FakeChat extends ChatRef {
  inDialogs: boolean;
  contact: boolean;
  archived?: boolean;
  unread?: number;
  members?: number;
  messages: Msg[];
}

const iso = (n: number) => new Date(Date.UTC(2026, 10, 20, 9, 0, n)).toISOString();

function messages(chatId: string, n: number, from: { id: string; name: string }): Msg[] {
  return Array.from({ length: n }, (_, i) => ({ id: n - i, date: iso(n - i), out: i % 3 === 0, from, text: `message ${n - i} in ${chatId}`, ...(i === 1 ? { media: "photo" } : {}) }));
}

export function defaultChats(): FakeChat[] {
  return [
    { chatId: "1001", type: "user", title: "Alex Example", username: "alex_example", inDialogs: true, contact: true, unread: 2, messages: messages("1001", 30, { id: "1001", name: "Alex Example" }) },
    { chatId: "-2002", type: "group", title: "Family", inDialogs: true, contact: false, unread: 0, members: 5, messages: messages("-2002", 5, { id: "1001", name: "Alex Example" }) },
    { chatId: "-1003003", type: "channel", title: "News channel", username: "newsch", inDialogs: true, contact: false, unread: 9, messages: messages("-1003003", 3, { id: "-1003003", name: "News channel" }) },
    { chatId: "1004", type: "user", title: "Sam Contact", inDialogs: false, contact: true, messages: [] },
    { chatId: "1005", type: "user", title: "Old Friend", inDialogs: true, contact: false, archived: true, messages: messages("1005", 2, { id: "1005", name: "Old Friend" }) },
  ];
}

/** A public username Telegram knows but the account has no chat with: findable, never messageable. */
const STRANGER: Person = { id: "9009", name: "Public Stranger", username: "stranger", contact: false, bot: false };

export interface FakeTelegramUser {
  open: (service: string, creds: ServiceCreds) => Promise<RpcConnection>;
  calls: { op: string; params: Record<string, unknown> }[];
  sent: { chatId: string; text: string; replyTo?: number; messageId: number }[];
  chats: FakeChat[];
  opened: number;
  closed: number;
  loggedOut: boolean;
  /** Make the next call of `op` fail with this Telegram error text (e.g. FLOOD_WAIT_42). */
  failNext(op: string, text: string): void;
  writes(): number;
  session: string;
  apiHash: string;
}

export function fakeTelegramUser(opts: { session?: string; apiHash?: string } = {}): FakeTelegramUser {
  const session = opts.session ?? fakeSession();
  const apiHash = opts.apiHash ?? fakeApiHash();
  const fails = new Map<string, string>();
  let nextId = 5000;
  const f: FakeTelegramUser = {
    calls: [],
    sent: [],
    chats: defaultChats(),
    opened: 0,
    closed: 0,
    loggedOut: false,
    session,
    apiHash,
    failNext: (op, text) => void fails.set(op, text),
    writes: () => f.calls.filter((c) => c.op === "send" || c.op === "markRead").length,
    open: async (_service, creds) => {
      if (creds.secrets.session !== session || creds.secrets.apiHash !== apiHash || f.loggedOut) throw new TelegramUserError(describeTelegramError("AUTH_KEY_UNREGISTERED", "connect"));
      f.opened++;
      let closed = false;
      const find = (id: string) => f.chats.find((c) => c.chatId === id);
      const known = (id: string) => {
        const c = find(id);
        if (!c || (!c.inDialogs && !c.contact)) throw new TelegramUserError(`Chat ${id} is not among this account's chats or contacts.`);
        return c;
      };
      const readable = (c: FakeChat) => {
        if (c.type === "channel") throw new TelegramUserError("Reading posts of broadcast channels is not included.");
      };
      const ref = (c: FakeChat): ChatRef => ({ chatId: c.chatId, type: c.type, title: c.title, ...(c.username ? { username: c.username } : {}) });
      return {
        async call(op, p) {
          if (closed) throw new Error("fake connection already closed");
          f.calls.push({ op, params: p });
          const fail = fails.get(op);
          if (fail) {
            fails.delete(op);
            throw new TelegramUserError(describeTelegramError(fail, op), fail.replace(/_\d+$/, ""));
          }
          const id = String(p.chatId ?? "");
          switch (op) {
            case "me":
              return { id: "777", name: "Owner Person", username: "owner_person" };
            case "dialogs": {
              const all = f.chats.filter((c) => c.inDialogs && (p.archived === true || !c.archived) && (p.unreadOnly !== true || (c.unread ?? 0) > 0));
              const off = Number(p.offset ?? 0);
              const lim = Number(p.limit ?? 20);
              const items: DialogItem[] = all.slice(off, off + lim).map((c) => {
                const last = c.messages[0];
                return { ...ref(c), unread: c.unread ?? 0, mentions: 0, pinned: false, muted: false, archived: c.archived === true, ...(last && c.type !== "channel" ? { lastMessage: { id: last.id, date: last.date, out: last.out, text: last.text } } : {}) };
              });
              return { items, more: all.length > off + lim };
            }
            case "relation": {
              const c = find(id);
              return c ? { inDialogs: c.inDialogs, contact: c.contact, ...(c.inDialogs || c.contact ? { chat: ref(c) } : {}) } : { inDialogs: false, contact: false };
            }
            case "chat": {
              const c = known(id);
              return { ...ref(c), contact: c.contact, inDialogs: c.inDialogs, ...(c.members ? { members: c.members } : {}) };
            }
            case "history": {
              const c = known(id);
              readable(c);
              const lim = Number(p.limit ?? 20);
              const offsetId = Number(p.offsetId ?? 0);
              const list = c.messages.filter((m) => !offsetId || m.id < offsetId).slice(0, lim);
              return { messages: list, nextOffsetId: list.length === lim ? list[list.length - 1]!.id : undefined };
            }
            case "message": {
              const c = known(id);
              readable(c);
              return c.messages.find((m) => m.id === Number(p.messageId)) ?? null;
            }
            case "search": {
              const c = known(id);
              readable(c);
              const list = c.messages.filter((m) => m.text.includes(String(p.query))).slice(0, Number(p.limit ?? 20));
              return { messages: list };
            }
            case "searchGlobal": {
              const list = f.chats.filter((c) => c.type !== "channel").flatMap((c) => c.messages.filter((m) => m.text.includes(String(p.query))).map((m) => ({ ...m, chat: ref(c) })));
              return { messages: list.slice(0, Number(p.limit ?? 20)) };
            }
            case "contacts": {
              const q = String(p.query).toLowerCase();
              const people: Person[] = f.chats
                .filter((c) => c.type === "user" && c.contact && (c.title.toLowerCase().includes(q) || c.username?.includes(q)))
                .map((c) => ({ id: c.chatId, name: c.title, ...(c.username ? { username: c.username } : {}), contact: true, bot: false }));
              if (STRANGER.username!.includes(q) || STRANGER.name.toLowerCase().includes(q)) people.push(STRANGER);
              return { people };
            }
            case "send": {
              const c = known(id);
              if (c.type === "channel") throw new TelegramUserError("Posting to broadcast channels is not included.");
              const messageId = nextId++;
              f.sent.push({ chatId: id, text: String(p.text), messageId, ...(p.replyTo ? { replyTo: Number(p.replyTo) } : {}) });
              return { messageId, chatId: id, title: c.title, date: iso(59) };
            }
            case "markRead": {
              const c = known(id);
              c.unread = 0;
              return { chatId: id, title: c.title, read: true };
            }
            case "logOut":
              f.loggedOut = true;
              return { loggedOut: true };
            default:
              throw new Error(`fake: unknown op ${op}`);
          }
        },
        async close() {
          if (!closed) f.closed++;
          closed = true;
        },
      };
    },
  };
  return f;
}

/** The sign-in client double. Code 12345 is right; `password` is the two-step password when set. */
export interface FakeLogin {
  opener: LoginOpener;
  password?: string;
  /** Make sendCode / signIn / checkPassword fail with a Telegram error text. */
  failNext(step: "sendCode" | "signIn" | "checkPassword", text: string): void;
  steps: string[];
  closed: number;
  session: string;
}

export function fakeLogin(opts: { password?: string; session?: string } = {}): FakeLogin {
  const fails = new Map<string, string>();
  const session = opts.session ?? fakeSession();
  const err = (text: string) => new TelegramUserError(describeTelegramError(text, "login"), text.replace(/_\d+$/, ""));
  const l: FakeLogin = {
    password: opts.password,
    steps: [],
    closed: 0,
    session,
    failNext: (step, text) => void fails.set(step, text),
    opener: async (apiId, apiHash, partial): Promise<LoginClient> => {
      if (String(apiId) !== FAKE_API_ID) throw err("API_ID_INVALID");
      void apiHash;
      const check = (step: string) => {
        l.steps.push(step);
        const t = fails.get(step);
        if (t) {
          fails.delete(step);
          throw err(t);
        }
      };
      const user = { id: "777", name: "Owner Person", username: "owner_person" };
      return {
        async sendCode() {
          check("sendCode");
          return { phoneCodeHash: "hash-abc", via: "app", session: `partial-${partial ?? "new"}` };
        },
        async signIn(_phone, hash, code) {
          check("signIn");
          if (hash !== "hash-abc") throw err("PHONE_CODE_EXPIRED");
          if (code !== "12345") throw err("PHONE_CODE_INVALID");
          if (l.password) throw err("SESSION_PASSWORD_NEEDED");
          return { user, session };
        },
        async checkPassword(pw) {
          check("checkPassword");
          if (pw !== l.password) throw err("PASSWORD_HASH_INVALID");
          return { user, session };
        },
        session: async () => `partial-2fa`,
        async close() {
          l.closed++;
        },
      };
    },
  };
  return l;
}
