import type { Metadata } from "next";
import { cookies } from "next/headers";
import { env } from "@/lib/config";
import { csrfToken } from "@/lib/csrf";
import { mailScheduleOverview, type MailScheduleView } from "@/lib/mail-schedule";
import { ADMIN_COOKIE, adminEmail } from "@/lib/http";
import { serviceById } from "@/lib/services/index";
import { cleanupStagedMedia } from "@/lib/services/media";
import { pendingForAdmin } from "@/lib/services/outbox";
import { schedulerHealth, type SchedulerHealth } from "@/lib/services/schedule";
import { parseGroupBy } from "@/lib/connect-dashboard";
import { loadAccounts } from "@/lib/store";
import { OutboxSignedOut, OutboxView, type OutboxRow } from "./view";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Outbox", robots: { index: false, follow: false } };

/** Admin only (same session as /connect): the approval queue of the service kit (src/lib/services/outbox.ts). */
export default async function OutboxPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  if (!(await adminEmail())) return <OutboxSignedOut />;
  const sp = await searchParams;
  const str = (k: string) => (typeof sp[k] === "string" ? (sp[k] as string) : null);
  const session = (await cookies()).get(ADMIN_COOKIE)?.value ?? "";
  const csrf = csrfToken(session, env("JWT_SECRET") ?? "");
  let rows: OutboxRow[] = [];
  let loadError: string | undefined;
  let scheduler: SchedulerHealth | undefined;
  let mail: MailScheduleView[] = [];
  // Staged media past its TTL goes when the owner looks, too (best effort, never blocks the page).
  await cleanupStagedMedia().catch(() => undefined);
  try {
    rows = (await pendingForAdmin()).map((view) => {
      const def = serviceById(view.service);
      return { view, serviceName: def?.name ?? view.service, toolTitle: def?.tools.find((t) => t.name === view.tool)?.title ?? view.tool };
    });
    mail = (await mailScheduleOverview()).items;
    const mailCount = (st: string) => mail.filter((m) => m.state === st).length;
    scheduler = await schedulerHealth(new Date(), async () => ({
      scheduled: rows.filter((r) => r.view.state === "scheduled").length + mailCount("scheduled"),
      missed: rows.filter((r) => r.view.state === "missed").length + mailCount("missed"),
    }));
  } catch (e) {
    loadError = e instanceof Error ? e.message : String(e);
  }
  const by = parseGroupBy(sp.by);
  const groupOf: Record<string, string> = {};
  if (by === "company") for (const a of await loadAccounts().catch(() => [])) if (a.group) groupOf[a.label] = a.group;
  return <OutboxView csrf={csrf} rows={rows} notice={str("notice")} error={str("error")} loadError={loadError} by={by} groupOf={groupOf} scheduler={scheduler} mail={mail} />;
}
