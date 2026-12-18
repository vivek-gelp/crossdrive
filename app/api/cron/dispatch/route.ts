import { timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { pruneUploads } from "@/lib/browser-upload";
import { dispatchDueMail } from "@/lib/mail-schedule";
import { cleanupStagedMedia } from "@/lib/services/media";
import { dispatchDue } from "@/lib/services/outbox";
import { cronSecret, recordTick, schedulingProblem, TICK_BUDGET_MS } from "@/lib/services/schedule";
import { getStore } from "@/lib/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// A tick stops taking new items after 40 s (schedule.ts TICK_BUDGET_MS); the item in flight finishes inside this.
export const maxDuration = 60;

const headers = { "Cache-Control": "no-store" };

function authorised(req: Request, secret: string): boolean {
  const got = Buffer.from(req.headers.get("authorization") ?? "");
  const want = Buffer.from(`Bearer ${secret}`);
  return got.length === want.length && timingSafeEqual(got, want);
}

/**
 * The scheduled-sending dispatcher (docs/scheduling.md). An outside timer (n8n, Supabase pg_cron, crontab, and the
 * daily Vercel cron as a safety net) calls it with `Authorization: Bearer <CRON_SECRET>`. Without CRON_SECRET the
 * route does not exist (404). Each tick sends the scheduled items whose time has come and records a heartbeat for
 * /setup, /health and /outbox. Scheduled mail (mail-schedule.ts) goes out in the same tick, in the time the kit's items
 * left. Returns counts and ids only, never content.
 */
async function tick(req: Request) {
  const secret = cronSecret();
  if (!secret) return NextResponse.json({ error: "not found" }, { status: 404, headers });
  if (!authorised(req, secret)) return NextResponse.json({ error: "unauthorized" }, { status: 401, headers });
  const problem = schedulingProblem(getStore().kind);
  if (problem) return NextResponse.json({ enabled: false, reason: problem }, { status: 503, headers });
  try {
    const now = new Date();
    const started = Date.now();
    const r = await dispatchDue({ now });
    const m = await dispatchDueMail({ now, budgetMs: Math.max(0, TICK_BUDGET_MS - (Date.now() - started)) });
    await recordTick({
      at: now.toISOString(),
      sent: r.sent.length + m.sent.length,
      failed: r.failed.length + m.failed.length + m.unknown.length,
      missed: r.missed.length + m.missed.length,
    });
    // Staged media past its TTL and old browser-upload rows (best effort; a hiccup must not fail the tick).
    const media = await cleanupStagedMedia(now).catch(() => ({ removed: 0, failed: true }));
    const uploads = await pruneUploads(now).catch(() => ({ removed: 0 }));
    return NextResponse.json(
      {
        enabled: true,
        at: now.toISOString(),
        sent: r.sent.map((s) => ({ approvalId: s.id, account: s.label, tool: s.tool, auditId: s.auditId })),
        failed: r.failed.map((f) => ({ approvalId: f.id, account: f.label, tool: f.tool })),
        missed: r.missed.map((m) => ({ approvalId: m.id, account: m.label, tool: m.tool })),
        held: r.held.map((h) => ({ approvalId: h.id, account: h.label, tool: h.tool })),
        skipped: r.skipped,
        remaining: r.remaining,
        mail: {
          sent: m.sent.map((s) => ({ scheduleId: s.scheduleId, account: s.account, auditId: s.auditId })),
          failed: m.failed.map((f) => ({ scheduleId: f.scheduleId, account: f.account })),
          unknown: m.unknown.map((f) => ({ scheduleId: f.scheduleId, account: f.account })),
          gone: m.gone,
          missed: m.missed,
          skipped: m.skipped,
          remaining: m.remaining,
        },
        mediaRemoved: media.removed,
        uploadsRemoved: uploads.removed,
      },
      { headers },
    );
  } catch (e) {
    return NextResponse.json({ error: `Dispatch failed: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300) }, { status: 500, headers });
  }
}

export const POST = tick;
export const GET = tick;
