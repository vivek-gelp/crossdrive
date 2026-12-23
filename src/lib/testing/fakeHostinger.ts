/**
 * Fake of the Hostinger Mail API surface used by hostinger.ts (https://api.mail.hostinger.com/api/v1): /me, folders
 * (list, create), messages (list, search, get, text, source, attachments, flags, move), drafts (create, replace) and
 * send. Built from Hostinger's published API reference; it has not been compared with a live mailbox. The bearer
 * token selects the mailboxes it may reach. Every DELETE is counted in `deletes` (the client must never send one).
 */

export interface FakeHostingerAddress {
  name?: string;
  address: string;
}

export interface FakeHostingerAttachment {
  id: string;
  filename?: string;
  contentType: string;
  /** The attachment's bytes as text. */
  content: string;
  inline?: boolean;
  contentId?: string;
}

export interface FakeHostingerMessage {
  /** Assigned (next in the folder) when absent. */
  uid?: number;
  folder: string;
  subject?: string | null;
  from?: FakeHostingerAddress;
  to?: (string | FakeHostingerAddress)[];
  cc?: (string | FakeHostingerAddress)[];
  bcc?: (string | FakeHostingerAddress)[];
  /** Epoch milliseconds. */
  date: number;
  seen?: boolean;
  flags?: string[];
  /** With angle brackets, e.g. `<a@example.com>`. */
  messageId?: string;
  inReplyTo?: string;
  references?: string[];
  replyTo?: string;
  text?: string;
  html?: string;
  attachments?: FakeHostingerAttachment[];
}

export interface FakeHostingerFolder {
  path: string;
  specialUse?: string | null;
}

interface Mailbox {
  address: string;
  folders: FakeHostingerFolder[];
  messages: (FakeHostingerMessage & { uid: number })[];
}

export interface FakeHostinger {
  fetchImpl: typeof fetch;
  mailboxes: Map<string, Mailbox>;
  /** Bodies of POST /send, in order. */
  sent: { mailbox: string; body: Record<string, unknown> }[];
  /** Bodies of POST and PUT /drafts, in order. */
  drafts: { mailbox: string; method: string; body: Record<string, unknown> }[];
  log: { method: string; path: string; body?: unknown }[];
  /** DELETE requests seen. Must stay 0: Crossdrive never deletes mail. */
  deletes: number;
  /** How many listings of Sent pass before a sent copy shows there (Hostinger files it "within a few seconds"). */
  sentDelay: number;
  /** Answer the next POST /send with this status instead of sending. */
  failSend?: number;
  /** The messages of one mailbox folder, oldest UID first. */
  in(mailbox: string, folder: string): (FakeHostingerMessage & { uid: number })[];
}

export const DEFAULT_FOLDERS: FakeHostingerFolder[] = [
  { path: "INBOX" },
  { path: "Sent", specialUse: "\\Sent" },
  { path: "Drafts", specialUse: "\\Drafts" },
  { path: "Junk", specialUse: "\\Junk" },
  { path: "Trash", specialUse: "\\Trash" },
  { path: "Archive", specialUse: "\\Archive" },
];

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const err = (status: number, code: string, error = code) => json({ error, code }, status);
const addr = (a: string | FakeHostingerAddress): FakeHostingerAddress => (typeof a === "string" ? { address: a } : a);
const fmt = (a: FakeHostingerAddress) => (a.name ? `${a.name} <${a.address}>` : a.address);

