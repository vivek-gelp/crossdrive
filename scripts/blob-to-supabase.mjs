#!/usr/bin/env node
/**
 * Copy every blob of a Crossdrive Vercel Blob store into the Supabase `crossdrive_store` table, so the account
 * list (`accounts.enc`) and the audit history survive the switch to Supabase. Plain Node 20+, no dependencies.
 *
 *   node scripts/blob-to-supabase.mjs [--dry-run] [--prefix audit/]
 *
 * Env: BLOB_READ_WRITE_TOKEN (source), CROSSDRIVE_SUPABASE_URL and CROSSDRIVE_SUPABASE_SERVICE_KEY (destination;
 * legacy VAULT_ names accepted). Run supabase/schema.sql first. Paths already in Supabase are skipped and never
 * overwritten; nothing is deleted. Each blob read counts against the Blob store's monthly operations, so run it once
 * the store is readable again. Prints paths and counts only, never secrets or contents.
 */
import {
  blobHeaders,
  blobListUrl,
  httpError,
  isBlobDownloadUrl,
  parseArgs,
  planCopy,
  readConfig,
  summarize,
  supabaseHeaders,
  supabaseInsert,
  supabaseListUrl,
  USAGE,
} from "./lib/migrate.mjs";

async function errorMessage(res) {
  try {
    const j = await res.json();
    return typeof j?.message === "string" ? j.message : typeof j?.error?.message === "string" ? j.error.message : "";
  } catch {
    return "";
  }
}

async function listBlobs(cfg, prefix) {
  const out = [];
  let cursor;
  do {
    const res = await fetch(blobListUrl({ prefix, cursor }), { headers: blobHeaders(cfg) });
    if (!res.ok) throw new Error(httpError("Vercel Blob", "list", res.status, await errorMessage(res), [cfg.blobToken]));
    const j = await res.json();
    for (const b of j.blobs ?? []) out.push({ pathname: b.pathname, url: b.url });
    cursor = j.hasMore ? j.cursor : undefined;
  } while (cursor);
  return out;
}

async function listSupabase(cfg) {
  const have = new Set();
  let after;
  for (;;) {
    const res = await fetch(supabaseListUrl(cfg, after), { headers: supabaseHeaders(cfg) });
    if (!res.ok) throw new Error(httpError("Supabase", "list", res.status, await errorMessage(res), [cfg.supabaseKey]));
    const rows = await res.json();
    if (!Array.isArray(rows) || rows.length === 0) break;
    for (const r of rows) have.add(r.path);
    after = rows[rows.length - 1].path;
  }
  return have;
}

async function copyOne(cfg, blob) {
  if (!isBlobDownloadUrl(blob.url)) throw new Error("listing returned a download URL outside Vercel Blob; not sent the token there");
  const res = await fetch(blob.url, { headers: { authorization: `Bearer ${cfg.blobToken}` } });
  if (!res.ok) throw new Error(httpError("Vercel Blob", "read", res.status, "", [cfg.blobToken]));
  const body = await res.text();
  const { url, init } = supabaseInsert(cfg, blob.pathname, body);
  const put = await fetch(url, init);
  if (!put.ok) throw new Error(httpError("Supabase", "insert", put.status, await errorMessage(put), [cfg.supabaseKey]));
  const rows = await put.json();
  return Array.isArray(rows) && rows.length > 0 ? "copied" : "skipped";
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(USAGE);
    return;
  }
  const cfg = readConfig();
  const blobs = await listBlobs(cfg, args.prefix);
  const have = await listSupabase(cfg);
  const byPath = new Map(blobs.map((b) => [b.pathname, b]));
  const plan = planCopy([...byPath.keys()], have);
  console.log(`${blobs.length} blob(s) found, ${plan.skip.length} already in Supabase, ${plan.copy.length} to copy.`);
  let copied = 0;
  let skipped = plan.skip.length;
  let failed = 0;
  for (const p of plan.copy) {
    if (args.dryRun) {
      console.log(`would copy ${p}`);
      copied++;
      continue;
    }
    try {
      const r = await copyOne(cfg, byPath.get(p));
      if (r === "copied") copied++;
      else skipped++;
      console.log(`${r} ${p}`);
    } catch (e) {
      failed++;
      console.error(`FAILED ${p}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  console.log(summarize({ copied, skipped, failed, dryRun: args.dryRun }));
  if (failed) process.exitCode = 1;
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : String(e));
  process.exitCode = 1;
});
