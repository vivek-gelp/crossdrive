import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { appendAudit, readAudit } from "./audit";
import { redeemOnce } from "./once";
import { getStore, loadAccounts, saveAccounts, setStore, type Account } from "./store";
import { SupabaseStore, supabaseConfig, supabaseConfigProblem, supabaseKeyKind, supabaseKeyProblem } from "./store-supabase";
import { FAKE_SUPABASE_URL, fakeSupabase, type FakeSupabase } from "./testing/fakeSupabase";

const KEY = "sb_secret_test-service-key-value";

let fake: FakeSupabase;
let store: SupabaseStore;

beforeEach(() => {
  fake = fakeSupabase({ key: KEY });
  store = new SupabaseStore({ url: FAKE_SUPABASE_URL, key: KEY }, fake.fetch);
});

describe("SupabaseStore operations", () => {
  it("reports its kind", () => {
    expect(store.kind).toBe("supabase");
  });

  it("read returns null for a missing path and the body after write; write overwrites", async () => {
    expect(await store.read("accounts.enc")).toBeNull();
    await store.write("accounts.enc", "v1");
    expect(await store.read("accounts.enc")).toBe("v1");
    await store.write("accounts.enc", "v2");
    expect(await store.read("accounts.enc")).toBe("v2");
    expect(fake.rows.size).toBe(1);
    const upsert = fake.requests.find((r) => r.method === "POST");
    expect(upsert?.prefer).toMatch(/resolution=merge-duplicates/);
  });

  it("encodes paths with reserved characters", async () => {
    const odd = "audit/2026-11-29/a b&c=d,e(f)+g%h#i?.json";
    await store.write(odd, "x");
    expect(await store.read(odd)).toBe("x");
    expect(await store.listPaths("audit/2026-11-29/")).toEqual([odd]);
    await store.remove(odd);
    expect(await store.read(odd)).toBeNull();
  });

  it("createIfAbsent creates once, then reports the existing row without overwriting it", async () => {
    expect(await store.createIfAbsent("oauth-used/code/abc", "first")).toBe(true);
    expect(await store.createIfAbsent("oauth-used/code/abc", "second")).toBe(false);
    expect(await store.read("oauth-used/code/abc")).toBe("first");
    const inserts = fake.requests.filter((r) => r.method === "POST");
    for (const r of inserts) expect(r.prefer).toMatch(/resolution=ignore-duplicates.*return=representation/);
  });

  it("redeemOnce on this store is single-use", async () => {
    setStore(store);
    expect(await redeemOnce("code", "jti-12345678")).toBe(true);
    expect(await redeemOnce("code", "jti-12345678")).toBe(false);
    setStore(undefined);
  });

  it("remove deletes one row and is a no-op for a missing one", async () => {
    await store.write("a/1", "x");
    await store.write("a/2", "y");
    await store.remove("a/1");
    await store.remove("a/missing");
    expect([...fake.rows.keys()]).toEqual(["a/2"]);
  });

  it("listPaths uses a key range (not LIKE), so _ and % in prefixes are literal", async () => {
    for (const p of ["a_b/1", "axb/2", "a%b/3", "a_b", "a_c/4", "b/5"]) await store.write(p, "x");
    expect(await store.listPaths("a_b/")).toEqual(["a_b/1"]);
    expect(await store.listPaths("a%")).toEqual(["a%b/3"]);
    expect(await store.listPaths("a_")).toEqual(["a_b", "a_b/1", "a_c/4"]);
    expect(await store.listPaths("")).toEqual(["a%b/3", "a_b", "a_b/1", "a_c/4", "axb/2", "b/5"]);
    const list = fake.requests.find((r) => r.method === "GET" && r.url.includes("order="));
    expect(list?.url).not.toMatch(/like/i);
    expect(list?.url).toMatch(/path=gte\./);
    expect(list?.url).toMatch(/path=lt\./);
  });

  it("listPaths pages past the 1000-row cap until exhausted, sorted", async () => {
    const want: string[] = [];
    for (let i = 0; i < 2500; i++) {
      const p = `audit/2026-11-29/${String(i).padStart(5, "0")}.json`;
      want.push(p);
      fake.rows.set(p, { body: "{}", updated_at: "2026-11-29T00:00:00Z" });
    }
    fake.rows.set("audit/2026-11-30/x.json", { body: "{}", updated_at: "2026-11-30T00:00:00Z" });
    const got = await store.listPaths("audit/2026-11-29/");
    expect(got).toHaveLength(2500);
    expect(got).toEqual(want);
  });

  it("listPaths also pages correctly when the server caps rows lower than the page size", async () => {
    const small = fakeSupabase({ key: KEY, maxRows: 300 });
    const s = new SupabaseStore({ url: FAKE_SUPABASE_URL, key: KEY }, small.fetch);
    for (let i = 0; i < 1000; i++) small.rows.set(`p/${String(i).padStart(4, "0")}`, { body: "x", updated_at: "" });
    expect(await s.listPaths("p/")).toHaveLength(1000);
  });

  it("listTop folds sub-folders and direct files through the RPC", async () => {
    for (const p of ["audit/2026-11-28/a.json", "audit/2026-11-28/b.json", "audit/2026-11-29/c.json", "audit/2026-11-09.jsonl", "accounts.enc"]) {
      await store.write(p, "x");
    }
    expect(await store.listTop("audit/")).toEqual({
      folders: ["audit/2026-11-28/", "audit/2026-11-29/"],
      files: ["audit/2026-11-09.jsonl"],
    });
    expect(fake.requests.some((r) => r.url.endsWith("/rest/v1/rpc/crossdrive_list_top"))).toBe(true);
  });

  it("sends the key as apikey and bearer, and talks to the configured project only", async () => {
    await store.read("x");
    expect(fake.requests.every((r) => r.url.startsWith(`${FAKE_SUPABASE_URL}/rest/v1/`))).toBe(true);
    const wrong = new SupabaseStore({ url: FAKE_SUPABASE_URL, key: "wrong" }, fake.fetch);
    await expect(wrong.read("x")).rejects.toThrow(/Supabase.*401/);
  });
});