function view(m: FakeHostingerMessage & { uid: number }) {
  const flags = [...(m.flags ?? []), ...(m.seen === false ? [] : ["\\Seen"])];
  return {
    uid: m.uid,
    path: m.folder,
    date: new Date(m.date).toISOString(),
    flags,
    unseen: m.seen === false,
    size: (m.text ?? "").length + (m.html ?? "").length + (m.attachments ?? []).reduce((n, a) => n + a.content.length, 0),
    subject: m.subject ?? null,
    from: m.from ? { name: m.from.name ?? null, address: m.from.address } : null,
    to: (m.to ?? []).map(addr).map((a) => ({ name: a.name ?? null, address: a.address })),
    cc: (m.cc ?? []).map(addr).map((a) => ({ name: a.name ?? null, address: a.address })),
    bcc: (m.bcc ?? []).map(addr).map((a) => ({ name: a.name ?? null, address: a.address })),
    messageId: m.messageId ?? null,
    inReplyTo: m.inReplyTo ?? null,
    attachments: (m.attachments ?? []).map((a) => ({ id: a.id, contentType: a.contentType, sizeBytes: a.content.length, inline: a.inline === true, filename: a.filename ?? null, contentId: a.contentId ?? null })),
  };
}

/** The message's header lines by name, as its raw source would carry them. */
function headersOf(m: FakeHostingerMessage): Record<string, string> {
  const h: Record<string, string> = {};
  if (m.from) h.From = fmt(m.from);
  if (m.to?.length) h.To = m.to.map(addr).map(fmt).join(", ");
  if (m.cc?.length) h.Cc = m.cc.map(addr).map(fmt).join(", ");
  if (m.replyTo) h["Reply-To"] = m.replyTo;
  h.Subject = m.subject ?? "";
  h.Date = new Date(m.date).toUTCString();
  if (m.messageId) h["Message-ID"] = m.messageId;
  if (m.inReplyTo) h["In-Reply-To"] = m.inReplyTo;
  if (m.references?.length) h.References = m.references.join(" ");
  return h;
}

function source(m: FakeHostingerMessage): string {
  const head = Object.entries(headersOf(m))
    .map(([k, v]) => (k === "References" ? `${k}: ${v.split(" ").join("\r\n ")}` : `${k}: ${v}`))
    .join("\r\n");
  return `Received: from mx.example by mail.example; ${new Date(m.date).toUTCString()}\r\n${head}\r\nMIME-Version: 1.0\r\n\r\n${m.text ?? ""}\r\n`;
}

function matches(m: FakeHostingerMessage & { uid: number }, f: Record<string, unknown>): boolean {
  const has = (v: string | undefined, needle: unknown) => typeof needle === "string" && (v ?? "").toLowerCase().includes(needle.toLowerCase());
  const h = headersOf(m);
  const day = new Date(m.date).toISOString().slice(0, 10);
  if (typeof f.since === "string" && day < f.since) return false;
  if (typeof f.before === "string" && day >= f.before) return false;
  if (Array.isArray(f.flags) && !f.flags.every((x) => view(m).flags.some((y) => y.toLowerCase() === String(x).toLowerCase()))) return false;
  if (typeof f.larger === "number" && view(m).size <= f.larger) return false;
  if (typeof f.smaller === "number" && view(m).size >= f.smaller) return false;
  if (typeof f.header === "string") {
    const i = f.header.indexOf(":");
    const name = f.header.slice(0, i).toLowerCase();
    const key = Object.keys(h).find((k) => k.toLowerCase() === name);
    if (!key || !has(h[key], f.header.slice(i + 1))) return false;
  }
  if (typeof f.text === "string" && !has(`${Object.values(h).join("\n")}\n${m.text ?? ""}\n${m.html ?? ""}`, f.text)) return false;
  // subject, from, to, cc and body are OR-combined, as the API documents.
  const ors: boolean[] = [];
  if (f.subject !== undefined) ors.push(has(h.Subject, f.subject));
  if (f.from !== undefined) ors.push(has(h.From, f.from));
  if (f.to !== undefined) ors.push(has(h.To, f.to));
  if (f.cc !== undefined) ors.push(has(h.Cc, f.cc));
  if (f.body !== undefined) ors.push(has(m.text, f.body));
  return ors.length === 0 || ors.some(Boolean);
}

