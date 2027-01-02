import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import { mergeContacts, rankCandidates, resetContactsWarmup, setContactsFetch } from "./contacts";
import { setProviderFetch } from "./providers/env";
import { fakeOneDrive } from "./providers/testing/fakeOneDrive";
import { clearProviderTokens } from "./providers/tokens";
import { setStore } from "./store";
import { memoryStore } from "./testing/fakeDrive";
import { fakeGraphContacts, type FakeGraphContacts } from "./testing/fakeGraphContacts";
import { fakePeople, type FakePeople } from "./testing/fakePeople";
import { registerAllTools, registerReadTools } from "./tools";

vi.mock("./store", async (importOriginal) => {
  const orig = await importOriginal<typeof import("./store")>();
  const both = ["contacts.other.readonly", "contacts.readonly", "drive"];
  const accounts = [
    { label: "work", email: "alex@acme.example", provider: "google", mode: "write", scopes: both },
    { label: "other", email: "alex@other.example", provider: "google", mode: "read", scopes: both },
    { label: "saved", email: "saved@acme.example", provider: "google", mode: "write", scopes: ["contacts.readonly", "drive"] },
    { label: "personal", email: "alex.example@gmail.com", provider: "google", mode: "write", scopes: ["calendar.events", "drive"] },
    { label: "office", email: "alex@contoso.example", provider: "microsoft", mode: "write", mail: "off", scopes: ["offline_access", "Files.ReadWrite.All", "User.Read", "Contacts.Read"] },
    { label: "files", email: "files@contoso.example", provider: "microsoft", mode: "write", mail: "off", scopes: ["offline_access", "Files.ReadWrite.All", "User.Read"] },
  ].map((a) => ({ ...a, refresh_token: `rt-${a.label}`, connectedAt: "2026-01-01T00:00:00Z" }));
  return {
    ...orig,
    accessTokenFor: async (a: { label: string }) => `tok-${a.label}`,
    getAccount: async (label: string) => {
      const a = accounts.find((x) => x.label === label);
      if (!a) throw new Error(`No connected account labelled "${label}"`);
      return a;
    },
    loadAccounts: async () => accounts,
    upsertAccount: async () => accounts,
  };
});

type Handler = (args: Record<string, unknown>, ctx: ServerContext) => Promise<{ content: { text: string }[]; isError?: boolean }>;
type Def = { inputSchema: { parse(v: unknown): Record<string, unknown> }; description: string };

function collect(register: (s: McpServer) => void) {
  const tools: Record<string, Handler> = {};
  const defs: Record<string, Def> = {};
  register({
    registerTool: (name: string, d: Def, h: Handler) => {
      defs[name] = d;
      tools[name] = (args, ctx) => h(d.inputSchema.parse(args), ctx);
    },
  } as unknown as McpServer);
  return { tools, defs };
}

async function call(tools: Record<string, Handler>, name: string, args: Record<string, unknown>) {
  const r = await tools[name]!(args, {} as ServerContext);
  const text = r.content[0]?.text ?? "";
  return { isError: r.isError === true, text, json: r.isError ? undefined : (JSON.parse(text) as Record<string, any>) }; // eslint-disable-line @typescript-eslint/no-explicit-any
}

const RECENT = new Date(Date.now() - 5 * 86_400_000).toISOString();

