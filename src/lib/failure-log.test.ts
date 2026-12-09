import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import { z } from "zod";
import { readAudit } from "./audit";
import { FOLDER_MIME } from "./drive";
import { FAILED_ERROR_MAX, FAILED_PER_TOOL_PER_MINUTE, logFailedCall, redactText, resetFailureLog, safeArgs, toolFamily } from "./failure-log";
import { withResultGuard } from "./guard";
import { setMailFetch } from "./mail";
import { setStore } from "./store";
import { fakeDrive, memoryStore, type FakeFile } from "./testing/fakeDrive";
import { fakeGmail } from "./testing/fakeGmail";
import { wrap } from "./toolkit";
import { registerAllTools, setDriveFetch } from "./tools";

const WORK = "alex@acme.example";
const GMAIL = ["drive", "gmail.compose", "gmail.modify", "gmail.send"];

vi.mock("./store", async (importOriginal) => {
  const orig = await importOriginal<typeof import("./store")>();
  const { storeMock } = await import("./testing/fakeDrive");
  return { ...orig, ...storeMock([{ label: "work", email: "alex@acme.example", scopes: ["drive", "gmail.compose", "gmail.modify", "gmail.send"] }]) };
});

type Result = { content: { text: string }[]; isError?: boolean };
type Handler = (args: unknown, ctx: ServerContext) => Promise<Result>;
type Def = { inputSchema: { "~standard": { validate(v: unknown): { value?: unknown; issues?: unknown[] } | Promise<{ value?: unknown; issues?: unknown[] }> } } };

function collect(register: (s: McpServer) => void) {
  const tools: Record<string, Handler> = {};
  const defs: Record<string, Def> = {};
  register({
    registerTool: (name: string, d: Def, h: Handler) => {
      tools[name] = h;
      defs[name] = d;
    },
  } as unknown as McpServer);
  return { tools, defs };
}

const CTX = { http: { authInfo: { token: "t", clientId: "client-1", scopes: [], extra: { email: "owner@acme.example" } } } } as unknown as ServerContext;

function files(): Record<string, FakeFile> {
  return {
    root: { id: "root", name: "My Drive", mimeType: FOLDER_MIME, owners: [{ emailAddress: WORK }] },
    folder: { id: "folder", name: "01_Company", mimeType: FOLDER_MIME, parents: ["root"], owners: [{ emailAddress: WORK }] },
    doc: { id: "doc", name: "notes.txt", mimeType: "text/plain", parents: ["root"], owners: [{ emailAddress: WORK }], size: "5", content: "hello" },
  };
}

const SECRET_BODY = "Confidential body text 7d1f";
const SECRET_HTML = "<p>Secret html 9a2c</p>";
const BASE64 = Buffer.from("generated attachment bytes 55e0").toString("base64");

