import { handleDelivery, handleVerify } from "@/lib/services/whatsapp/webhook";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

/** WhatsApp Cloud API webhook for one label (docs/services/whatsapp.md). Signature and number checks: webhook.ts. */
export async function GET(req: Request, ctx: { params: Promise<{ label: string }> }) {
  return handleVerify(req, (await ctx.params).label);
}

export async function POST(req: Request, ctx: { params: Promise<{ label: string }> }) {
  return handleDelivery(req, (await ctx.params).label);
}