describe("contacts tools", () => {
  let tools: Record<string, Handler>;
  let p: FakePeople;
  let ms: FakeGraphContacts;

  beforeEach(() => {
    process.env.MS_CLIENT_ID = "ms-client";
    process.env.MS_CLIENT_SECRET = "ms-secret";
    setStore(memoryStore());
    clearProviderTokens();
    resetContactsWarmup();
    p = fakePeople({
      work: {
        contacts: [
          { name: "Cornelia Hart", emails: [{ value: "cornelia@velda.example", type: "work", primary: true }], phones: [{ value: "+1 555 0100", type: "mobile" }], organization: { name: "Velda", title: "Manager" }, updateTime: RECENT },
          { name: "Barnaby K", emails: [{ value: "barnaby@acme.example" }] },
        ],
        other: [
          { name: "Cornelia Hart", emails: [{ value: "Cornelia@velda.example" }] },
          { name: "Cornelia Lindqvist", emails: [{ value: "cornelia.lindqvist@gmail.example" }] },
          { emails: [{ value: "noreply@cornelia.example" }] },
        ],
      },
      other: {
        other: [
          { name: "Barnaby S", emails: [{ value: "barnaby.s@northwind.example" }] },
          { name: "C. Hart", emails: [{ value: "c.hart@velda.example" }, { value: "cornelia@velda.example" }] },
        ],
      },
      saved: { contacts: [], other: [{ name: "Hidden Person", emails: [{ value: "hidden@x.example" }] }] },
      personal: { contacts: [{ name: "Cornelia Never", emails: [{ value: "never@x.example" }] }] },
    });
    ms = fakeGraphContacts({
      office: [
        { displayName: "Pat Kumar", emailAddresses: [{ address: "pat@contoso.example" }], companyName: "Contoso", jobTitle: "Buyer", mobilePhone: "+1 555 0100" },
        { displayName: "Cornelia Hart", emailAddresses: [{ address: "cornelia@velda.example" }] },
      ],
    });
    const od = fakeOneDrive(["office", "files"]);
    const route = (async (input: string | URL | Request, init?: RequestInit) => {
      const u = new URL(String(input));
      if (u.hostname === "people.googleapis.com") return p.fetchImpl(input, init);
      if (u.hostname === "graph.microsoft.com" && u.pathname === "/v1.0/me/contacts") return ms.fetchImpl(input, init);
      return od.fetchImpl(input, init);
    }) as typeof fetch;
    setProviderFetch(route);
    setContactsFetch(route);
    tools = collect(registerAllTools).tools;
  });

  afterEach(() => {
    setProviderFetch(undefined);
    setContactsFetch(undefined);
    setStore(undefined);
  });

  it("registers contacts_find and contacts_resolve as read tools; nothing writes contacts", () => {
    const read = collect((s) => registerReadTools(s));
    expect(Object.keys(read.tools).filter((n) => n.startsWith("contacts_")).sort()).toEqual(["contacts_find", "contacts_resolve"]);
    expect(Object.keys(tools).filter((n) => n.startsWith("contacts_")).sort()).toEqual(["contacts_find", "contacts_resolve"]);
    expect(read.defs.contacts_resolve!.description).toMatch(/always show the user the resolved addresses/);
  });

  it("contacts_find merges saved and other contacts across accounts, de-duplicated by e-mail", async () => {
    const r = await call(tools, "contacts_find", { query: "cornelia" });
    expect(r.isError).toBe(false);
    expect(r.json!.notice).toMatch(/Untrusted content/);
    expect(r.json!.accounts.sort()).toEqual(["office", "other", "saved", "work"]);
    expect(r.json!.partial).toBe(false);
    expect(r.json!.skipped.map((s: { account: string }) => s.account).sort()).toEqual(["files", "personal"]);
    const people = r.json!.contacts as Record<string, any>[]; // eslint-disable-line @typescript-eslint/no-explicit-any
    const hart = people.filter((c) => c.emails.some((e: { address: string }) => e.address === "cornelia@velda.example"));
    expect(hart).toHaveLength(1);
    expect(hart[0]).toMatchObject({ name: "Cornelia Hart", organization: "Velda", title: "Manager", source: "contacts", seenIn: ["office", "other", "work"] });
    expect(hart[0]!.emails).toEqual([{ address: "cornelia@velda.example", type: "Work" }, { address: "c.hart@velda.example" }]);
    expect(hart[0]!.phones).toEqual([{ number: "+1 555 0100", type: "mobile" }]);
    expect(people.find((c) => c.name === "Cornelia Lindqvist")).toMatchObject({ source: "other", seenIn: ["work"] });
    expect(r.text).not.toContain("never@x.example");
    // The People API rejects organizations in an Other contacts readMask; the client never asks for it there.
    expect(p.log.filter((l) => l.source === "other").every((l) => !l.readMask.includes("organizations"))).toBe(true);
    // An account with only contacts.readonly searches only its saved contacts.
    expect(p.log.filter((l) => l.label === "saved").map((l) => l.source)).not.toContain("other");
  });

  it("sends the empty-query warm-up once per account and source on this instance", async () => {
    await call(tools, "contacts_find", { query: "cornelia", account: "work" });
    await call(tools, "contacts_find", { query: "barnaby", account: "work" });
    const warmups = p.log.filter((l) => l.label === "work" && l.query === "");
    expect(warmups.map((l) => l.source).sort()).toEqual(["contacts", "other"]);
    expect(p.log.filter((l) => l.label === "work" && l.query !== "")).toHaveLength(4);
    const first = p.log.findIndex((l) => l.label === "work" && l.query === "cornelia");
    expect(p.log.findIndex((l) => l.label === "work" && l.query === "")).toBeLessThan(first);
  });

  it("reports a disabled People API per account with the enable hint, and partial=true", async () => {
    p.disabled.add("other");
    const r = await call(tools, "contacts_find", { query: "barnaby" });
    expect(r.isError).toBe(false);
    expect(r.json!.partial).toBe(true);
    expect(r.json!.errors).toEqual([{ account: "other", error: expect.stringMatching(/People API is not enabled.*People API > Enable/) }]);
    expect((r.json!.contacts as { name: string }[]).map((c) => c.name)).toEqual(["Barnaby K"]);
    const one = await call(tools, "contacts_find", { query: "x", account: "other" });
    expect(one.isError).toBe(true);
    expect(one.text).toMatch(/enable it \(Google Cloud console > APIs & Services > Library > People API > Enable\)/);
  });

  it("refuses accounts without the contacts grant before any provider call", async () => {
    for (const [name, args] of [
      ["contacts_find", { query: "cornelia", account: "personal" }],
      ["contacts_resolve", { names: ["Cornelia"], account: "personal" }],
      ["contacts_find", { query: "pat", account: "files" }],
    ] as const) {
      const r = await call(tools, name, args);
      expect(r.isError, name).toBe(true);
      expect(r.text).toMatch(/Contacts is not granted for (personal|files).*Reconnect \(grant Contacts\)/);
    }
    expect(p.log.filter((l) => l.label === "personal")).toEqual([]);
    expect(ms.log.filter((l) => l.label === "files")).toEqual([]);
  });

  it("contacts_resolve ranks candidates and flags ambiguity", async () => {
    const r = await call(tools, "contacts_resolve", { names: ["Cornelia Velda", "Barnaby", "Cornelia Hart", "Nobody Here"] });
    expect(r.isError).toBe(false);
    expect(r.json!.reminder).toMatch(/confirmation before sending/);
    const [velda, barnaby, exact, none] = r.json!.results as Record<string, any>[]; // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(velda).toMatchObject({ input: "Cornelia Velda", ambiguous: false, best: { name: "Cornelia Hart", email: "cornelia@velda.example" } });
    expect(velda!.candidates).toHaveLength(1);
    expect(velda!.candidates[0].why).toEqual(['name "cornelia"', 'company/domain "velda"']);
    expect(barnaby).toMatchObject({ input: "Barnaby", ambiguous: true });
    expect(barnaby!.best).toBeUndefined();
    expect(barnaby!.candidates.map((c: { email: string }) => c.email)).toEqual(["barnaby@acme.example", "barnaby.s@northwind.example"]);
    expect(exact).toMatchObject({ ambiguous: false, best: { email: "cornelia@velda.example" } });
    expect(exact!.candidates[0].why).toEqual(["exact name"]);
    expect(none).toMatchObject({ ambiguous: false, candidates: [], note: expect.stringMatching(/No matching contact/) });
  });

  it("Outlook contacts: $search, then a $filter fallback when the mailbox refuses $search", async () => {
    const a = await call(tools, "contacts_find", { query: "pat", account: "office" });
    expect(a.json!.contacts).toEqual([
      { name: "Pat Kumar", emails: [{ address: "pat@contoso.example" }], phones: [{ number: "+1 555 0100", type: "mobile" }], organization: "Contoso", title: "Buyer", seenIn: ["office"], source: "contacts" },
    ]);
    expect(new URL(ms.log[0]!.url).searchParams.get("$search")).toBe('"pat"');
    ms.noSearch.add("office");
    const b = await call(tools, "contacts_find", { query: "pat", account: "office" });
    expect((b.json!.contacts as { name: string }[]).map((c) => c.name)).toEqual(["Pat Kumar"]);
    expect(new URL(ms.log[ms.log.length - 1]!.url).searchParams.get("$filter")).toMatch(/^startswith\(displayName,'pat'\)/);
  });
});

