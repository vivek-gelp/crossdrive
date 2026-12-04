import { NextResponse } from "next/server";
import { baseUrl, env } from "@/lib/config";
import { checkCsrf, cookieValue } from "@/lib/csrf";
import { ADMIN_COOKIE, adminEmail } from "@/lib/http";
import { cancelMailSchedule } from "@/lib/mail-schedule";
import { approveItem, rejectAll, rejectItem } from "@/lib/services/outbox";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// An approval runs one service call (with its plan); give it the same room as the MCP route's slices.
export const maxDuration = 60;

/**
 * Approve or reject outbox items: POST + admin session + CSRF token bound to that session + Origin check, exactly as
 * /connect/action. Redirects back to /outbox with a notice. No MCP tool can reach these actions.
 */
export async function POST(req: Request) {
  const url = new URL(req.url);
  const back = (key: "notice" | "error", msg: string) =>
    NextResponse.redirect(new URL(`/outbox?${key}=${encodeURIComponent(msg.slice(0, 700))}`, url.origin), { status: 303, headers: { "Cache-Control": "no-store" } });

  const admin = await adminEmail();
  if (!admin) return back("error", "Admin session expired. Sign in again.");
  const form = new URLSearchParams(await req.text());
  const csrfError = checkCsrf({
    origin: req.headers.get("origin"),
    secFetchSite: req.headers.get("sec-fetch-site"),
    allowedOrigins: [baseUrl(), url.origin],
    sessionToken: cookieValue(req.headers.get("cookie"), ADMIN_COOKIE),
    formToken: form.get("csrf"),
    secret: env("JWT_SECRET") ?? "",
  });
  if (csrfError) return back("error", csrfError);

  const label = form.get("label") ?? "";
  const id = form.get("id") ?? "";
  try {
    switch (form.get("action")) {
      case "approve": {
        // "Send again anyway" on an item whose last try may have been sent: an explicit second confirmation.
        const r = await approveItem(label, id, admin, { confirmUnknown: form.get("confirm") === "unknown" });
        if (r.scheduledFor) return back("notice", `Approved for ${r.scheduledFor.slice(0, 16).replace("T", " ")} UTC; nothing was sent yet from ${label}. It goes out at that time; you can still cancel it here.`);
        return back("notice", `Sent from ${label}: ${r.summary} (audit ${r.auditId}).`);
      }
      case "send-now": {
        // A missed item (its time passed without a send): the owner sends it now.
        const r = await approveItem(label, id, admin, { sendNow: true });
        return back("notice", `Sent now from ${label}: ${r.summary} (audit ${r.auditId}).`);
      }
      case "reject": {
        const r = await rejectItem(label, id, admin);
        return back("notice", r.cancelled ? `Cancelled; nothing was sent from ${label}.` : `Rejected; nothing was sent from ${label}.`);
      }
      case "reject-all": {
        const n = await rejectAll(label, admin);
        return back("notice", `Rejected ${n} item${n === 1 ? "" : "s"} for ${label}; nothing was sent.`);
      }
      case "mail-cancel": {
        // A scheduled mail (mail-schedule.ts): the schedule goes, the draft stays in the mailbox.
        const r = await cancelMailSchedule(label, id, admin);
        return back("notice", `Schedule removed; nothing was sent from ${label}. The draft ${r.draftId} is still in Drafts.`);
      }
      default:
        return back("error", "Unknown action.");
    }
  } catch (e) {
    return back("error", e instanceof Error ? e.message : String(e));
  }
}
