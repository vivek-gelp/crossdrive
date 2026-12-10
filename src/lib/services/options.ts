/**
 * Per-account options of kit services (ServiceDef.options): extra capabilities, such as merging GitHub pull requests,
 * that the owner turns on for one label on /connect. Off by default. Enforced here, in code, before any request: a
 * write tool that declares `option` is refused while the option is off, on every path (direct, dry run, queueing,
 * approval, scheduled dispatch). No MCP tool can change an account's options.
 */
import type { Account } from "../store";
import type { AnyToolDef, ServiceDef, ServiceOption } from "./types";

export const OPTION_ID_RE = /^[a-z][a-z0-9-]{1,31}$/;

/** The options turned on for an account, limited to those its service declares (anything else is ignored). */
export function accountOptions(def: ServiceDef, account: Pick<Account, "options">): string[] {
  const declared = new Set((def.options ?? []).map((o) => o.id));
  return [...new Set(account.options ?? [])].filter((o) => declared.has(o));
}

export function optionById(def: ServiceDef, id: string): ServiceOption | undefined {
  return def.options?.find((o) => o.id === id);
}

/** Refuse a tool whose option is off for this account. Throws a plain sentence naming what the owner can do. */
export function assertToolOption(def: ServiceDef, tool: AnyToolDef, account: Pick<Account, "label" | "options">): void {
  if (tool.level !== "write" || !tool.option) return;
  if (accountOptions(def, account).includes(tool.option)) return;
  const title = optionById(def, tool.option)?.title ?? tool.option;
  throw new Error(`${tool.name} needs the "${title}" option, which is off for ${account.label}; nothing was done. The owner can turn it on for ${account.label} on /connect.`);
}

/** Refuse one use of a tool that the option `id` (named `title`) gates, from ServiceCtx.options; call it in plan(). */
export function requireOption(ctx: { label: string; options?: readonly string[] }, id: string, title: string, what: string): void {
  if (ctx.options?.includes(id)) return;
  throw new Error(`${what} needs the "${title}" option, which is off for ${ctx.label}; nothing was done. The owner can turn it on for ${ctx.label} on /connect.`);
}

/** Validate an owner's choice from /connect: known ids only, de-duplicated, in the service's order. */
export function normaliseOptions(def: ServiceDef, values: readonly string[]): string[] {
  const declared = (def.options ?? []).map((o) => o.id);
  for (const v of values) if (!declared.includes(v)) throw new Error(`${def.name} has no option "${v}".`);
  return declared.filter((d) => values.includes(d));
}

/** Plain words for the MCP instructions and status: "options: Merge pull requests, Run Actions workflows". */
export function optionWords(def: ServiceDef, account: Pick<Account, "options">): string {
  const on = accountOptions(def, account).map((id) => optionById(def, id)?.title ?? id);
  return on.length ? `options: ${on.join(", ")}` : "";
}
