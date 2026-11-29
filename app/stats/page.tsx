import type { Metadata } from "next";
import { adminEmail } from "@/lib/http";
import { parseRange } from "@/lib/stats";
import { loadStats } from "@/lib/stats-store";
import { StatsSignedOut, StatsView } from "./view";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Visits", robots: { index: false, follow: false } };

/** Admin only (same session as /connect). Viewing it also compacts finished days of the counter. */
export default async function StatsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  if (!(await adminEmail())) return <StatsSignedOut />;
  const sp = await searchParams;
  const range = parseRange(typeof sp.range === "string" ? sp.range : null);
  try {
    return <StatsView report={await loadStats(range)} />;
  } catch (e) {
    return (
      <main className="stack">
        <h1>Visits</h1>
        <div className="notice notice-err">
          <p>Could not load the numbers: {e instanceof Error ? e.message : String(e)}</p>
          <p>Check /health for the store status, then reload this page.</p>
        </div>
      </main>
    );
  }
}
