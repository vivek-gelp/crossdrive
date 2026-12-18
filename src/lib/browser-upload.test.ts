import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readAudit as readAuditAll } from "./audit";
import { readAudit } from "./testing/audit";
import { BROWSER_MAX_BYTES, createUploadLink, LINK_TTL_SECONDS, PRUNE_AFTER_SECONDS, pruneUploads, readUploadState, RELAY_CHUNK_BYTES, UPLOAD_MARKER_PREFIX, UPLOAD_STATE_PREFIX } from "./browser-upload";
import { jwtEnv } from "./config";
import { csrfToken } from "./csrf";
import { FOLDER_MIME } from "./drive";
import { ADMIN_COOKIE } from "./http";
import { issueAdminSession, issueUploadToken, verifyAdminSession, verifyUploadToken } from "./jwt";
import { getStore, setStore } from "./store";
import { fakeDrive, memoryStore, type FakeDrive, type FakeFile } from "./testing/fakeDrive";
import { registerAllTools, setDriveFetch } from "./tools";

process.env.VAULT_NAMING_RULE = "date-entity";
const BASE = "https://crossdrive.test";
const WORK = "alex@acme.example";
const SPECS = [
  { label: "work", email: WORK },
  { label: "frozen", email: "frozen@acme.example", mode: "read" as const },
];

vi.mock("./store", async (importOriginal) => {
  const orig = await importOriginal<typeof import("./store")>();
  const { storeMock } = await import("./testing/fakeDrive");
  const m = storeMock([
    { label: "work", email: "alex@acme.example" },
    { label: "frozen", email: "frozen@acme.example", mode: "read" },
  ]);
  const box = { label: "box", email: "b@acme.example", refresh_token: "r", connectedAt: "2026-01-01T00:00:00Z", scopes: [], provider: "dropbox" } as unknown as import("./store").Account;
  return {
    ...orig,
    ...m,
    getAccount: async (label: string) => (label === "box" ? box : m.getAccount(label)),
    loadAccounts: async () => [...(await m.loadAccounts()), box],
  };
});

const jar = new Map<string, string>();
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (jar.has(name) ? { name, value: jar.get(name)! } : undefined) }),
}));

const { POST: action } = await import("../../app/upload/action/route");
const { PUT: chunkRoute } = await import("../../app/upload/chunk/route");
const { default: LinkPage } = await import("../../app/upload/[token]/page");
const { default: OwnerPage } = await import("../../app/upload/page");

type Handler = (args: Record<string, unknown>, ctx: ServerContext) => Promise<{ content: { text: string }[]; isError?: boolean }>;
function collect(register: (s: McpServer) => void): Record<string, Handler> {
  const tools: Record<string, Handler> = {};
  register({ registerTool: (name: string, _d: unknown, h: Handler) => void (tools[name] = h) } as unknown as McpServer);
  return tools;
}
async function call(tools: Record<string, Handler>, name: string, args: Record<string, unknown>) {
  const r = await tools[name]!(args, {} as ServerContext);
  const text = r.content[0]?.text ?? "";
  return { isError: r.isError === true, text, json: r.isError ? undefined : (JSON.parse(text) as Record<string, unknown>) };
}

function files(): Record<string, FakeFile> {
  return {
    root: { id: "root", name: "My Drive", mimeType: FOLDER_MIME, owners: [{ emailAddress: WORK }] },
    co: { id: "co", name: "01_Company", mimeType: FOLDER_MIME, parents: ["root"], owners: [{ emailAddress: WORK }] },
    other: { id: "other", name: "Other", mimeType: FOLDER_MIME, parents: ["root"], owners: [{ emailAddress: WORK }] },
  };
}

const GOOD = "2026-12-09_Acme_Offer.pdf";
let tools: Record<string, Handler>;
let b: FakeDrive;
let session = "";
let csrf = "";

beforeEach(async () => {
  process.env.VAULT_ALLOWED_EMAILS = "owner@example.com,alex@example.com";
  process.env.VAULT_JWT_SECRET = Buffer.alloc(32, 9).toString("base64");
  process.env.VAULT_ENC_KEY = Buffer.alloc(32, 3).toString("base64");
  process.env.VAULT_BASE_URL = BASE;
  setStore(memoryStore());
  b = fakeDrive(SPECS, files());
  setDriveFetch(b.fetchImpl);
  tools = collect(registerAllTools);
  jar.clear();
  session = await issueAdminSession(jwtEnv(), { email: "owner@example.com" });
  jar.set(ADMIN_COOKIE, session);
  csrf = csrfToken(session, process.env.VAULT_JWT_SECRET!);
});
afterEach(() => {
  delete process.env.VAULT_ALLOWED_EMAILS;
  setDriveFetch(undefined);
  setStore(undefined);
  vi.useRealTimers();
});

