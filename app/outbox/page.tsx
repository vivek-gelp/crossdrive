import type { Metadata } from "next";
import { cookies } from "next/headers";
import { env } from "@/lib/config";
import { csrfToken } from "@/lib/csrf";
import { ADMIN_COOKIE, adminEmail } from "@/lib/http";
import { serviceById } from "@/lib/services/index";
import { pendingForAdmin } from "@/lib/services/outbox";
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
  try {
    rows = (await pendingForAdmin()).map((view) => {
      const def = serviceById(view.service);
      return { view, serviceName: def?.name ?? view.service, toolTitle: def?.tools.find((t) => t.name === view.tool)?.title ?? view.tool };
    });
  } catch (e) {
    loadError = e instanceof Error ? e.message : String(e);
  }
  return <OutboxView csrf={csrf} rows={rows} notice={str("notice")} error={str("error")} loadError={loadError} />;
}
