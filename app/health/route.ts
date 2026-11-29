import { NextResponse } from "next/server";
import { googleClientProblem, VERSION } from "@/lib/config";
import { schedulerHealth, type SchedulerState } from "@/lib/services/schedule";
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

  // Scheduled sending: off (no CRON_SECRET or Blob store), ok, or stalled (items scheduled, no tick for 20 minutes).
  let scheduler: SchedulerState = "off";
  try {
    scheduler = (await schedulerHealth()).state;
  } catch {
    warnings.push("Could not read the scheduler state.");
  }
  if (scheduler === "stalled") warnings.push("Scheduled sending has stalled: items are scheduled but the timer has not called /api/cron/dispatch for 20 minutes or more.");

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
      scheduler,
      warnings,
      notices: storageNotices(store.kind),
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}
