/**
 * The guarded MTProto module: the only code that talks to Telegram for personal accounts. It uses mtcute
 * (@mtcute/node, MIT) and offers exactly the operations named in api.ts; the kit's rpc.ts decides which of them a
 * step may call. Every connection is one serverless request long: import the stored session into an in-memory
 * store, connect over TCP, run the operation(s), destroy. Updates are disabled, flood waits and internal errors are
 * never retried automatically (a send is never repeated behind the owner's back), and every Telegram error is turned
 * into plain words without the session or api hash.
 *
 * The library is loaded lazily, so importing the service registry never loads it (tests swap the whole connection
 * for testing/fakeTelegramUser.ts via setRpcOpener, and the login client via setLoginOpener).
 */
import { VERSION } from "../../config";
import type { RpcConnection, ServiceCreds } from "../types";
import {
  capText,
  describeTelegramError,
  DIALOG_OFFSET_MAX,
  DIALOG_SCAN_MAX,
  TelegramUserError,
  type ChatInfo,
  type ChatRef,
  type ChatType,
  type DialogItem,
  type Me,
  type Msg,
  type Person,
  type Relation,
} from "./api";

type Mtcute = typeof import("@mtcute/node");
type Client = InstanceType<Mtcute["TelegramClient"]>;
type Peer = Awaited<ReturnType<Client["getChat"]>> | Awaited<ReturnType<Client["getMe"]>>;
type Message = Awaited<ReturnType<Client["getHistory"]>>[number];

export const CONNECT_TIMEOUT_MS = 10_000;
export const OP_TIMEOUT_MS = 20_000;
const CLOSE_TIMEOUT_MS = 3_000;

let lib: Promise<Mtcute> | undefined;
const load = () => (lib ??= import("@mtcute/node"));

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const t = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new TelegramUserError(`Telegram did not answer within ${Math.round(ms / 1000)} seconds (${what}). Nothing was retried.`)), ms);
  });
  return Promise.race([p, t]).finally(() => clearTimeout(timer));
}

/** Telegram's error text of an mtcute RpcError, or undefined for other errors. */
function rpcText(e: unknown): { text: string; seconds?: number } | undefined {
  if (e && typeof e === "object" && "text" in e && typeof (e as { text: unknown }).text === "string" && "code" in e) {
    const x = e as { text: string; seconds?: number };
    return { text: x.text, seconds: x.seconds };
  }
  return undefined;
}

export function mapError(e: unknown, op: string): Error {
  if (e instanceof TelegramUserError) return e;
  const r = rpcText(e);
  if (r) return new TelegramUserError(describeTelegramError(r.text, op, r.seconds), r.text.replace("_%d", ""));
  const msg = e instanceof Error ? e.message : String(e);
  return new TelegramUserError(`Telegram (personal account) ${op} failed: ${msg.slice(0, 200)}`);
}

async function newClient(apiId: number, apiHash: string): Promise<{ m: Mtcute; tc: Client }> {
  const m = await load();
  const tc = new m.TelegramClient({
    apiId,
    apiHash,
    storage: new m.MemoryStorage(),
    disableUpdates: true,
    logLevel: 0,
    initConnectionOptions: { deviceModel: "Crossdrive (self-hosted MCP server)", appVersion: VERSION, systemVersion: "Node.js" },
    network: { middlewares: m.networkMiddlewares.basic({ floodWaiter: { maxWait: 0, maxRetries: 0 }, internalErrors: { maxRetries: 0 } }) },
  });
  return { m, tc };
}

async function destroy(tc: Client): Promise<void> {
  await withTimeout(tc.destroy(), CLOSE_TIMEOUT_MS, "disconnect").catch(() => undefined);
}

function apiIdOf(config: Record<string, string>): number {
  const n = Number(config.apiId);
  if (!Number.isInteger(n) || n <= 0) throw new TelegramUserError("The stored api_id is not valid; connect the account again on /connect.");
  return n;
}

// ---- shaping -----------------------------------------------------------------------

function chatType(p: Peer): ChatType {
  if (p.type === "user") return p.isBot ? "bot" : "user";
  const t = p.chatType;
  return t === "group" ? "group" : t === "channel" ? "channel" : "supergroup";
}

