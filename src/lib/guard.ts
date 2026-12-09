/**
 * Global response-size guard: every tool result whose text exceeds
 * MAX_RESULT_CHARS is replaced by a JSON object with `truncated: true`, the
 * first part of the original text and tool-specific advice on how to page.
 * Applied by wrapping `registerTool` (see withResultGuard), so it covers every
 * tool in tools.ts and tools-mail.ts without touching their handlers.
 */
import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import type { z } from "zod";
import { logFailedCall } from "./failure-log";
import { strictDeep } from "./strict";
import { isValidationResult } from "./toolkit";

export const MAX_RESULT_CHARS = 60_000;
/** Room left for the wrapper fields around the kept text. */
const WRAPPER_RESERVE = 1_500;

const PAGING_HINTS: Record<string, string> = {
  read: "Call read again with a smaller maxChars and page with offset (nextOffset).",
  mail_attachment: "Call again with a smaller maxChars and page with offset (nextOffset).",
  mail_read: "Use a smaller maxChars, or read single messages by messageId instead of the whole thread.",
  find: "Use a smaller limit and follow nextPageToken, or scope with account, path or folderId.",
  list: "Follow nextPageToken page by page.",
  shared: "Narrow with query or foldersOnly and follow nextPageToken.",
  mail_search: "Use a smaller limit and follow nextPageToken.",
  changes: "Use a smaller limit or a later since, or fewer accounts.",
  audit: "Use a smaller limit or a date.",
  duplicates: "Narrow with path or folderId (acrossAccounts: path/paths as label:/folder, or account+folderId), raise minSize, or with acrossAccounts use a smaller limit and follow page.cursor.",
  tree: "Use a smaller depth or a deeper starting path.",
  inbox: "Ask for one account at a time.",
  batch: "Send fewer operations per call.",
  supabase_query: "Add or lower a LIMIT, select fewer columns, or page with WHERE id > last_id.",
  supabase_execute_sql: "Return fewer rows (LIMIT, fewer columns).",
  supabase_logs: "Use a smaller limit or fewer minutes.",
  supabase_tables: "Ask for fewer schemas at a time.",
  supabase_types: "Ask for fewer schemas at a time.",
};

/** Paging advice for tools registered outside this file (the service kit passes each ToolDef's pagingHint). */
export function registerPagingHint(tool: string, hint: string): void {
  PAGING_HINTS[tool] = hint;
}

export function pagingHint(tool: string): string {
  return PAGING_HINTS[tool] ?? "Narrow the request (fewer items, a smaller range) and call again.";
}

type TextResult = { content: { type: string; text?: string }[]; isError?: boolean; [k: string]: unknown };

/** Pure: cap one tool result. Results within the limit are returned unchanged. */
export function guardResult<R extends TextResult>(tool: string, r: R, max = MAX_RESULT_CHARS): R {
  const first = r.content?.[0];
  const text = first?.text;
  if (typeof text !== "string" || text.length <= max) return r;
  const render = (keep: number) =>
    JSON.stringify(
      {
        truncated: true,
        tool,
        originalChars: text.length,
        returnedChars: keep,
        howToPage: pagingHint(tool),
        note: `The result exceeded ${max} characters and was cut; partial holds the first ${keep} characters of the original text (not parseable on its own).`,
        partial: text.slice(0, keep),
      },
      null,
      1,
    );
  let keep = Math.max(0, max - WRAPPER_RESERVE);
  let out = render(keep);
  // JSON escaping can grow the kept text; shrink until the wrapper fits.
  while (out.length > max && keep > 0) {
    keep = Math.max(0, Math.floor((keep * max) / out.length) - 100);
    out = render(keep);
  }
  return { ...r, content: [{ ...first, type: "text", text: out }, ...r.content.slice(1)] };
}

/** Marks arguments the input schema rejected (see recordingSchema). */
const INVALID = Symbol("invalid-input");
type InvalidInput = { [INVALID]: { message: string; raw: unknown } };
type StandardProps = { validate: (data: unknown) => StandardResult | Promise<StandardResult> } & Record<string, unknown>;
type StandardResult = { value?: unknown; issues?: readonly { message: string; path?: readonly (PropertyKey | { key: PropertyKey })[] }[] };

/** The SDK's own wording for a rejected argument (formatIssue in @modelcontextprotocol/server). */
function formatIssues(issues: NonNullable<StandardResult["issues"]>): string {
  return issues.map((i) => (i.path?.length ? `${i.path.map((p) => String(typeof p === "object" ? p.key : p)).join(".")}: ${i.message}` : i.message)).join(", ");
}

