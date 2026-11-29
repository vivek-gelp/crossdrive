/**
 * Media staging (media.ts): Drive files used as media for platforms that fetch by URL. Staged only at run() time,
 * streamed from Drive into a public Supabase Storage bucket under an unguessable name, capped, type-checked, removed
 * after the TTL and when the write fails; audited as file id and size only.
 */
import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import type { z } from "zod";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readAudit } from "../audit";
import { setDriveFetch } from "../ctx";
import { setProviderFetch, setProviderSleep } from "../providers/env";
import { setStore, setTokenFetch, upsertAccount, type Account, type TextStore } from "../store";
import { fakeDrive, memoryStore, type FakeFile } from "../testing/fakeDrive";
import { cleanupStagedMedia, MEDIA_BUCKET, mediaForCall, resetMediaState, stagedName } from "./media";
import { approveItem, listOutbox } from "./outbox";
import { registerServiceTools } from "./registrar";
import { fakeTelegram, TELEGRAM_TOKEN, type FakeTelegram } from "./telegram/testing/fakeTelegram";

type Handler = (args: Record<string, unknown>, ctx: ServerContext) => Promise<{ content: { text: string }[]; isError?: boolean }>;
type Tool = { def: { inputSchema?: z.ZodType }; handler: Handler };
const CTX = { http: { authInfo: { token: "t", clientId: "c", scopes: [], extra: { email: "agent@example.com" } } } } as unknown as ServerContext;
const ME = "alex@example.com";
const SB = "https://media-test.supabase.co";
const KEY = "test-storage-service-key-value";
const PHOTO = "1PhotoFileIdAbcdef";
const PDF = "1PdfFileIdAbcdefgh";
const SHEET = "1SheetFileIdAbcdef";
const BIG = "1BigFileIdAbcdefgh";
const PHOTO_BYTES = "\xff\xd8\xffJPEG-launch-photo";

interface StoredObject {
  type: string;
  bytes: number;
  body: string;
}

function fakeStorage() {
  const objects = new Map<string, StoredObject>();
  const calls: { method: string; path: string; auth: string | null }[] = [];
  let bucket = false;
  let failUpload = false;
  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
    const method = (init?.method ?? "GET").toUpperCase();
    const h = new Headers(init?.headers);
    calls.push({ method, path: u.pathname, auth: h.get("authorization") });
    if (h.get("authorization") !== `Bearer ${KEY}` || h.get("apikey") !== KEY) return new Response("unauthorized", { status: 401 });
    if (method === "POST" && u.pathname === "/storage/v1/bucket") {
      const b = JSON.parse(String(init?.body)) as { id: string; public: boolean };
      expect(b).toMatchObject({ id: MEDIA_BUCKET, public: true });
      if (bucket) return new Response(JSON.stringify({ statusCode: "409", error: "Duplicate", message: "The resource already exists" }), { status: 409 });
      bucket = true;
      return new Response(JSON.stringify({ name: MEDIA_BUCKET }), { status: 200 });
    }
    const obj = new RegExp(`^/storage/v1/object/${MEDIA_BUCKET}/(.+)$`).exec(u.pathname);
    if (method === "POST" && obj) {
      expect(init?.body).toBeInstanceOf(ReadableStream);
      let text = "";
      try {
        text = await new Response(init!.body as ReadableStream).text();
      } catch (e) {
        return Promise.reject(e);
      }
      if (failUpload) return new Response("boom", { status: 500 });
      objects.set(obj[1]!, { type: h.get("content-type") ?? "", bytes: Buffer.byteLength(text, "latin1"), body: text });
      return new Response(JSON.stringify({ Key: `${MEDIA_BUCKET}/${obj[1]}` }), { status: 200 });
    }
    if (method === "POST" && u.pathname === `/storage/v1/object/list/${MEDIA_BUCKET}`) {
      return new Response(JSON.stringify([...objects.keys()].sort().map((name) => ({ name }))), { status: 200 });
    }
    if (method === "DELETE" && u.pathname === `/storage/v1/object/${MEDIA_BUCKET}`) {
      for (const p of (JSON.parse(String(init?.body)) as { prefixes: string[] }).prefixes) objects.delete(p);
      return new Response("[]", { status: 200 });
    }
    return new Response("not found", { status: 404 });
  };
  return { fetch, objects, calls, setFailUpload: (v: boolean) => (failUpload = v) };
}

