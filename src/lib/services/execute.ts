/**
 * Running one kit write tool for real: plan() with the read-only view, run() with the write client, then the audit
 * entry. Shared by the registrar (a write-level account, called by the AI client) and the outbox (an approve-level
 * item, approved by the owner on /outbox), so both paths apply the same checks and write the same kind of entry.
 */
import { appendAudit } from "../audit";
import type { Account } from "../store";
import { apiForAccount, credsOf } from "./context";
import { redact } from "./http";
import { assertSendAllowed, claimSend } from "./ratelimit";
import { rpcFor } from "./rpc";
import type { AnyToolDef, Plan, ServiceCtx, ServiceDef, WriteToolDef } from "./types";

export type WriteDef = Extract<AnyToolDef, { level: "write" }> | WriteToolDef;

export interface PlanText {
  summary: string;
  details?: Record<string, unknown>;
}

export interface WriteMeta {
  /** Who did it: the MCP actor for a direct call, the admin for an approval. */
  actor: string;
  /** Approvals: who asked for it (the MCP actor at queueing time). */
  requestedBy?: string;
  /** Approvals: the outbox item's id. */
  approvalId?: string;
}

export const SUMMARY_MAX = 300;

export function planText(p: Plan): PlanText {
  return typeof p === "string" ? { summary: p } : p;
}

/** Every credential value of an account, for redaction. */
export function accountSecrets(account: Account): string[] {
  return [...Object.values(account.secrets ?? {}), account.refresh_token].filter(Boolean);
}

/** The write clients of one call; transport services share one connection between plan() and run(). */
function clients(def: ServiceDef, tool: WriteDef, account: Account) {
  const api = apiForAccount(def, account, { readOnly: false, allowDelete: tool.deletes !== undefined });
  const creds = credsOf(account);
  const rpc = rpcFor(def, creds, "write", accountSecrets(account));
  const ctx = (readOnly: boolean): ServiceCtx => ({
    label: account.label,
    config: creds.config,
    identity: account.service?.identity,
    api: readOnly ? api.readOnlyView() : api,
    ...(rpc ? { rpc: readOnly ? rpc.readOnlyView() : rpc } : {}),
  });
  return { ctx, close: async () => rpc?.close() };
}

/** plan() with a client that can only read. Publishing tools of a service with a sendLimit are refused when it is used up. */
export async function planWrite(def: ServiceDef, tool: WriteDef, account: Account, args: Record<string, unknown>): Promise<PlanText> {
  if (tool.publishes) await assertSendAllowed(def, account.label);
  const { ctx, close } = clients(def, tool, account);
  try {
    return planText(await tool.plan(ctx(true), args));
  } finally {
    await close();
  }
}

/** plan(), run(), audit. Errors are thrown with every credential redacted. */
export async function runWrite(def: ServiceDef, tool: WriteDef, account: Account, args: Record<string, unknown>, meta: WriteMeta): Promise<{ plan: PlanText; result: unknown; auditId: string }> {
  const secrets = accountSecrets(account);
  const { ctx, close } = clients(def, tool, account);
  try {
    if (tool.publishes) await assertSendAllowed(def, account.label);
    const plan = planText(await tool.plan(ctx(true), args));
    if (tool.publishes) await claimSend(def, account.label);
    const result = await tool.run(ctx(false), args);
    const fields = tool.audit(args, result);
    const entry = await appendAudit({
      tool: tool.name,
      account: account.label,
      actor: meta.actor,
      service: def.id,
      target: redact(fields.target, secrets).slice(0, SUMMARY_MAX),
      summary: redact(fields.summary ?? plan.summary, secrets).slice(0, SUMMARY_MAX),
      ...(meta.approvalId ? { approvalId: meta.approvalId } : {}),
      ...(meta.requestedBy ? { requestedBy: meta.requestedBy } : {}),
    });
    return { plan, result, auditId: entry.id };
  } catch (e) {
    throw new Error(redact(e instanceof Error ? e.message : String(e), secrets));
  } finally {
    await close();
  }
}