function ref(p: Peer): ChatRef {
  const username = p.username ?? undefined;
  return { chatId: String(p.id), type: chatType(p), title: p.displayName, ...(username ? { username } : {}) };
}

function msg(m: Message, withChat = false): Msg {
  const sender = m.sender;
  const reply = m.replyToMessage?.id ?? undefined;
  const media = m.media?.type;
  return {
    id: m.id,
    date: m.date.toISOString(),
    out: m.isOutgoing,
    ...(sender ? { from: { id: String(sender.id), name: sender.displayName } } : {}),
    ...capText(m.text),
    ...(media ? { media } : {}),
    ...(reply ? { replyTo: reply } : {}),
    ...(withChat ? { chat: ref(m.chat) } : {}),
  };
}

// ---- the connection ----------------------------------------------------------------

class Connection implements RpcConnection {
  private contacts?: Map<string, Peer>;
  private dialogIds = new Map<string, Peer>();
  private scanDone = false;

  constructor(private readonly tc: Client) {}

  private async contactMap(): Promise<Map<string, Peer>> {
    if (!this.contacts) this.contacts = new Map((await this.tc.getContacts()).map((u) => [String(u.id), u as Peer]));
    return this.contacts;
  }

  /** Find a chat among the account's dialogs (archived included), scanning at most DIALOG_SCAN_MAX. */
  private async inDialogs(chatId: string): Promise<Peer | undefined> {
    if (this.dialogIds.has(chatId)) return this.dialogIds.get(chatId);
    if (this.scanDone) return undefined;
    for await (const d of this.tc.iterDialogs({ archived: "keep", limit: DIALOG_SCAN_MAX })) {
      this.dialogIds.set(String(d.peer.id), d.peer as Peer);
      if (String(d.peer.id) === chatId) break;
    }
    if (!this.dialogIds.has(chatId)) this.scanDone = true;
    return this.dialogIds.get(chatId);
  }

  private async relation(chatId: string): Promise<Relation & { peer?: Peer }> {
    const contact = (await this.contactMap()).get(chatId);
    const dialog = await this.inDialogs(chatId);
    const peer = dialog ?? contact;
    return { inDialogs: dialog !== undefined, contact: contact !== undefined, ...(peer ? { chat: ref(peer), peer } : {}) };
  }

  /** A chat the account already has (dialog or saved contact); anything else is refused. */
  private async known(chatId: string, why: string): Promise<Peer> {
    const r = await this.relation(chatId);
    if (!r.peer) throw new TelegramUserError(`Chat ${chatId} is not among this account's chats or contacts; ${why}`);
    return r.peer;
  }

  private readable(p: Peer): void {
    if (chatType(p) === "channel") throw new TelegramUserError("Reading posts of broadcast channels is not included (Telegram's API terms tie channel content to sponsored messages). Groups and private chats work.");
  }

  async call(method: string, params: Record<string, unknown>): Promise<unknown> {
    try {
      return await withTimeout(this.run(method, params), OP_TIMEOUT_MS, method);
    } catch (e) {
      throw mapError(e, method);
    }
  }