describe("SupabaseStore failures are loud and never leak the key", () => {
  it.each([
    ["read", (s: SupabaseStore) => s.read("a")],
    ["write", (s: SupabaseStore) => s.write("a", "b")],
    ["createIfAbsent", (s: SupabaseStore) => s.createIfAbsent("a", "b")],
    ["remove", (s: SupabaseStore) => s.remove("a")],
    ["listPaths", (s: SupabaseStore) => s.listPaths("a/")],
    ["listTop", (s: SupabaseStore) => s.listTop("a/")],
  ])("%s throws naming Supabase and the HTTP status", async (_op, call) => {
    fake.failNext(503);
    const err = await call(store).then(
      () => null,
      (e: unknown) => e as Error,
    );
    expect(err?.message).toMatch(/Supabase/);
    expect(err?.message).toMatch(/503/);
    expect(err?.message).not.toContain(KEY);
  });

  it("a network error names Supabase without the key", async () => {
    const s = new SupabaseStore({ url: FAKE_SUPABASE_URL, key: KEY }, (async () => {
      throw new TypeError(`fetch failed for key ${KEY}`);
    }) as unknown as typeof fetch);
    await expect(s.read("a")).rejects.toThrow(/Supabase/);
    await expect(s.read("a")).rejects.not.toThrow(KEY);
  });

  it("refuses a non-https URL at call time", async () => {
    const s = new SupabaseStore({ url: "http://abcdefghij.supabase.co", key: KEY }, fake.fetch);
    await expect(s.read("a")).rejects.toThrow(/https/);
    expect(fake.requests).toHaveLength(0);
  });
});