export interface FakeHostingerOpts {
  /** token → mailbox resource ids it may reach. */
  tokens: Record<string, string[]>;
  /** mailbox resource id → its address, messages and (optionally) extra folders. */
  mailboxes: Record<string, { address: string; messages?: FakeHostingerMessage[]; folders?: FakeHostingerFolder[] }>;
}

export function fakeHostinger(opts: FakeHostingerOpts): FakeHostinger {
  const mailboxes = new Map<string, Mailbox>();
  const nextUid = (box: Mailbox, folder: string) => Math.max(0, ...box.messages.filter((m) => m.folder === folder).map((m) => m.uid)) + 1;
  for (const [id, b] of Object.entries(opts.mailboxes)) {
    const box: Mailbox = { address: b.address, folders: [...DEFAULT_FOLDERS, ...(b.folders ?? [])], messages: [] };
    for (const m of b.messages ?? []) box.messages.push({ ...m, uid: m.uid ?? nextUid(box, m.folder) });
    mailboxes.set(id, box);
  }
  let seq = 0;
  /** Sent copies not yet visible: released one Sent listing at a time. */
  const pending: { box: Mailbox; message: FakeHostingerMessage & { uid: number }; waits: number }[] = [];
  const fake: FakeHostinger = {
    mailboxes,
    sent: [],
    drafts: [],
    log: [],
    deletes: 0,
    sentDelay: 0,
    in: (mailbox, folder) => (mailboxes.get(mailbox)?.messages ?? []).filter((m) => m.folder === folder).sort((a, b) => a.uid - b.uid),
    fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
      const u = new URL(String(input));
      const method = (init?.method ?? "GET").toUpperCase();
      const raw = typeof init?.body === "string" ? init.body : undefined;
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      fake.log.push({ method, path: `${u.pathname}${u.search}`, ...(raw ? { body } : {}) });
      if (u.origin !== "https://api.mail.hostinger.com" || !u.pathname.startsWith("/api/v1/")) return err(404, "NOT_FOUND");
      const token = /^Bearer (.+)$/.exec(new Headers(init?.headers).get("authorization") ?? "")?.[1];
      const reach = token ? opts.tokens[token] : undefined;
      if (!reach) return err(401, "UNAUTHENTICATED", "Missing or invalid credentials.");
      if (method === "DELETE") {
        fake.deletes++;
        return new Response(null, { status: 204 });
      }
      const path = u.pathname.slice("/api/v1".length);
      if (path === "/me" && method === "GET") {
        return json({ data: { orderResourceId: "order-1", mailboxes: reach.filter((id) => mailboxes.has(id)).map((id) => ({ resourceId: id, address: mailboxes.get(id)!.address })) } });
      }
      const mb = /^\/mailboxes\/([^/]+)(\/.*)$/.exec(path);
      if (!mb) return err(404, "NOT_FOUND");
      const boxId = decodeURIComponent(mb[1]!);
      const box = mailboxes.get(boxId);
      if (!box || !reach.includes(boxId)) return err(403, "FORBIDDEN", "Token is not authorized to manage the requested mailbox.");
      const rest = mb[2]!;
      const special = (use: string) => box.folders.find((f) => f.specialUse === use)!.path;
      const paged = <T>(all: T[]) => {
        const page = Number(u.searchParams.get("page") ?? "1");
        const perPage = Number(u.searchParams.get("perPage") ?? "25");
        return json({ data: all.slice((page - 1) * perPage, page * perPage), pagination: { page, perPage, total: all.length, totalPages: Math.max(1, Math.ceil(all.length / perPage)) } });
      };

      if (rest === "/folders" && method === "GET") {
        return paged(
          box.folders.map((f) => {
            const ms = box.messages.filter((m) => m.folder === f.path);
            return { path: f.path, name: f.path.split(".").at(-1)!, delimiter: ".", specialUse: f.specialUse ?? null, messageCount: ms.length, unreadCount: ms.filter((m) => m.seen === false).length };
          }),
        );
      }
      if (rest === "/folders" && method === "POST") {
        const name = String(body.name ?? "").trim();
        if (!name) return err(422, "VALIDATION_FAILED");
        if (box.folders.some((f) => f.path.toLowerCase() === name.toLowerCase())) return err(409, "CONFLICT");
        box.folders.push({ path: name });
        return json({ data: { path: name, name, delimiter: ".", specialUse: null, messageCount: 0, unreadCount: 0 } }, 201);
      }
      if (rest === "/drafts" && method === "POST") {
        fake.drafts.push({ mailbox: boxId, method, body });
        const folder = special("\\Drafts");
        const m = fromOutgoing(box, folder, body, nextUid(box, folder));
        box.messages.push(m);
        return json({ data: { uid: m.uid, folder } }, 201);
      }
      const draft = /^\/drafts\/(\d+)$/.exec(rest);
      if (draft && method === "PUT") {
        fake.drafts.push({ mailbox: boxId, method, body });
        const folder = special("\\Drafts");
        const i = box.messages.findIndex((m) => m.folder === folder && m.uid === Number(draft[1]));
        if (i < 0) return err(404, "NOT_FOUND");
        const m = fromOutgoing(box, folder, body, nextUid(box, folder));
        box.messages.splice(i, 1);
        box.messages.push(m);
        return json({ data: { uid: m.uid, folder } });
      }
      if (rest === "/send" && method === "POST") {
        if (fake.failSend) {
          const status = fake.failSend;
          fake.failSend = undefined;
          return err(status, status === 429 ? "RATE_LIMITED" : "SEND_FAILED");
        }
        const n = (k: string) => (Array.isArray(body[k]) ? (body[k] as unknown[]).length : 0);
        if (n("to") + n("cc") + n("bcc") === 0) return err(422, "VALIDATION_FAILED", "At least one recipient is required.");
        const ref = body.inReplyTo as { uid?: number; folder?: string } | undefined;
        const src = ref ? box.messages.find((x) => x.folder === ref.folder && x.uid === ref.uid) : undefined;
        if (ref && !src) return err(404, "NOT_FOUND", "The message this replies to was not found.");
        fake.sent.push({ mailbox: boxId, body });
        const folder = special("\\Sent");
        const m = fromOutgoing(box, folder, body, 0);
        if (src) {
          m.inReplyTo = src.messageId;
          m.references = [...(src.references ?? []), ...(src.messageId ? [src.messageId] : [])];
          src.flags = [...new Set([...(src.flags ?? []), "\\Answered"])];
        }
        pending.push({ box, message: m, waits: fake.sentDelay });
        release(folder, box, false);
        return new Response(null, { status: 204 });
      }

      const fm = /^\/folders\/([^/]+)\/messages(?:\/(.+))?$/.exec(rest);
      if (!fm) return err(404, "NOT_FOUND");
      const folder = decodeURIComponent(fm[1]!);
      if (!box.folders.some((f) => f.path === folder)) return err(404, "NOT_FOUND", "Folder not found.");
      const tail = fm[2];
      const sorted = (list: (FakeHostingerMessage & { uid: number })[]) => {
        const sort = u.searchParams.get("sort") ?? "-uid";
        const key = (m: FakeHostingerMessage & { uid: number }) => (sort.endsWith("date") ? m.date : m.uid);
        return [...list].sort((a, b) => (sort.startsWith("-") ? key(b) - key(a) || b.uid - a.uid : key(a) - key(b) || a.uid - b.uid));
      };
      if (tail === undefined && method === "GET") {
        release(folder, box, true);
        return paged(sorted(box.messages.filter((m) => m.folder === folder)).map(view));
      }
      if (tail === "search" && method === "POST") {
        return paged(sorted(box.messages.filter((m) => m.folder === folder && matches(m, body))).map(view));
      }
      const one = /^(\d+)(?:\/(.+))?$/.exec(tail ?? "");
      if (!one) return err(404, "NOT_FOUND");
      const m = box.messages.find((x) => x.folder === folder && x.uid === Number(one[1]));
      if (!m) return err(404, "NOT_FOUND", "Resource not found.");
      const sub = one[2];
      if (sub === undefined && method === "GET") return json({ data: view(m) });
      if (sub === undefined && method === "PATCH") {
        const add = (body.addFlags as string[] | undefined) ?? [];
        const remove = (body.removeFlags as string[] | undefined) ?? [];
        if (add.includes("\\Seen")) m.seen = true;
        if (remove.includes("\\Seen")) m.seen = false;
        m.flags = [...new Set([...(m.flags ?? []), ...add.filter((f) => f !== "\\Seen")])].filter((f) => !remove.includes(f));
        return json({ data: view(m) });
      }
      if (sub === "text" && method === "GET") return json({ data: { text: m.text ?? "", html: m.html ?? "" } });
      if (sub === "source" && method === "GET") return new Response(source(m), { status: 200, headers: { "Content-Type": "message/rfc822" } });
      if (sub === "move" && method === "POST") {
        const target = String(body.targetFolder ?? "");
        if (!box.folders.some((f) => f.path === target)) return err(422, "VALIDATION_FAILED", "Unknown target folder.");
        m.uid = nextUid(box, target);
        m.folder = target;
        return new Response(null, { status: 204 });
      }
      const att = /^attachments\/(.+)$/.exec(sub ?? "");
      if (att && method === "GET") {
        const a = (m.attachments ?? []).find((x) => x.id === decodeURIComponent(att[1]!));
        return a ? new Response(a.content, { status: 200, headers: { "Content-Type": "application/octet-stream" } }) : err(404, "NOT_FOUND");
      }
      return err(404, "NOT_FOUND");
    }) as typeof fetch,
  };

  /** File sent copies whose wait is over; a listing of Sent (`tick`) counts one wait down first. */
  function release(folder: string, box: Mailbox, tick: boolean) {
    const sentFolder = box.folders.find((f) => f.specialUse === "\\Sent")!.path;
    if (folder !== sentFolder) return;
    for (const p of [...pending]) {
      if (p.box !== box) continue;
      if (p.waits > 0) {
        if (tick) p.waits--;
        continue;
      }
      p.message.uid = nextUid(box, sentFolder);
      box.messages.push(p.message);
      pending.splice(pending.indexOf(p), 1);
    }
  }

  function fromOutgoing(box: Mailbox, folder: string, body: Record<string, unknown>, uid: number): FakeHostingerMessage & { uid: number } {
    const list = (k: string) => ((body[k] as string[] | undefined) ?? []).map((a) => ({ address: a }));
    const atts = (body.attachments as { filename: string; content: string; contentType?: string; cid?: string }[] | undefined) ?? [];
    return {
      uid,
      folder,
      subject: typeof body.subject === "string" ? body.subject : "",
      from: { ...(typeof body.displayName === "string" ? { name: body.displayName } : {}), address: box.address },
      to: list("to"),
      cc: list("cc"),
      bcc: list("bcc"),
      date: Date.UTC(2026, 11, 1, 12, 0, 0) + ++seq * 1000,
      seen: true,
      messageId: `<fake-${seq}@${box.address.split("@")[1]}>`,
      text: typeof body.text === "string" ? body.text : "",
      html: typeof body.html === "string" ? body.html : "",
      attachments: atts.map((a, i) => ({
        id: `att-${seq}-${i}`,
        filename: a.filename,
        contentType: a.contentType ?? "application/octet-stream",
        content: Buffer.from(a.content, "base64").toString("utf8"),
        ...(a.cid ? { inline: true, contentId: `<${a.cid}>` } : {}),
      })),
    };
  }

  return fake;
}