  private async run(method: string, p: Record<string, unknown>): Promise<unknown> {
    const tc = this.tc;
    const id = String(p.chatId ?? "");
    switch (method) {
      case "me": {
        const u = await tc.getMe();
        const me: Me = { id: String(u.id), name: u.displayName, ...(u.username ? { username: u.username } : {}) };
        return me;
      }
      case "dialogs": {
        const limit = Math.min(Number(p.limit ?? 20), 50);
        const offset = Math.min(Number(p.offset ?? 0), DIALOG_OFFSET_MAX);
        const items: DialogItem[] = [];
        let i = 0;
        let more = false;
        for await (const d of tc.iterDialogs({ archived: p.archived === true ? "keep" : "exclude", limit: offset + limit + 1 })) {
          if (p.unreadOnly === true && d.unreadCount === 0 && !d.isManuallyUnread) continue;
          if (i++ < offset) continue;
          if (items.length >= limit) {
            more = true;
            break;
          }
          const peer = d.peer as Peer;
          const last = d.lastMessage;
          const channel = chatType(peer) === "channel";
          items.push({
            ...ref(peer),
            unread: d.unreadCount,
            mentions: d.unreadMentionsCount,
            pinned: d.isPinned,
            muted: d.isMuted === true,
            archived: d.isArchived,
            ...(last && !channel ? { lastMessage: { id: last.id, date: last.date.toISOString(), out: last.isOutgoing, ...capText(last.text.slice(0, 300)), ...(last.media ? { media: last.media.type } : {}) } } : {}),
          });
        }
        return { items, more };
      }
      case "relation": {
        const { peer: _p, ...r } = await this.relation(id);
        void _p;
        return r;
      }
      case "chat": {
        const r = await this.relation(id);
        if (!r.peer) throw new TelegramUserError(`Chat ${id} is not among this account's chats or contacts.`);
        let members: number | undefined;
        if (r.peer.type === "chat") members = r.peer.membersCount ?? undefined;
        const info: ChatInfo = { ...ref(r.peer), contact: r.contact, inDialogs: r.inDialogs, ...(members !== undefined ? { members } : {}) };
        return info;
      }
      case "history": {
        const peer = await this.known(id, "only the account's own chats can be read.");
        this.readable(peer);
        const limit = Math.min(Number(p.limit ?? 20), 50);
        const before = typeof p.before === "string" ? Math.floor(Date.parse(p.before) / 1000) : 0;
        const offsetId = Number(p.offsetId ?? 0);
        const page = await tc.getHistory(peer, { limit, ...(offsetId || before ? { offset: { id: offsetId, date: offsetId ? 0 : before } } : {}) });
        const messages = page.map((m) => msg(m));
        return { messages, nextOffsetId: messages.length === limit ? messages[messages.length - 1]!.id : undefined };
      }
      case "message": {
        const peer = await this.known(id, "only the account's own chats can be read.");
        this.readable(peer);
        const [m] = await tc.getMessages(peer, Number(p.messageId));
        return m ? msg(m) : null;
      }
      case "search": {
        const peer = await this.known(id, "only the account's own chats can be searched.");
        this.readable(peer);
        const limit = Math.min(Number(p.limit ?? 20), 50);
        const offsetId = Number(p.offsetId ?? 0);
        const page = await tc.searchMessages({ chatId: peer, query: String(p.query ?? ""), limit, ...(offsetId ? { offset: offsetId } : {}) });
        const messages = page.map((m) => msg(m));
        return { messages, nextOffsetId: messages.length === limit ? messages[messages.length - 1]!.id : undefined };
      }
      case "searchGlobal": {
        const limit = Math.min(Number(p.limit ?? 20), 50);
        const maxDate = typeof p.before === "string" ? new Date(p.before) : undefined;
        const page = await tc.searchGlobal({ query: String(p.query ?? ""), limit, onlyChannels: false, ...(maxDate ? { maxDate } : {}) });
        const all = page.map((m) => msg(m, true));
        const messages = all.filter((m) => m.chat?.type !== "channel");
        return { messages, before: all.length === limit ? all[all.length - 1]!.date : undefined };
      }
      case "contacts": {
        const q = String(p.query ?? "").trim();
        const limit = Math.min(Number(p.limit ?? 10), 20);
        const res = await tc.call({ _: "contacts.search", q, limit });
        const people: Person[] = [];
        for (const u of res.users) {
          if (u._ !== "user" || u.deleted || u.self) continue;
          const name = [u.firstName, u.lastName].filter(Boolean).join(" ") || u.username || "(no name)";
          people.push({ id: String(u.id), name, ...(u.username ? { username: u.username } : {}), contact: u.contact === true, bot: u.bot === true });
          if (people.length >= limit) break;
        }
        return { people };
      }
      case "send": {
        // Defence in depth: the same gate as the tool's plan(), checked again on the connection that sends.
        const peer = await this.known(id, "Crossdrive only sends to chats the account already has or to saved contacts.");
        if (chatType(peer) === "channel") throw new TelegramUserError("Posting to broadcast channels is not included.");
        const replyTo = p.replyTo === undefined ? undefined : Number(p.replyTo);
        const sent = await tc.sendText(peer, String(p.text ?? ""), replyTo ? { replyTo } : {});
        return { messageId: sent.id, chatId: id, title: peer.displayName, date: sent.date.toISOString() };
      }
      case "markRead": {
        const peer = await this.known(id, "only the account's own chats can be marked read.");
        await tc.readHistory(peer, { ...(p.maxId ? { maxId: Number(p.maxId) } : {}) });
        return { chatId: id, title: peer.displayName, read: true };
      }
      case "logOut": {
        await tc.logOut();
        return { loggedOut: true };
      }
      default:
        throw new TelegramUserError(`Unknown operation ${method}.`);
    }
  }