describe("Supabase configuration", () => {
  it("needs both variables; accepts CROSSDRIVE_ and legacy VAULT_ names; strips trailing slashes", () => {
    expect(supabaseConfig({})).toBeNull();
    expect(supabaseConfig({ VAULT_SUPABASE_URL: FAKE_SUPABASE_URL })).toBeNull();
    expect(supabaseConfig({ VAULT_SUPABASE_URL: `${FAKE_SUPABASE_URL}/`, VAULT_SUPABASE_SERVICE_KEY: KEY })).toEqual({ url: FAKE_SUPABASE_URL, key: KEY });
    expect(supabaseConfig({ CROSSDRIVE_SUPABASE_URL: FAKE_SUPABASE_URL, CROSSDRIVE_SUPABASE_SERVICE_KEY: KEY })).toEqual({ url: FAKE_SUPABASE_URL, key: KEY });
  });
  it("names a half-configured or malformed setup without printing values", () => {
    expect(supabaseConfigProblem({})).toBeNull();
    expect(supabaseConfigProblem({ VAULT_SUPABASE_URL: FAKE_SUPABASE_URL, VAULT_SUPABASE_SERVICE_KEY: KEY })).toBeNull();
    expect(supabaseConfigProblem({ VAULT_SUPABASE_URL: FAKE_SUPABASE_URL })).toMatch(/CROSSDRIVE_SUPABASE_SERVICE_KEY/);
    const p = supabaseConfigProblem({ VAULT_SUPABASE_SERVICE_KEY: KEY });
    expect(p).toMatch(/CROSSDRIVE_SUPABASE_URL/);
    expect(p).not.toContain(KEY);
    expect(supabaseConfigProblem({ VAULT_SUPABASE_URL: "http://x.supabase.co", VAULT_SUPABASE_SERVICE_KEY: KEY })).toMatch(/https/);
  });
});