let tools: Record<string, Tool>;
let tg: FakeTelegram;
let storage: ReturnType<typeof fakeStorage>;
let driveFiles: Record<string, FakeFile>;
let failSendPhoto = false;

function collect(register: (s: McpServer) => void): Record<string, Tool> {
  const reg: Record<string, Tool> = {};
  register({ registerTool: (name: string, def: Tool["def"], handler: Handler) => void (reg[name] = { def, handler }) } as unknown as McpServer);
  return reg;
}
async function call(name: string, args: Record<string, unknown>) {
  const t = tools[name]!;
  const r = await t.handler(t.def.inputSchema!.parse(args) as Record<string, unknown>, CTX);
  const text = r.content[0]?.text ?? "";
  return { isError: r.isError === true, text, json: r.isError ? undefined : (JSON.parse(text) as Record<string, unknown>) };
}
const bot = (label: string, mode: Account["mode"]): Account => ({ label, email: "bot", refresh_token: "", connectedAt: "2026-11-01T00:00:00Z", scopes: ["telegram"], provider: "telegram", mode, mail: "off", secrets: { token: TELEGRAM_TOKEN }, service: { config: {}, identity: "bot" } });
const photoRef = { account: "personal", fileId: PHOTO };
const sentPhotos = () => tg.requests.filter((r) => r.method === "sendphoto");

beforeEach(async () => {
  Object.assign(process.env, {
    VAULT_ENC_KEY: Buffer.alloc(32, 3).toString("base64"),
    VAULT_JWT_SECRET: Buffer.alloc(32, 7).toString("base64"),
    VAULT_BASE_URL: "https://crossdrive.example.com",
    VAULT_SUPABASE_URL: SB,
    VAULT_SUPABASE_SERVICE_KEY: KEY,
    GOOGLE_CLIENT_ID: "cid.apps.googleusercontent.com",
    GOOGLE_CLIENT_SECRET: "csecret",
    CRON_SECRET: "cron",
  });
  setStore(memoryStore());
  resetMediaState();
  tg = fakeTelegram();
  storage = fakeStorage();
  setProviderFetch(((input: string | URL | Request, init?: RequestInit) => {
    const host = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url).hostname;
    if (host === new URL(SB).hostname) return storage.fetch(input, init);
    if (failSendPhoto && String(input).endsWith("/sendPhoto")) return Promise.resolve(new Response(JSON.stringify({ ok: false, error_code: 400, description: "Bad Request: wrong file identifier" }), { status: 400 }));
    return tg.fetch(input, init);
  }) as typeof fetch);
  setProviderSleep(async () => undefined);
  const owner = [{ emailAddress: ME }];
  driveFiles = {
    root: { id: "root", name: "My Drive", mimeType: "application/vnd.google-apps.folder", owners: owner },
    [PHOTO]: { id: PHOTO, name: "launch.jpg", mimeType: "image/jpeg", size: String(Buffer.byteLength(PHOTO_BYTES, "latin1")), parents: ["root"], owners: owner, content: PHOTO_BYTES, capabilities: { canDownload: true } },
    [PDF]: { id: PDF, name: "brochure.pdf", mimeType: "application/pdf", size: "9", parents: ["root"], owners: owner, content: "%PDF-1.7\n", capabilities: { canDownload: true } },
    [SHEET]: { id: SHEET, name: "Plan", mimeType: "application/vnd.google-apps.spreadsheet", parents: ["root"], owners: owner },
    [BIG]: { id: BIG, name: "huge.jpg", mimeType: "image/jpeg", size: String(80_000_000), parents: ["root"], owners: owner, content: "x" },
  };
  setDriveFetch(fakeDrive([{ label: "personal", email: ME }], driveFiles).fetchImpl);
  setTokenFetch((async () => new Response(JSON.stringify({ access_token: "tok-personal", expires_in: 3600 }), { status: 200 })) as unknown as typeof fetch);
  await upsertAccount({ label: "personal", email: ME, refresh_token: "rt", connectedAt: "2026-01-01T00:00:00Z", scopes: ["drive"], provider: "google", mode: "read", mail: "off" });
  await upsertAccount(bot("news", "write"));
  await upsertAccount(bot("ask", "approve"));
  tg.requests.length = 0;
  tools = collect((s) => registerServiceTools(s, { full: true, services: ["telegram"] }));
});

