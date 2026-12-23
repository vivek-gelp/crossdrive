/**
 * Wiring of the OneDrive / Dropbox providers into the shared tool set: registration in tools.ts, the Google-only
 * guards, the accounts and find tools with mixed providers, instructions, token checks and revocation.
 */
import type { McpServer } from "@modelcontextprotocol/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildInstructions } from "../instructions";
import { registerAllTools, registerReadTools } from "../tools";
import { setProviderFetch } from "./env";
import { call, collect, setupHarness, teardownHarness, ACCOUNTS, type Harness } from "./testing/harness";
import { checkProviderToken, DROPBOX_REVOKE_URL, revokeDropboxToken, revokeMicrosoftToken } from "./tokens";

vi.mock("../store", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../store")>();
  const { providerStoreMock } = await import("./testing/storeMock");
  return { ...orig, ...providerStoreMock() };
});

let h: Harness;
beforeEach(() => {
  h = setupHarness();
});
afterEach(() => teardownHarness());

function names(register: (s: McpServer) => void): string[] {
  const out: string[] = [];
  register({ registerTool: (name: string) => void out.push(name) } as unknown as McpServer);
  return out;
}

const byLabel = (label: string) => ACCOUNTS.find((a) => a.label === label)!;

describe("registration", () => {
  it("full tokens get the Drive, mail and provider tools once each", () => {
    const all = names(registerAllTools);
    expect(new Set(all).size).toBe(all.length);
    expect(all).toEqual(expect.arrayContaining(["status", "tree", "undo", "transfer", "cloud_list", "cloud_find", "cloud_read", "cloud_mkdir", "cloud_move", "cloud_rename", "cloud_trash"]));
  });

  it("read-only tokens get the provider read tools only", () => {
    const read = names((s) => registerReadTools(s));
    expect(read).toEqual(expect.arrayContaining(["cloud_list", "cloud_find", "cloud_read", "status", "tree"]));
    expect(read).not.toContain("transfer");
    expect(read).not.toContain("cloud_trash");
  });
});

describe("Google-only tools with a OneDrive or Dropbox label", () => {
  it("list, tree and mail_search explain which tools to use instead", async () => {
    const tools = collect(registerAllTools);
    const list = await call(tools, "list", { account: "work", path: "/" });
    expect(list.isError).toBe(true);
    expect(list.text).toMatch(/"work" is a OneDrive account; this tool works on Google accounts only/);
    expect(list.text).toMatch(/cloud_list/);
    const tree = await call(tools, "tree", { account: "client-a", depth: 1 });
    expect(tree.text).toMatch(/Dropbox account.*transfer/);
    const mail = await call(tools, "mail_search", { account: "client-a", query: "x", limit: 5 });
    expect(mail.isError).toBe(true);
    expect(mail.text).toMatch(/Google \(Gmail\), Microsoft \(Outlook\) and Hostinger mail accounts only/);
  });

  it("find on one non-Google account is refused; find across all skips them with a note", async () => {
    const tools = collect(registerAllTools);
    const one = await call(tools, "find", { query: "notes", account: "work", limit: 10, foldersOnly: false, includeShared: true });
    expect(one.text).toMatch(/OneDrive account.*cloud_find/);
    const all = await call(tools, "find", { query: "notes", limit: 10, foldersOnly: false, includeShared: true });
    expect(all.isError).toBe(false);
    const skipped = all.json!.skipped as { account: string; provider: string }[];
    expect(skipped.map((s) => s.account).sort()).toEqual(["archive", "client-a", "client-b", "work"]);
    expect(all.json!.partial).toBe(false);
    expect((all.json!.errors as unknown[]).length).toBe(0);
    expect((all.json!.results as { path: string }[]).map((r) => r.path)).toContain("personal:/Projects/notes.txt");
  });
});

