import { NextResponse } from "next/server";
import { googleClientProblem, VERSION } from "@/lib/config";
import { configWarnings } from "@/lib/status";
import { storageNotices } from "@/lib/storage-info";
import { accountProvider, getStore, gmailGranted, loadAccounts } from "@/lib/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Public liveness/status. Counts and booleans only: no labels, e-mails or env values (those are on /connect for the owner).
 * `notices` are informational (the Blob free-tier limit) and never make `ok` false; `warnings` do.
 */
export async function GET() {
  const warnings = configWarnings();
  const store = getStore();

  let accounts = 0;
  let gmailAccounts = 0;
  let supabaseAccounts = 0;
  try {
    const list = await loadAccounts();
    accounts = list.length;
    gmailAccounts = list.filter((a) => accountProvider(a) === "google" && gmailGranted(a)).length;
    supabaseAccounts = list.filter((a) => accountProvider(a) === "supabase").length;
  } catch {
    warnings.push("Could not load accounts.");
  }

  return NextResponse.json(
    {
      ok: warnings.length === 0,
      service: "crossdrive",
      version: VERSION,
      storage: store.kind,
      accounts,
      gmailAccounts,
      supabaseAccounts,
      googleConfigured: googleClientProblem() === null,
      warnings,
      notices: storageNotices(store.kind),
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}