  async close(): Promise<void> {
    await destroy(this.tc);
  }
}

/** The transport's open(): a connected client for a stored account. */
export async function openConnection(creds: ServiceCreds): Promise<RpcConnection> {
  const session = creds.secrets.session;
  const apiHash = creds.secrets.apiHash;
  if (!session || !apiHash) throw new TelegramUserError("This account has no stored Telegram session; connect it again on /connect.");
  const { tc } = await newClient(apiIdOf(creds.config), apiHash);
  try {
    await tc.importSession(session);
    await withTimeout(tc.connect(), CONNECT_TIMEOUT_MS, "connect");
  } catch (e) {
    await destroy(tc);
    throw mapError(e, "connect");
  }
  return new Connection(tc);
}

// ---- login (the multi-step sign-in on /connect/telegramuser) --------------------------

export interface LoginUser {
  id: string;
  name: string;
  username?: string;
}

/** One step of the sign-in. `session` is the partial (then full) session string to carry to the next step. */
export interface LoginClient {
  sendCode(phone: string): Promise<{ phoneCodeHash: string; via: string; session: string }>;
  signIn(phone: string, phoneCodeHash: string, code: string): Promise<{ user: LoginUser; session: string }>;
  checkPassword(password: string): Promise<{ user: LoginUser; session: string }>;
  /** The session as it is now (after a SESSION_PASSWORD_NEEDED, to keep the partial login). */
  session(): Promise<string>;
  close(): Promise<void>;
}

export type LoginOpener = (apiId: number, apiHash: string, session?: string) => Promise<LoginClient>;

let loginOverride: LoginOpener | undefined;

/** Test seam for the sign-in steps (no network in tests). */
export function setLoginOpener(f: LoginOpener | undefined): void {
  loginOverride = f;
}

export function openLogin(apiId: number, apiHash: string, session?: string): Promise<LoginClient> {
  return (loginOverride ?? realLogin)(apiId, apiHash, session);
}

function loginUser(u: { id: number; displayName: string; username: string | null }): LoginUser {
  return { id: String(u.id), name: u.displayName, ...(u.username ? { username: u.username } : {}) };
}

const realLogin: LoginOpener = async (apiId, apiHash, session) => {
  const { tc } = await newClient(apiId, apiHash);
  try {
    if (session) await tc.importSession(session);
    await withTimeout(tc.connect(), CONNECT_TIMEOUT_MS, "connect");
  } catch (e) {
    await destroy(tc);
    throw mapError(e, "login");
  }
  const step = async <T>(p: Promise<T>): Promise<T> => {
    try {
      return await withTimeout(p, OP_TIMEOUT_MS, "login");
    } catch (e) {
      throw mapError(e, "login");
    }
  };
  return {
    async sendCode(phone) {
      const r = await step(tc.sendCode({ phone }));
      if (!("phoneCodeHash" in r)) throw new TelegramUserError("Telegram reports this session as already signed in; start again from /connect.");
      return { phoneCodeHash: r.phoneCodeHash, via: String(r.type), session: await tc.exportSession() };
    },
    async signIn(phone, phoneCodeHash, code) {
      const u = await step(tc.signIn({ phone, phoneCodeHash, phoneCode: code }));
      return { user: loginUser(u), session: await tc.exportSession() };
    },
    async checkPassword(password) {
      const u = await step(tc.checkPassword(password));
      return { user: loginUser(u), session: await tc.exportSession() };
    },
    session: () => tc.exportSession(),
    close: () => destroy(tc),
  };
};