/** A legacy Supabase JWT key with the given role claim (unsigned: only the payload shape matters). */
function legacyKey(role: string): string {
  const b = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${b({ alg: "HS256", typ: "JWT" })}.${b({ iss: "supabase", ref: "abcdefghij", role })}.c2lnbmF0dXJl`;
}

describe("Supabase key trap: a public key in the secret-key variable", () => {
  const PUB = "sb_publishable_AbCdEf123456";
  it("classifies keys by prefix or JWT role without exposing them", () => {
    expect(supabaseKeyKind(KEY)).toBe("secret");
    expect(supabaseKeyKind(` ${PUB}`)).toBe("publishable");
    expect(supabaseKeyKind(legacyKey("anon"))).toBe("anon");
    expect(supabaseKeyKind(legacyKey("service_role"))).toBe("service_role");
    expect(supabaseKeyKind("a.b.c")).toBe("unknown");
    expect(supabaseKeyKind("something-else")).toBe("unknown");
  });

  it("names the publishable and anon keys as the cause, never printing them", () => {
    const p = supabaseKeyProblem(PUB);
    expect(p).toMatch(/CROSSDRIVE_SUPABASE_SERVICE_KEY looks like the publishable key/);
    expect(p).toMatch(/use the secret key that starts with sb_secret_/);
    expect(p).not.toContain(PUB);
    const anon = legacyKey("anon");
    expect(supabaseKeyProblem(anon)).toMatch(/legacy anon key/);
    expect(supabaseKeyProblem(anon)).not.toContain(anon);
    expect(supabaseKeyProblem(KEY)).toBeNull();
    expect(supabaseKeyProblem(legacyKey("service_role"))).toBeNull();
    expect(supabaseConfigProblem({ VAULT_SUPABASE_URL: FAKE_SUPABASE_URL, VAULT_SUPABASE_SERVICE_KEY: PUB })).toMatch(/publishable key/);
  });

  it("the store refuses a publishable key before any request, with the clear message", async () => {
    const s = new SupabaseStore({ url: FAKE_SUPABASE_URL, key: PUB }, fake.fetch);
    const err = await s.read("a").then(
      () => null,
      (e: unknown) => e as Error,
    );
    expect(err?.message).toMatch(/^Supabase store: .*looks like the publishable key.*sb_secret_/);
    expect(err?.message).not.toContain(PUB);
    expect(fake.requests).toHaveLength(0);
  });

  it("turns 401 and 42501 from PostgREST into an error naming the likely key mix-up", async () => {
    const wrong = new SupabaseStore({ url: FAKE_SUPABASE_URL, key: "wrong" }, fake.fetch);
    await expect(wrong.read("x")).rejects.toThrow(/HTTP 401.*key was refused.*sb_secret_.*not the publishable or anon key/);
    const denied = new SupabaseStore({ url: FAKE_SUPABASE_URL, key: KEY }, (async () =>
      new Response(JSON.stringify({ code: "42501", message: "permission denied for table crossdrive_store" }), { status: 401 })) as unknown as typeof fetch);
    const err = await denied.write("a", "b").then(
      () => null,
      (e: unknown) => e as Error,
    );
    expect(err?.message).toMatch(/HTTP 401 42501: permission denied for table crossdrive_store \(the key was refused/);
    const forbidden = new SupabaseStore({ url: FAKE_SUPABASE_URL, key: KEY }, (async () =>
      new Response(JSON.stringify({ code: "42501", message: "permission denied" }), { status: 403 })) as unknown as typeof fetch);
    await expect(forbidden.read("a")).rejects.toThrow(/42501.*sb_secret_/);
  });
});

describe("getStore selection order", () => {
  const KEYS = ["VAULT_SUPABASE_URL", "VAULT_SUPABASE_SERVICE_KEY", "BLOB_READ_WRITE_TOKEN"] as const;
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    for (const k of KEYS) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
    setStore(undefined);
  });
  afterEach(() => {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    setStore(undefined);
  });

  it("Supabase when both variables are set, even with a Blob token", () => {
    Object.assign(process.env, { VAULT_SUPABASE_URL: FAKE_SUPABASE_URL, VAULT_SUPABASE_SERVICE_KEY: KEY, BLOB_READ_WRITE_TOKEN: "vercel_blob_rw_x_y" });
    expect(getStore().kind).toBe("supabase");
  });
  it("Blob when only the Blob token is set, or Supabase is half-configured", () => {
    Object.assign(process.env, { BLOB_READ_WRITE_TOKEN: "vercel_blob_rw_x_y", VAULT_SUPABASE_URL: FAKE_SUPABASE_URL });
    expect(getStore().kind).toBe("blob");
  });
  it("memory when nothing is set", () => {
    expect(getStore().kind).toBe("memory");
  });
});

describe("accounts and audit on the Supabase store", () => {
  const savedEnc = process.env.VAULT_ENC_KEY;
  beforeEach(() => {
    process.env.VAULT_ENC_KEY = Buffer.alloc(32, 7).toString("base64");
    setStore(store);
  });
  afterEach(() => {
    if (savedEnc === undefined) delete process.env.VAULT_ENC_KEY;
    else process.env.VAULT_ENC_KEY = savedEnc;
    setStore(undefined);
  });

  it("saves and loads encrypted accounts", async () => {
    expect(await loadAccounts(true)).toEqual([]);
    const a: Account = { label: "personal", email: "alex@example.com", refresh_token: "rt-secret", connectedAt: "2026-11-29T00:00:00Z", scopes: ["drive"] };
    await saveAccounts([a]);
    expect(fake.rows.get("accounts.enc")?.body).not.toContain("rt-secret");
    setStore(store); // drops the per-instance cache
    expect(await loadAccounts(true)).toEqual([a]);
  });

  it("appends and reads audit entries", async () => {
    const e1 = await appendAudit({ tool: "mkdir", account: "personal", actor: "alex@example.com", name: "A" });
    const e2 = await appendAudit({ tool: "rename", account: "personal", actor: "alex@example.com", name: "B" });
    expect([...fake.rows.keys()].filter((k) => k.startsWith("audit/"))).toHaveLength(2);
    const got = await readAudit(10);
    expect(got.map((e) => e.id)).toEqual([e2.id, e1.id]);
  });
});