afterEach(() => {
  setProviderFetch(undefined);
  setProviderSleep(undefined);
  setDriveFetch(undefined);
  setTokenFetch(undefined);
  setStore(undefined);
  failSendPhoto = false;
  for (const k of ["VAULT_SUPABASE_URL", "VAULT_SUPABASE_SERVICE_KEY", "GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "CRON_SECRET", "VAULT_MEDIA_MAX_MB"]) delete process.env[k];
});

describe("Drive files as media", () => {
  it("a direct send streams the Drive file into the public bucket and passes the platform that link", async () => {
    const r = await call("telegram_photo_send", { account: "news", chat: "@acmenews", photoUrl: photoRef, caption: "Launch day" });
    expect(r.isError, r.text).toBe(false);
    expect(storage.objects.size).toBe(1);
    const [name, obj] = [...storage.objects.entries()][0]!;
    expect(obj).toMatchObject({ type: "image/jpeg", body: PHOTO_BYTES });
    expect(name).toMatch(/^\d{8}T\d{6}-[0-9a-f]{32}\.jpg$/);
    expect(sentPhotos()[0]!.params.photo).toBe(`${SB}/storage/v1/object/public/${MEDIA_BUCKET}/${name}`);
    const audit = (await readAudit(5)).find((e) => e.tool === "telegram_photo_send")!;
    expect(audit.media).toEqual([{ account: "personal", fileId: PHOTO, size: Buffer.byteLength(PHOTO_BYTES, "latin1"), staged: true }]);
    expect(JSON.stringify(audit)).not.toContain(name);
    expect(JSON.stringify(audit)).not.toContain("launch.jpg");
  });

  it("stages nothing at dry run, queueing, approval for a time or while scheduled; only when it is actually sent", async () => {
    const dry = await call("telegram_photo_send", { account: "news", chat: "@acmenews", photoUrl: photoRef, dryRun: true });
    expect(dry.json?.wouldDo).toMatch(/image from personal Drive: launch\.jpg, \d+ B; will be public at a random link for 24 hours/);
    const at = new Date(Math.floor((Date.now() + 30 * 60_000) / 1000) * 1000).toISOString();
    const q = await call("telegram_photo_send", { account: "ask", chat: "@acmenews", photoUrl: photoRef, sendAt: at });
    expect(q.json?.queued, q.text).toBe(true);
    await approveItem("ask", q.json!.approvalId as string, "owner@example.com");
    expect((await listOutbox("ask"))[0]!.state).toBe("scheduled");
    expect(storage.objects.size).toBe(0);
    expect(storage.calls).toEqual([]);
    expect(sentPhotos()).toEqual([]);
  });

  it("refuses the wrong type, Google-native files, files over the cap and unknown labels in plan(), before anything is copied", async () => {
    for (const [ref, msg] of [
      [{ account: "personal", fileId: PDF }, /application\/pdf; this needs image/],
      [{ account: "personal", fileId: SHEET }, /Google spreadsheet file; export it/],
      [{ account: "personal", fileId: BIG }, /80 MB; the limit is 50 MB/],
      [{ account: "nobody", fileId: PHOTO }, /No connected account labelled "nobody"/],
      [{ account: "news", fileId: PHOTO }, /must be a connected Google label/],
    ] as const) {
      const r = await call("telegram_photo_send", { account: "news", chat: "@acmenews", photoUrl: ref });
      expect(r.isError, JSON.stringify(ref)).toBe(true);
      expect(r.text).toMatch(msg);
    }
    process.env.VAULT_MEDIA_MAX_MB = "0.00001";
    expect((await call("telegram_photo_send", { account: "news", chat: "@acmenews", photoUrl: photoRef })).text).toMatch(/limit is/);
    expect(storage.objects.size).toBe(0);
    expect(sentPhotos()).toEqual([]);
  });

  it("is refused when the store is not Supabase, with the reason", async () => {
    const blob: TextStore = { ...memoryStore(), kind: "blob" };
    setStore(blob);
    await upsertAccount({ label: "personal", email: ME, refresh_token: "rt", connectedAt: "2026-01-01T00:00:00Z", scopes: ["drive"], provider: "google", mode: "read", mail: "off" });
    await upsertAccount(bot("news", "write"));
    const r = await call("telegram_photo_send", { account: "news", chat: "@acmenews", photoUrl: photoRef });
    expect(r.text).toMatch(/only when the store is Supabase/);
    delete process.env.VAULT_SUPABASE_URL;
    setStore(memoryStore());
    await upsertAccount({ label: "personal", email: ME, refresh_token: "rt", connectedAt: "2026-01-01T00:00:00Z", scopes: ["drive"], provider: "google", mode: "read", mail: "off" });
    await upsertAccount(bot("news", "write"));
    expect((await call("telegram_photo_send", { account: "news", chat: "@acmenews", photoUrl: photoRef })).text).toMatch(/only when the store is Supabase/);
  });

  it("removes the staged copy when the write fails", async () => {
    failSendPhoto = true;
    const r = await call("telegram_photo_send", { account: "news", chat: "@acmenews", photoUrl: photoRef });
    expect(r.isError).toBe(true);
    expect(storage.calls.some((c) => c.method === "POST" && c.path.startsWith(`/storage/v1/object/${MEDIA_BUCKET}/`))).toBe(true);
    expect(storage.objects.size).toBe(0);
  });

  it("stops a copy that turns out larger than the cap while streaming", async () => {
    driveFiles[PHOTO]!.content = "x".repeat(5000);
    process.env.VAULT_MEDIA_MAX_MB = "0.001"; // 1000 bytes; the metadata still says 19 B
    const r = await call("telegram_photo_send", { account: "news", chat: "@acmenews", photoUrl: photoRef });
    expect(r.isError).toBe(true);
    expect(storage.objects.size).toBe(0);
    expect(sentPhotos()).toEqual([]);
  });

  it("URLs are still passed through unchanged and never fetched", async () => {
    const r = await call("telegram_photo_send", { account: "news", chat: "@acmenews", photoUrl: "https://images.example.com/a.jpg" });
    expect(r.isError, r.text).toBe(false);
    expect(sentPhotos()[0]!.params.photo).toBe("https://images.example.com/a.jpg");
    expect(storage.calls).toEqual([]);
  });

  it("publicUrl and open are refused in plan(); names are unguessable", async () => {
    const plan = mediaForCall("plan", "Test");
    await expect(plan.publicUrl(photoRef, ["image"])).rejects.toThrow(/only when the item is actually sent/);
    await expect(plan.open(photoRef, ["image"])).rejects.toThrow(/only when the item is actually sent/);
    const names = new Set(Array.from({ length: 200 }, () => stagedName("jpg")));
    expect(names.size).toBe(200);
    for (const n of names) expect(n).toMatch(/^\d{8}T\d{6}-[0-9a-f]{32}\.jpg$/);
  });
});

describe("cleanup", () => {
  it("removes staged copies older than the TTL and leaves newer ones and foreign names", async () => {
    await call("telegram_photo_send", { account: "news", chat: "@acmenews", photoUrl: photoRef });
    storage.objects.set(stagedName("jpg", new Date(Date.now() - 25 * 3_600_000)), { type: "image/jpeg", bytes: 1, body: "x" });
    storage.objects.set("someone-elses-file.png", { type: "image/png", bytes: 1, body: "x" });
    expect(storage.objects.size).toBe(3);
    expect(await cleanupStagedMedia()).toEqual({ removed: 1 });
    expect(storage.objects.size).toBe(2);
    expect(await cleanupStagedMedia(new Date(Date.now() + 25 * 3_600_000))).toEqual({ removed: 1 });
    expect([...storage.objects.keys()]).toEqual(["someone-elses-file.png"]);
  });

  it("does nothing without a Supabase configuration", async () => {
    delete process.env.VAULT_SUPABASE_URL;
    expect(await cleanupStagedMedia()).toEqual({ removed: 0 });
    expect(storage.calls).toEqual([]);
  });
});
