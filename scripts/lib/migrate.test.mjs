import { describe, expect, it } from "vitest";
import {
  blobHeaders,
  blobListUrl,
  blobStoreId,
  httpError,
  isBlobDownloadUrl,
  parseArgs,
  planCopy,
  readConfig,
  summarize,
  supabaseHeaders,
  supabaseInsert,
  supabaseListUrl,
} from "./migrate.mjs";

const ENV = {
  BLOB_READ_WRITE_TOKEN: "vercel_blob_rw_store123_secretpart",
  VAULT_SUPABASE_URL: "https://ref.supabase.co/",
  VAULT_SUPABASE_SERVICE_KEY: "sb-service-key",
};

describe("blob-to-supabase helpers", () => {
  it("parses arguments", () => {
    expect(parseArgs([])).toEqual({ dryRun: false, prefix: "", help: false });
    expect(parseArgs(["--dry-run", "--prefix", "audit/"])).toEqual({ dryRun: true, prefix: "audit/", help: false });
    expect(() => parseArgs(["--prefix"])).toThrow(/needs a value/);
    expect(() => parseArgs(["--delete"])).toThrow(/Unknown argument/);
  });

  it("reads the config, names missing variables and never echoes values", () => {
    const cfg = readConfig(ENV);
    expect(cfg).toEqual({ blobToken: ENV.BLOB_READ_WRITE_TOKEN, storeId: "store123", supabaseUrl: "https://ref.supabase.co", supabaseKey: "sb-service-key" });
    expect(readConfig({ ...ENV, VAULT_SUPABASE_URL: undefined, CROSSDRIVE_SUPABASE_URL: "https://other.supabase.co" }).supabaseUrl).toBe("https://other.supabase.co");
    const err = (() => {
      try {
        readConfig({ VAULT_SUPABASE_SERVICE_KEY: "sb-service-key" });
      } catch (e) {
        return e.message;
      }
    })();
    expect(err).toMatch(/BLOB_READ_WRITE_TOKEN, CROSSDRIVE_SUPABASE_URL/);
    expect(err).not.toContain("sb-service-key");
    expect(() => readConfig({ ...ENV, VAULT_SUPABASE_URL: "http://ref.supabase.co" })).toThrow(/https/);
    expect(() => readConfig({ ...ENV, BLOB_READ_WRITE_TOKEN: "nonsense" })).toThrow(/Vercel Blob/);
  });

  it("builds Vercel Blob requests like @vercel/blob", () => {
    expect(blobStoreId("vercel_blob_rw_abc_def")).toBe("abc");
    const cfg = readConfig(ENV);
    expect(blobHeaders(cfg)).toEqual({ authorization: `Bearer ${ENV.BLOB_READ_WRITE_TOKEN}`, "x-api-version": "13", "x-vercel-blob-store-id": "store123" });
    expect(blobListUrl()).toBe("https://vercel.com/api/blob?limit=1000");
    expect(blobListUrl({ prefix: "audit/", cursor: "c1" })).toBe("https://vercel.com/api/blob?limit=1000&prefix=audit%2F&cursor=c1");
  });

  it("sends the Blob token only to Vercel Blob hosts", () => {
    expect(isBlobDownloadUrl("https://store123.private.blob.vercel-storage.com/accounts.enc")).toBe(true);
    expect(isBlobDownloadUrl("https://evil.example/accounts.enc")).toBe(false);
    expect(isBlobDownloadUrl("https://blob.vercel-storage.com.evil.example/x")).toBe(false);
    expect(isBlobDownloadUrl("http://store123.private.blob.vercel-storage.com/x")).toBe(false);
    expect(isBlobDownloadUrl("not a url")).toBe(false);
  });

  it("builds Supabase requests: keyset listing and insert-or-ignore", () => {
    const cfg = readConfig(ENV);
    expect(supabaseHeaders(cfg)).toMatchObject({ apikey: "sb-service-key", Authorization: "Bearer sb-service-key" });
    expect(supabaseListUrl(cfg)).toBe("https://ref.supabase.co/rest/v1/crossdrive_store?select=path&order=path.asc&limit=1000");
    expect(supabaseListUrl(cfg, "audit/a b&c")).toBe("https://ref.supabase.co/rest/v1/crossdrive_store?select=path&path=gt.audit%2Fa%20b%26c&order=path.asc&limit=1000");
    const ins = supabaseInsert(cfg, "accounts.enc", "cipher");
    expect(ins.init.method).toBe("POST");
    expect(ins.init.headers.Prefer).toBe("resolution=ignore-duplicates,return=representation");
    expect(JSON.parse(ins.init.body)).toEqual({ path: "accounts.enc", body: "cipher" });
  });

  it("plans the copy: skips existing paths, dedupes and sorts", () => {
    expect(planCopy(["b", "a", "c", "a"], new Set(["c"]))).toEqual({ copy: ["a", "b"], skip: ["c"] });
    expect(planCopy([], [])).toEqual({ copy: [], skip: [] });
  });

  it("error and summary texts carry no secrets", () => {
    expect(httpError("Supabase", "insert", 401, "bad key sb-service-key", ["sb-service-key"])).toBe("Supabase: insert failed with HTTP 401: bad key [redacted]");
    expect(httpError("Vercel Blob", "list", 403, "")).toBe("Vercel Blob: list failed with HTTP 403");
    expect(summarize({ copied: 2, skipped: 1, failed: 0, dryRun: true })).toBe("would copy 2, skipped 1 (already in Supabase), failed 0");
  });
});