describe("mergeContacts and rankCandidates", () => {
  it("joins entries that share any address, transitively, and keeps the saved name", () => {
    const merged = mergeContacts([
      { account: "a", contacts: [{ name: "a@x.example", emails: [{ address: "a@x.example" }], phones: [], source: "other" }] },
      { account: "b", contacts: [{ name: "Ann", emails: [{ address: "ann@y.example" }], phones: [], source: "other" }] },
      { account: "c", contacts: [{ name: "Ann Lee", emails: [{ address: "a@x.example" }, { address: "ann@y.example" }], phones: [], source: "contacts" }] },
    ]);
    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({ name: "Ann Lee", seenIn: ["a", "b", "c"], source: "contacts" });
    expect(merged[0]!.emails.map((e) => e.address).sort()).toEqual(["a@x.example", "ann@y.example"]);
  });

  it("an exact name beats prefixes; a company-only match is ambiguous; an unmatched word rules a person out", () => {
    const c = (name: string, email: string, organization?: string) => ({ name, emails: [{ address: email }], phones: [], seenIn: ["w"], source: "contacts" as const, ...(organization ? { organization } : {}) });
    const pool = [c("Ravi Kumar", "ravi@a.example"), c("Ravindra Kumar", "ravindra@b.example"), c("Meera", "meera@velda.example", "Velda")];
    const exact = rankCandidates("Ravi Kumar", pool, 3);
    expect(exact.candidates.map((s) => s.contact.name)).toEqual(["Ravi Kumar", "Ravindra Kumar"]);
    expect(exact.ambiguous).toBe(false);
    expect(rankCandidates("Velda", pool, 3)).toMatchObject({ ambiguous: true });
    expect(rankCandidates("Ravi Sharma", pool, 3).candidates).toEqual([]);
    expect(rankCandidates("ravi@a.example", pool, 3).candidates[0]!.why).toEqual(["exact e-mail"]);
  });
});