describe("failure log", () => {
  let tools: Record<string, Handler>;
  let defs: Record<string, Def>;
  let drive: ReturnType<typeof fakeDrive>;
  let gmail: ReturnType<typeof fakeGmail>;

  beforeEach(() => {
    resetFailureLog();
    setStore(memoryStore());
    ({ tools, defs } = collect(registerAllTools));
    gmail = fakeGmail([{ label: "work", email: WORK, messages: [] }]);
    setMailFetch(gmail.fetchImpl);
    drive = fakeDrive([{ label: "work", email: WORK, scopes: GMAIL }], files());
    setDriveFetch(drive.fetchImpl);
  });
  afterEach(() => {
    setMailFetch(undefined);
    setDriveFetch(undefined);
    setStore(undefined);
  });

  it("logs a refused mail_draft with safe metadata only and returns the original error unchanged", async () => {
    const r = await tools.mail_draft!(
      {
        account: "work",
        to: ["sam@northwind.example", "kim@northwind.example"],
        cc: ["team@acme.example"],
        subject: "Quarterly figures",
        body: SECRET_BODY,
        html: SECRET_HTML,
        attachments: [{ driveFileId: "folder" }, { filename: "data.csv", mimeType: "text/csv", contentBase64: BASE64 }],
      },
      CTX,
    );
    expect(r.isError).toBe(true);
    expect(r.content[0]!.text).toMatch(/Cannot attach a folder/);
    const [entry, ...rest] = await readAudit(10);
    expect(rest).toEqual([]);
    expect(entry).toMatchObject({
      tool: "mail_draft",
      account: "work",
      actor: "owner@acme.example",
      failed: true,
      errorKind: "error",
      args: {
        account: "work",
        subject: "Quarterly figures",
        attachments: { count: 2, drive: [{ driveFileId: "folder" }], content: 1 },
        counts: { to: 2, cc: 1, body: SECRET_BODY.length, html: SECRET_HTML.length },
      },
    });
    expect(entry!.error).toMatch(/Cannot attach a folder/);
    expect(entry!.readOnly).toBeUndefined();
    const s = JSON.stringify(entry);
    for (const leak of [SECRET_BODY, SECRET_HTML, BASE64, "data.csv", "sam@northwind.example", "team@acme.example"]) expect(s).not.toContain(leak);
    expect(gmail.log.filter((l) => l.method === "POST")).toHaveLength(0);
  });

  it("logs sheet cell values and put content as counts, never the values", async () => {
    await tools.sheet_append!({ account: "work", fileId: "missing", range: "Sheet1", rows: [["secret cell 31ab", 5]] }, CTX);
    await tools.put!({ account: "work", folderId: "nope", name: "x.txt", content: "secret file text 88cd" }, CTX);
    const all = JSON.stringify(await readAudit(10));
    expect(all).not.toContain("secret cell 31ab");
    expect(all).not.toContain("secret file text 88cd");
    const put = (await readAudit(10)).find((e) => e.tool === "put")!;
    expect(put).toMatchObject({ failed: true, args: { folderId: "nope", name: "x.txt", counts: { content: 21 } } });
  });

  it("does not mask the original error when the audit write fails", async () => {
    const broken = memoryStore();
    broken.write = async () => {
      throw new Error("store down");
    };
    setStore(broken);
    const r = await tools.mail_draft!({ account: "work", to: ["a@b.example"], subject: "s", body: "b", attachments: [{ driveFileId: "folder" }] }, CTX);
    expect(r.isError).toBe(true);
    expect(r.content[0]!.text).toMatch(/Cannot attach a folder/);
    expect(r.content[0]!.text).not.toMatch(/store down/);
  });

  it("rethrows a handler's own exception after logging it", async () => {
    const reg: Record<string, Handler> = {};
    const server = withResultGuard({ registerTool: (n: string, _d: unknown, h: Handler) => void (reg[n] = h) } as unknown as McpServer);
    server.registerTool("boom", { inputSchema: z.object({ account: z.string() }) }, (async () => {
      throw new Error("raw failure");
    }) as never);
    await expect(reg.boom!({ account: "work" }, CTX)).rejects.toThrow("raw failure");
    expect((await readAudit(5))[0]).toMatchObject({ tool: "boom", failed: true, error: "raw failure", account: "work" });
  });

  it("marks rejected arguments as validation failures, before the handler runs", async () => {
    const v = await defs.mkdir!.inputSchema["~standard"].validate({ account: "work", path: "work:/Projects", name: "New" });
    expect(v.issues).toBeUndefined();
    const r = await tools.mkdir!(v.value, CTX);
    expect(r.isError).toBe(true);
    expect(r.content[0]!.text).toMatch(/^Input validation error: Invalid arguments for tool mkdir: .*unknown argument "path"/);
    expect(drive.log.filter((l) => l.method !== "GET")).toHaveLength(0);
    expect((await readAudit(5))[0]).toMatchObject({ tool: "mkdir", failed: true, errorKind: "validation", args: { account: "work", path: "work:/Projects", argKeys: ["account", "path", "name"] } });
    // Valid arguments pass through untouched.
    const ok = await defs.mkdir!.inputSchema["~standard"].validate({ account: "work", parentPath: "work:/", name: "New" });
    expect(ok.value).toEqual({ account: "work", parentPath: "work:/", name: "New" });
  });

  it("marks a zod error thrown inside a handler as a validation failure", async () => {
    const reg: Record<string, Handler> = {};
    const server = withResultGuard({ registerTool: (n: string, _d: unknown, h: Handler) => void (reg[n] = h) } as unknown as McpServer);
    server.registerTool("zodfail", { inputSchema: z.object({}), annotations: { readOnlyHint: true } }, wrap(async () => z.string().parse(5)) as never);
    const r = await reg.zodfail!({}, CTX);
    expect(r.isError).toBe(true);
    expect((await readAudit(5))[0]).toMatchObject({ tool: "zodfail", errorKind: "validation", readOnly: true });
  });

  it("the audit tool shows failed entries marked failed: true, and failedOnly filters them", async () => {
    expect((await tools.mkdir!({ account: "work", parentPath: "work:/", name: "Made" }, CTX)).isError).toBeFalsy();
    expect((await tools.trash!({ account: "work", fileId: "nope" }, CTX)).isError).toBe(true);
    const all = JSON.parse((await tools.audit!({ limit: 10 }, CTX)).content[0]!.text) as { entries: { tool: string; failed?: boolean }[] };
    expect(all.entries.map((e) => [e.tool, e.failed === true])).toEqual([
      ["trash", true],
      ["mkdir", false],
    ]);
    const failed = JSON.parse((await tools.audit!({ limit: 10, failedOnly: true }, CTX)).content[0]!.text) as { entries: { tool: string }[] };
    expect(failed.entries.map((e) => e.tool)).toEqual(["trash"]);
  });

  it("undo refuses failed entries and changes nothing", async () => {
    // Drive answers the trash with an error: the call fails and is logged with the fileId.
    drive = fakeDrive([{ label: "work", email: WORK, scopes: GMAIL }], files(), { failPatchWith: 500 });
    setDriveFetch(drive.fetchImpl);
    expect((await tools.trash!({ account: "work", fileId: "doc" }, CTX)).isError).toBe(true);
    const [entry] = await readAudit(5, undefined, undefined, "only");
    expect(entry).toMatchObject({ tool: "trash", failed: true, args: { fileId: "doc" } });
    const patches = drive.log.filter((l) => l.method !== "GET").length;
    const r = JSON.parse((await tools.undo!({ id: entry!.id }, CTX)).content[0]!.text) as { items: { status: string; message: string }[] };
    expect(r.items[0]).toMatchObject({ status: "refused" });
    expect(r.items[0]!.message).toMatch(/failed call/);
    expect(drive.log.filter((l) => l.method !== "GET").length).toBe(patches);
  });

  it("caps failed entries per tool per minute and reports the dropped count on the next entry", async () => {
    const t0 = Date.UTC(2026, 11, 9, 10, 0, 0);
    for (let i = 0; i < FAILED_PER_TOOL_PER_MINUTE + 5; i++) await logFailedCall({ tool: "trash", kind: "error", error: "nope", args: { account: "work" }, readOnly: false }, t0 + i);
    // Another tool still gets its own budget within the same minute.
    await logFailedCall({ tool: "rename", kind: "error", error: "nope", args: {}, readOnly: false }, t0 + 100);
    let entries = await readAudit(100);
    expect(entries.filter((e) => e.tool === "trash")).toHaveLength(FAILED_PER_TOOL_PER_MINUTE);
    expect(entries.find((e) => e.tool === "rename")).toMatchObject({ droppedFailures: 5 });
    await logFailedCall({ tool: "trash", kind: "error", error: "again", args: {}, readOnly: false }, t0 + 61_000);
    entries = await readAudit(100);
    expect(entries.filter((e) => e.tool === "trash")).toHaveLength(FAILED_PER_TOOL_PER_MINUTE + 1);
  });

  it("redacts secrets and URL query strings and cuts long errors", async () => {
    const jwt = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiJ4In0", "c2lnbmF0dXJlLXZhbHVl"].join(".");
    const msg = `Upload failed for https://storage.example/upload?sig=abc123&token=zzz; Authorization: Bearer abcdefghijklmnop; access_token=ya29.secretvalue123; id ${jwt}`;
    const out = redactText(msg);
    for (const leak of ["sig=abc123", "zzz", "abcdefghijklmnop", "ya29.secretvalue123", jwt]) expect(out).not.toContain(leak);
    expect(out).toContain("https://storage.example/upload?[redacted]");
    await logFailedCall({ tool: "put", kind: "error", error: `${msg} ${"x ".repeat(600)}`, args: { account: "work" }, readOnly: false });
    const [e] = await readAudit(1);
    expect(e!.error!.length).toBeLessThanOrEqual(FAILED_ERROR_MAX);
    expect(e!.error).not.toContain("abc123");
  });

  it("keeps only allow-listed argument keys per tool family", () => {
    expect(toolFamily("github_issue_create")).toBe("kit");
    expect(toolFamily("upload_begin")).toBe("drive");
    expect(toolFamily("calendar_event_create")).toBe("calendar");
    expect(safeArgs("github_issue_create", { account: "gh", repoId: "R_1", title: "Secret plan", body: "text", dryRun: false })).toEqual({
      account: "gh",
      repoId: "R_1",
      dryRun: false,
      argKeys: ["account", "repoId", "title", "body", "dryRun"],
    });
    expect(safeArgs("calendar_event_create", { account: "work", summary: "Board", description: "agenda 1234", attendees: ["a@b.c"] })).toMatchObject({
      summary: "Board",
      counts: { description: 11, attendees: 1 },
    });
    expect(JSON.stringify(safeArgs("supabase_execute_sql", { account: "db", project: "abc", sql: "select secret from t" }))).not.toContain("secret");
    expect(safeArgs("batch", { operations: [{ op: "move", account: "work", fileId: "f1", toPath: "work:/A", newName: "x" }] })).toMatchObject({
      operations: { count: 1, items: [{ op: "move", account: "work", fileId: "f1", toPath: "work:/A" }] },
    });
  });
});