function post(body: Record<string, unknown>, headers: Record<string, string | undefined> = {}) {
  const h: Record<string, string> = { cookie: `${ADMIN_COOKIE}=${session}`, origin: BASE, "content-type": "application/json", "x-csrf-token": csrf };
  for (const [k, v] of Object.entries(headers)) if (v === undefined) delete h[k];
  else h[k] = v;
  return action(new Request(`${BASE}/upload/action`, { method: "POST", headers: h, body: JSON.stringify(body) }));
}
async function postJson(body: Record<string, unknown>, headers: Record<string, string | undefined> = {}) {
  const res = await post(body, headers);
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

async function begin(args: Record<string, unknown> = {}) {
  const r = await call(tools, "upload_begin", { account: "work", path: "work:/01_Company", allowNonStandardName: false, ...args });
  expect(r.isError, r.text).toBe(false);
  const url = r.json!.browserUploadUrl as string;
  return { ...r.json!, token: url.slice(`${BASE}/upload/`.length) } as Record<string, unknown> & { token: string; uploadId: string };
}

/** What the page's script does with the session URL: PUT the bytes straight to Google. */
async function putAll(url: string, data: Buffer) {
  const r = await b.fetchImpl(url, { method: "PUT", headers: { "Content-Range": `bytes 0-${data.length - 1}/${data.length}` }, body: new Uint8Array(data) });
  expect(r.status).toBe(200);
}

describe("upload tokens", () => {
  it("sign, verify, expire and keep their kind", async () => {
    const env = jwtEnv();
    const now = Math.floor(Date.now() / 1000);
    const t = await issueUploadToken(env, { label: "work", folderId: "co", uploadId: "abcdefghijklmnopqrstuv", maxBytes: 10 }, { now });
    const c = await verifyUploadToken(env, t);
    expect(c).toMatchObject({ label: "work", folderId: "co", uploadId: "abcdefghijklmnopqrstuv", maxBytes: 10, use: "upload" });
    expect(c.exp - c.iat).toBe(30 * 60);
    expect(LINK_TTL_SECONDS).toBe(30 * 60);
    const old = await issueUploadToken(env, { label: "work", folderId: "co", uploadId: "abcdefghijklmnopqrstuv" }, { now: now - 31 * 60 });
    await expect(verifyUploadToken(env, old)).rejects.toThrow(/exp/);
    await expect(verifyUploadToken(env, old, { graceSeconds: 3600 })).resolves.toBeTruthy();
    await expect(verifyAdminSession(env, t)).rejects.toThrow(/not a admin token/);
    await expect(verifyUploadToken(env, session)).rejects.toThrow(/not a upload token/);
  });
});

describe("upload_begin browser link", () => {
  it("adds browserUploadUrl, uploadId and expiresAt to the old result and stores a pending state", async () => {
    const r = await begin({ name: GOOD, mimeType: "application/pdf", size: 10 });
    expect(r).toMatchObject({ account: "work", folderId: "co", folderPath: "work:/01_Company", size: 10, uploadUrl: expect.stringMatching(/upload_id=/), browserUploadUrl: expect.stringMatching(/^https:\/\/crossdrive\.test\/upload\/[\w-]+\.[\w-]+\.[\w-]+$/) });
    expect(Date.parse(r.expiresAt as string) - Date.now()).toBeGreaterThan(29 * 60_000);
    expect(r.instructions).toMatch(/If you cannot send the bytes yourself/);
    const st = await readUploadState(r.uploadId);
    expect(st).toMatchObject({ state: "pending", label: "work", folderId: "co", name: GOOD, maxBytes: BROWSER_MAX_BYTES });
    // Encrypted at rest; the stored row holds neither the name nor the session.
    const raw = await getStore().read(`upload/${r.uploadId}`);
    expect(raw).not.toContain(GOOD);
    expect((await readAudit(1))[0]).toMatchObject({ tool: "upload_begin", account: "work", note: `uploadId ${r.uploadId}` });
  });

  it("needs neither name nor size for the browser path, defaults to the Inbox and opens no Drive session with browser=true", async () => {
    const r = await call(tools, "upload_begin", { account: "work", allowNonStandardName: false });
    expect(r.isError, r.text).toBe(false);
    expect(r.json).toMatchObject({ folderPath: "work:/Inbox", browserUploadUrl: expect.any(String) });
    expect(r.json!.uploadUrl).toBeUndefined();
    const r2 = await call(tools, "upload_begin", { account: "work", path: "work:/01_Company", name: GOOD, mimeType: "application/pdf", size: 5, browser: true, allowNonStandardName: false });
    expect(r2.json!.uploadUrl).toBeUndefined();
    expect(Object.keys(b.sessions)).toHaveLength(0);
  });

  it("refuses read-only and non-Google accounts and bad names before creating a link", async () => {
    const ro = await call(tools, "upload_begin", { account: "frozen", browser: true, allowNonStandardName: false });
    expect(ro.text).toBe("account frozen is read-only; change it on /connect");
    const box = await call(tools, "upload_begin", { account: "box", browser: true, allowNonStandardName: false });
    expect(box.text).toMatch(/Dropbox account; this tool works on Google accounts only/);
    const bad = await call(tools, "upload_begin", { account: "work", name: "offer.pdf", browser: true, allowNonStandardName: false });
    expect(bad.text).toMatch(/naming rule|YYYY/i);
    expect(await getStore().listPaths("upload/")).toEqual([]);
  });
});

describe("upload page routes", () => {
  it("refuse without the admin session, without the CSRF token and from another origin", async () => {
    const { token } = await begin();
    const start = { action: "start", token, name: GOOD, mimeType: "application/pdf", size: 4 };
    expect((await postJson(start, { "x-csrf-token": undefined })).status).toBe(403);
    expect((await postJson(start, { origin: "https://evil.example.com" })).json.error).toMatch(/another site/);
    jar.clear();
    const out = await postJson(start, { cookie: undefined });
    expect(out.status).toBe(401);
    const relay = await chunkRoute(new Request(`${BASE}/upload/chunk`, { method: "PUT", headers: { origin: BASE, "x-upload-token": token, "x-upload-offset": "0" }, body: new Uint8Array(4) }));
    expect(relay.status).toBe(401);
    expect(Object.keys(b.sessions)).toHaveLength(0);
  });

  it("opens the session with the Origin header in the destination folder, then confirms, records and audits the file", async () => {
    const { token, uploadId } = await begin();
    const pending = await call(tools, "upload_finish", { account: "work", uploadId });
    expect(pending.text).toMatch(/^Not uploaded yet — ask the user to open the link/);

    const data = Buffer.from("PDF-BYTES-SECRET");
    const s = await postJson({ action: "start", token, name: GOOD, mimeType: "application/pdf", size: data.length });
    expect(s.status, JSON.stringify(s.json)).toBe(200);
    expect(s.json).toMatchObject({ name: GOOD, size: data.length, received: 0, chunkBytes: 8 * 1024 * 1024, relayChunkBytes: RELAY_CHUNK_BYTES });
    const sess = Object.values(b.sessions)[0]!;
    expect(sess).toMatchObject({ origin: BASE, contentType: "application/pdf", declaredSize: data.length, meta: { name: GOOD, parents: ["co"], mimeType: "application/pdf" } });
    expect(await getStore().read(`${UPLOAD_MARKER_PREFIX}${uploadId}`)).not.toBeNull();

    const early = await postJson({ action: "finish", token });
    expect(early.json.error).toMatch(/not complete yet \(0 of 16 bytes/);
    const mid = await call(tools, "upload_finish", { account: "work", uploadId });
    expect(mid.text).toMatch(/^Not uploaded yet: .* is still uploading/);

    await putAll(s.json.sessionUrl as string, data);
    const f = await postJson({ action: "finish", token });
    expect(f.status, JSON.stringify(f.json)).toBe(200);
    expect(f.json).toMatchObject({ account: "work", name: GOOD, size: data.length, path: `work:/01_Company/${GOOD}`, hint: expect.stringMatching(/^attach driveFileId up\d+ from account work$/) });
    const entry = (await readAudit(1))[0]!;
    expect(entry).toMatchObject({ tool: "upload_finish", account: "work", actor: "owner@example.com", name: GOOD, size: data.length, to: "co", fileId: f.json.fileId });
    const audit = JSON.stringify(await readAuditAll(50));
    expect(audit).not.toContain("PDF-BYTES-SECRET");
    expect(audit).not.toContain("upload_id=");

    const done = await call(tools, "upload_finish", { account: "work", uploadId });
    expect(done.json).toMatchObject({ id: f.json.fileId, name: GOOD, uploadId, auditId: entry.id });
    expect(await readAudit(10)).toHaveLength(2); // begin, finish: the tool call did not audit twice
    // Finish is idempotent; the link cannot upload a second file.
    expect((await postJson({ action: "finish", token })).json.fileId).toBe(f.json.fileId);
    const again = await postJson({ action: "start", token, name: GOOD, mimeType: "application/pdf", size: 3 });
    expect(again.json).toMatchObject({ kind: "used" });
    expect(Object.keys(b.sessions)).toHaveLength(1);
  });

  it("is single-use: a different file is refused, the same file resumes the same session", async () => {
    const { token } = await begin();
    const a = await postJson({ action: "start", token, name: GOOD, mimeType: "application/pdf", size: 10 });
    const other = await postJson({ action: "start", token, name: "2026-12-09_Acme_Other.pdf", mimeType: "application/pdf", size: 10 });
    expect(other.json.error).toMatch(/already in use for 2026-12-09_Acme_Offer\.pdf/);
    const same = await postJson({ action: "start", token, name: GOOD, mimeType: "application/pdf", size: 10 });
    expect(same.json.sessionUrl).toBe(a.json.sessionUrl);
    expect(Object.keys(b.sessions)).toHaveLength(1);
  });

  it("uses the name from upload_begin and applies the naming rule to the final name", async () => {
    const fixed = await begin({ name: GOOD });
    const s = await postJson({ action: "start", token: fixed.token, name: "scan 7.pdf", mimeType: "application/pdf", size: 3 });
    expect(s.json.name).toBe(GOOD);
    const { token, uploadId } = await begin();
    const bad = await postJson({ action: "start", token, name: "scan 7.pdf", mimeType: "application/pdf", size: 3 });
    expect(bad.status).toBe(400);
    expect(bad.json.error).toMatch(/does not follow this Crossdrive's naming rule/);
    // A refusal does not use the link up.
    expect(await getStore().read(`${UPLOAD_MARKER_PREFIX}${uploadId}`)).toBeNull();
    const big = await begin({ maxBytes: 5 });
    expect((await postJson({ action: "start", token: big.token, name: GOOD, mimeType: "application/pdf", size: 6 })).json.error).toMatch(/at most 5 bytes/);
  });

  it("relays chunks through the server when the browser cannot reach Google", async () => {
    const { token } = await begin();
    const KB = 256 * 1024;
    const data = Buffer.alloc(KB + 9, "z");
    await postJson({ action: "start", token, name: GOOD, mimeType: "application/pdf", size: data.length });
    const put = (offset: number, body: Buffer, headers: Record<string, string> = {}) =>
      chunkRoute(new Request(`${BASE}/upload/chunk`, { method: "PUT", headers: { cookie: `${ADMIN_COOKIE}=${session}`, origin: BASE, "x-csrf-token": csrf, "x-upload-token": token, "x-upload-offset": String(offset), ...headers }, body: new Uint8Array(body) }));
    expect((await put(5, data.subarray(0, KB))).status).toBe(400);
    expect((await put(0, data.subarray(0, KB), { "x-csrf-token": "nope" })).status).toBe(403);
    const r1 = (await (await put(0, data.subarray(0, KB))).json()) as Record<string, unknown>;
    expect(r1).toEqual({ received: KB, complete: false });
    expect((await postJson({ action: "status", token })).json).toEqual({ received: KB, size: data.length, complete: false });
    const r2 = (await (await put(KB, data.subarray(KB))).json()) as Record<string, unknown>;
    expect(r2).toEqual({ received: data.length, complete: true });
    expect((await postJson({ action: "finish", token })).json).toMatchObject({ size: data.length });
  });

  it("refuses a link whose account became read-only, and rejects a file outside the destination folder", async () => {
    const t = await issueUploadToken(jwtEnv(), { label: "frozen", folderId: "co", uploadId: "frozenfrozenfrozen01" });
    await getStore().write("upload/frozenfrozenfrozen01", (await import("./crypto")).encryptJson({ uploadId: "frozenfrozenfrozen01", label: "frozen", folderId: "co", maxBytes: 9, state: "pending", createdAt: "", expiresAt: "", requestedBy: "x" }, process.env.VAULT_ENC_KEY!));
    const r = await postJson({ action: "start", token: t, name: GOOD, mimeType: "application/pdf", size: 3 });
    expect(r.json.error).toBe("account frozen is read-only; change it on /connect");
  });

  it("owner upload from /upload: new link in the inbox by default, refused for read-only and non-Google labels", async () => {
    const n = await postJson({ action: "new", account: "work" });
    expect(n.json).toMatchObject({ folderPath: "work:/Inbox", token: expect.any(String) });
    const p = await postJson({ action: "new", account: "work", path: "work:/Other" });
    expect(p.json.folderPath).toBe("work:/Other");
    expect((await postJson({ action: "new", account: "work", path: "personal:/X" })).json.error).toMatch(/must start with work:/);
    expect((await postJson({ action: "new", account: "frozen" })).json.error).toMatch(/read-only/);
    expect((await postJson({ action: "new", account: "box" })).json.error).toMatch(/Google accounts only/);
  });
});

describe("upload pages", () => {
  const render = async (el: Promise<unknown>) => renderToStaticMarkup((await el) as ReactElement);

  it("ask to sign in and come back to the link; explain expired and used links", async () => {
    const { token } = await begin();
    jar.clear();
    const out = await render(LinkPage({ params: Promise.resolve({ token }) }));
    expect(out).toContain(`/connect/login?next=${encodeURIComponent(`/upload/${token}`)}`);
    expect(out).not.toContain("01_Company");
    jar.set(ADMIN_COOKIE, session);
    const ok = await render(LinkPage({ params: Promise.resolve({ token }) }));
    expect(ok).toContain("work:/01_Company");
    expect(ok).toContain("Choose a file");
    const old = await issueUploadToken(jwtEnv(), { label: "work", folderId: "co", uploadId: "abcdefghijklmnopqrstuv" }, { now: Math.floor(Date.now() / 1000) - 3600 });
    const expired = await render(LinkPage({ params: Promise.resolve({ token: old }) }));
    expect(expired).toContain("This upload link has expired");
    expect(expired).toContain("ask Claude for a new upload link");
    const junk = await render(LinkPage({ params: Promise.resolve({ token: "nonsense" }) }));
    expect(junk).toContain("This upload link is not valid");
  });

  it("/upload lists only Google accounts with write access", async () => {
    const html = await render(OwnerPage());
    expect(html).toContain('<option value="work" selected="">');
    expect(html).not.toContain('value="frozen"');
    expect(html).not.toContain('value="box"');
    jar.clear();
    expect(await render(OwnerPage())).toContain("/connect/login?next=%2Fupload");
  });
});

describe("upload state pruning", () => {
  const link = (now: Date) => createUploadLink({ label: "work", folderId: "co", requestedBy: "test" }, now);

  it("removes state rows and single-use markers past the prune age; keeps recent and unreadable rows", async () => {
    const now = new Date("2026-12-09T12:00:00Z");
    const old = await link(new Date(now.getTime() - (PRUNE_AFTER_SECONDS + 60) * 1000));
    const fresh = await link(new Date(now.getTime() - (PRUNE_AFTER_SECONDS - 3600) * 1000));
    const store = getStore();
    await store.write(`${UPLOAD_MARKER_PREFIX}${old.uploadId}`, JSON.stringify({ by: "o", at: new Date(now.getTime() - (PRUNE_AFTER_SECONDS + 30) * 1000).toISOString() }));
    await store.write(`${UPLOAD_MARKER_PREFIX}${fresh.uploadId}`, JSON.stringify({ by: "o", at: now.toISOString() }));
    await store.write(`${UPLOAD_STATE_PREFIX}garbled-row-0000000`, "not encrypted");
    expect(PRUNE_AFTER_SECONDS).toBeGreaterThan(24 * 3600 + LINK_TTL_SECONDS);

    expect(await pruneUploads(now)).toEqual({ checked: 5, removed: 2 });
    expect(await readUploadState(old.uploadId)).toBeUndefined();
    expect(await store.read(`${UPLOAD_MARKER_PREFIX}${old.uploadId}`)).toBeNull();
    expect(await readUploadState(fresh.uploadId)).toMatchObject({ state: "pending" });
    expect(await store.read(`${UPLOAD_MARKER_PREFIX}${fresh.uploadId}`)).not.toBeNull();
    expect(await store.read(`${UPLOAD_STATE_PREFIX}garbled-row-0000000`)).toBe("not encrypted");
  });

  it("prunes a bounded number of rows per call; each new link prunes opportunistically", async () => {
    const then = new Date(Date.now() - (PRUNE_AFTER_SECONDS + 60) * 1000);
    for (let i = 0; i < 3; i++) await link(then);
    expect(await getStore().listPaths(UPLOAD_STATE_PREFIX)).toHaveLength(3);
    expect(await pruneUploads(new Date(), 1)).toEqual({ checked: 1, removed: 1 });
    expect(await getStore().listPaths(UPLOAD_STATE_PREFIX)).toHaveLength(2);
    const fresh = await begin();
    expect(await getStore().listPaths(UPLOAD_STATE_PREFIX)).toEqual([`${UPLOAD_STATE_PREFIX}${fresh.uploadId}`]);
  });
});