describe("fan-out tools with mixed providers", () => {
  const NON_GOOGLE = ["archive", "client-a", "client-b", "work"];
  const skippedOf = (json: Record<string, unknown>) => json.skipped as { account: string; provider: string; note: string }[];

  it("inbox without account covers the Google accounts and lists the others under skipped", async () => {
    const tools = collect(registerAllTools);
    const all = await call(tools, "inbox", {});
    expect(all.isError, all.text).toBe(false);
    expect((all.json!.accounts as { account: string }[]).map((x) => x.account)).toEqual(["personal", "backup"]);
    expect(skippedOf(all.json!).map((s) => s.account).sort()).toEqual(NON_GOOGLE);
    expect(skippedOf(all.json!).find((s) => s.account === "work")).toMatchObject({ provider: "microsoft", note: expect.stringMatching(/OneDrive account.*cloud_list/) });
    expect(h.ms.log).toHaveLength(0);
    const one = await call(tools, "inbox", { account: "work" });
    expect(one.isError).toBe(true);
    expect(one.text).toMatch(/"work" is a OneDrive account; this tool works on Google accounts only/);
    const google = await call(tools, "inbox", { account: "backup" });
    expect(google.isError, google.text).toBe(false);
    expect(google.json!.skipped).toBeUndefined();
  });

  it("changes without accounts covers the Google accounts and lists the others under skipped", async () => {
    const tools = collect(registerAllTools);
    const all = await call(tools, "changes", { since: "2020-01-01", limit: 50, includeShared: true });
    expect(all.isError, all.text).toBe(false);
    expect(all.json!.accounts).toEqual(["personal", "backup"]);
    expect(skippedOf(all.json!).map((s) => s.account).sort()).toEqual(NON_GOOGLE);
    expect(skippedOf(all.json!).find((s) => s.account === "client-a")).toMatchObject({ provider: "dropbox", note: expect.stringMatching(/Dropbox account/) });
    const named = await call(tools, "changes", { accounts: ["personal", "client-a"], since: "7d", limit: 50, includeShared: true });
    expect(named.isError).toBe(true);
    expect(named.text).toMatch(/"client-a" is a Dropbox account; this tool works on Google accounts only/);
    const google = await call(tools, "changes", { accounts: ["personal"], since: "7d", limit: 50, includeShared: true });
    expect(google.isError, google.text).toBe(false);
    expect(google.json!.skipped).toBeUndefined();
  });

  it("a Supabase label is skipped by the default fan-out and refused when named", async () => {
    ACCOUNTS.push({ label: "db", email: "db@example.com", provider: "supabase", mode: "read", refresh_token: "rt-db", connectedAt: "2026-01-01T00:00:00Z" });
    try {
      const tools = collect(registerAllTools);
      for (const [name, args] of [
        ["inbox", {}],
        ["changes", { since: "2020-01-01", limit: 50, includeShared: true }],
        ["duplicates", { acrossAccounts: true, scope: "mine", minSize: 1 }],
      ] as const) {
        const r = await call(tools, name, args);
        expect(r.isError, r.text).toBe(false);
        expect(skippedOf(r.json!).find((x) => x.account === "db")).toMatchObject({ provider: "supabase", note: "Supabase account: not a file store" });
      }
      expect((await call(tools, "inbox", { account: "db" })).text).toMatch(/Supabase account; this tool works on Google accounts only/);
    } finally {
      ACCOUNTS.pop();
    }
  });

  it("duplicates acrossAccounts compares the Google accounts by default; a named non-Google account is reported in errors", async () => {
    const tools = collect(registerAllTools);
    const all = await call(tools, "duplicates", { acrossAccounts: true, scope: "mine", minSize: 1 });
    expect(all.isError, all.text).toBe(false);
    expect(all.json!.errors).toEqual([]);
    expect(skippedOf(all.json!).map((s) => s.account).sort()).toEqual(NON_GOOGLE);
    const named = await call(tools, "duplicates", { acrossAccounts: true, accounts: ["personal", "work"], scope: "mine", minSize: 1 });
    expect(named.isError, named.text).toBe(false);
    expect(named.json!.skipped).toBeUndefined();
    const errors = named.json!.errors as { account: string; error: string }[];
    expect(errors.map((e) => e.account)).toEqual(["work"]);
    expect(errors[0]!.error).toMatch(/OneDrive account; this tool works on Google accounts only/);
  });
});

describe("accounts tool", () => {
  it("lists Google accounts with storage and other providers with a note, without calling Drive for them", async () => {
    const tools = collect(registerAllTools);
    const r = await call(tools, "accounts", {});
    const rows = r.json!.accounts as Record<string, unknown>[];
    expect(rows).toHaveLength(6);
    expect(rows.find((x) => x.label === "personal")).toMatchObject({ provider: "google", storageUsed: 1, storageQuota: 2 });
    const work = rows.find((x) => x.label === "work")!;
    expect(work).toMatchObject({ provider: "microsoft", mode: "write", gmail: false });
    expect(work.note).toMatch(/cloud_list/);
    expect(work.error).toBeUndefined();
    expect(rows.find((x) => x.label === "archive")).toMatchObject({ provider: "microsoft", mode: "read" });
    expect(rows.find((x) => x.label === "client-a")).toMatchObject({ provider: "dropbox" });
  });
});

describe("instructions", () => {
  it("mention cloud_* and transfer only when a non-Google account is connected", () => {
    const google = [{ label: "personal" }];
    const mixed = [{ label: "personal" }, { label: "work", provider: "microsoft" as const }];
    expect(buildInstructions(google, { full: true })).not.toMatch(/cloud_list|transfer copies/);
    const full = buildInstructions(mixed, { full: true });
    expect(full).toContain("work (OneDrive, beta, no mail)");
    expect(full).toMatch(/cloud_list.*cloud_trash/);
    expect(full).toMatch(/transfer copies or moves/);
    expect(full).toMatch(/status reports token health/);
    expect(full).toMatch(/undo/);
    expect(full).toMatch(/dryRun=true/);
    const read = buildInstructions(mixed, { full: false });
    expect(read).toMatch(/cloud_list, cloud_find and cloud_read/);
    expect(read).not.toMatch(/transfer|cloud_trash/);
  });
});

describe("token check and revocation", () => {
  it("checks OneDrive and Dropbox refresh tokens live", async () => {
    expect(await checkProviderToken(byLabel("work"))).toEqual({ expiresInSec: 3600 });
    expect(await checkProviderToken(byLabel("client-a"))).toEqual({ expiresInSec: 14400 });
    expect(h.ms.log.filter((l) => l.url.includes("/oauth2/v2.0/token"))).toHaveLength(1);
  });

  it("revokes a Dropbox grant with the token it refreshes; Microsoft has no revoke endpoint", async () => {
    const revoked: string[] = [];
    setProviderFetch((async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url === DROPBOX_REVOKE_URL) {
        revoked.push(String((init?.headers as Record<string, string>).Authorization));
        return new Response("null", { status: 200 });
      }
      return h.dbx.fetchImpl(input, init);
    }) as typeof fetch);
    expect(await revokeDropboxToken("rt-client-a")).toBe(true);
    expect(revoked).toEqual(["Bearer dbx-tok-client-a"]);
    expect(await revokeMicrosoftToken()).toBe(false);
  });
});