/**
 * The SDK validates arguments before the handler runs and has no hook for the failure, and the handler is where the
 * caller (actor) is known. So the schema the SDK sees reports a rejection as a value carrying INVALID; the wrapped
 * handler turns that into the SDK's usual error result and logs it. The handler itself never runs for it.
 */
function recordingSchema(schema: object): object {
  const std = (schema as { "~standard"?: StandardProps })["~standard"];
  if (!std || typeof std.validate !== "function") return schema;
  const mark = (data: unknown) => (r: StandardResult): StandardResult =>
    r.issues && r.issues.length > 0 ? { value: { [INVALID]: { message: formatIssues(r.issues), raw: data } } satisfies InvalidInput } : r;
  const out = Object.create(schema) as object;
  Object.defineProperty(out, "~standard", {
    value: {
      ...std,
      validate: (data: unknown) => {
        const r = std.validate(data);
        return r instanceof Promise ? r.then(mark(data)) : mark(data)(r);
      },
    },
    enumerable: false,
  });
  return out;
}

function invalidOf(args: unknown): InvalidInput[typeof INVALID] | undefined {
  return args && typeof args === "object" && INVALID in args ? (args as InvalidInput)[INVALID] : undefined;
}

/**
 * A view of `server` whose registerTool applies guardResult to every handler's result and makes every input schema
 * strict (strict.ts): unknown arguments are rejected by the SDK's own validation, before any handler runs.
 */
function strictInputs(def: unknown): unknown {
  const d = def as { inputSchema?: z.ZodType } | undefined;
  if (!d?.inputSchema) return def;
  return { ...d, inputSchema: recordingSchema(strictDeep(d.inputSchema)) };
}

export type ToolHints = { readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean; openWorldHint: boolean };

/**
 * Every tool states all four MCP annotation hints explicitly (directories such as OpenAI's require them). Unset hints
 * get the honest default: reads are idempotent and never destructive; tools talk to provider APIs, so open-world.
 * Advisory only: safety is enforced in code, never by these hints.
 */
export function completeHints(given: Partial<ToolHints> = {}): ToolHints {
  const readOnlyHint = given.readOnlyHint ?? false;
  return {
    readOnlyHint,
    destructiveHint: readOnlyHint ? false : (given.destructiveHint ?? true),
    idempotentHint: given.idempotentHint ?? readOnlyHint,
    openWorldHint: given.openWorldHint ?? true,
  };
}

function withHints(def: unknown): unknown {
  const d = def as { annotations?: Partial<ToolHints> } | undefined;
  if (!d) return def;
  return { ...d, annotations: { ...d.annotations, ...completeHints(d.annotations) } };
}

/**
 * Also the failure log (failure-log.ts): every call that ends in an error result, or whose arguments were rejected,
 * appends a failed audit entry. The original result is returned unchanged.
 */
export function withResultGuard(server: McpServer): McpServer {
  return new Proxy(server, {
    get(target, prop) {
      if (prop === "registerTool") {
        return (name: string, def: unknown, handler: (...args: unknown[]) => Promise<TextResult>) => {
          const full = withHints(strictInputs(def)) as { annotations: ToolHints };
          const readOnly = full.annotations.readOnlyHint;
          return (target.registerTool as unknown as (n: string, d: unknown, h: (...args: unknown[]) => Promise<TextResult>) => unknown)(name, full, async (...args: unknown[]) => {
            const ctx = args[1] as ServerContext | undefined;
            const invalid = invalidOf(args[0]);
            if (invalid) {
              const error = `Input validation error: Invalid arguments for tool ${name}: ${invalid.message}`;
              await logFailedCall({ tool: name, kind: "validation", error, args: invalid.raw, readOnly, ctx });
              return { content: [{ type: "text", text: error }], isError: true };
            }
            let r: TextResult;
            try {
              r = await handler(...args);
            } catch (e) {
              await logFailedCall({ tool: name, kind: "error", error: e instanceof Error ? e.message : String(e), args: args[0], readOnly, ctx });
              throw e;
            }
            if (r?.isError) {
              const error = r.content?.map((c) => c.text ?? "").join(" ") ?? "";
              await logFailedCall({ tool: name, kind: isValidationResult(r) ? "validation" : "error", error, args: args[0], readOnly, ctx });
            }
            return guardResult(name, r);
          });
        };
      }
      const v = Reflect.get(target, prop, target) as unknown;
      return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  });
}
