/**
 * Read-only POSTs: some APIs read over POST (Notion search and database query, HubSpot CRM search, every GraphQL
 * query). A ServiceDef lists those endpoints in `readOnlyPosts`; the read-only client (read tools, plan(), verify)
 * then permits a POST only to an allowed host AND a listed path, and for a GraphQL entry only when the document
 * contains nothing but query operations (and fragments). Everything else stays refused.
 *
 * The GraphQL check is a small tokenizer, not a regex: comments, string literals and block strings are skipped, so a
 * word inside them never counts, and every top-level definition must start with `{`, `query` or `fragment` (exact,
 * case-sensitive, as GraphQL is). Anything else, including `mutation`, `subscription`, type-system definitions,
 * unbalanced brackets or unterminated strings, is refused: the check fails closed.
 */
import type { ReadOnlyPost } from "./types";

/** Whether `pathname` matches an entry. A string entry matches the exact URL pathname; a RegExp is tested against it. */
export function matchReadOnlyPost(entries: readonly ReadOnlyPost[] | undefined, pathname: string): ReadOnlyPost | undefined {
  return entries?.find((e) => (typeof e.path === "string" ? e.path === pathname : e.path.test(pathname)));
}

type Tok = { kind: "name"; value: string } | { kind: "punct"; value: string };

/** Tokens of a GraphQL document without ignored tokens, comments and string values. Throws on malformed input. */
export function graphqlTokens(doc: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  const n = doc.length;
  while (i < n) {
    const c = doc[i]!;
    if (c === "﻿" || c === " " || c === "\t" || c === "\n" || c === "\r" || c === ",") {
      i++;
    } else if (c === "#") {
      while (i < n && doc[i] !== "\n" && doc[i] !== "\r") i++;
    } else if (doc.startsWith('"""', i)) {
      i += 3;
      for (;;) {
        if (i >= n) throw new Error("unterminated block string");
        if (doc.startsWith('\\"""', i)) i += 4;
        else if (doc.startsWith('"""', i)) {
          i += 3;
          break;
        } else i++;
      }
    } else if (c === '"') {
      i++;
      for (;;) {
        if (i >= n || doc[i] === "\n" || doc[i] === "\r") throw new Error("unterminated string");
        if (doc[i] === "\\") i += 2;
        else if (doc[i] === '"') {
          i++;
          break;
        } else i++;
      }
    } else if (/[_A-Za-z]/.test(c)) {
      const m = /^[_0-9A-Za-z]+/.exec(doc.slice(i, i + 256));
      out.push({ kind: "name", value: m![0] });
      i += m![0].length;
    } else if ("{}()[]".includes(c)) {
      out.push({ kind: "punct", value: c });
      i++;
    } else {
      // Numbers, $, !, =, :, @, |, &, ... carry no operation keyword.
      i++;
    }
  }
  return out;
}

const CLOSE: Record<string, string> = { "}": "{", ")": "(", "]": "[" };

/** Throws unless `doc` holds only query operations (named or `{ ... }` shorthand) and fragments. */
export function assertQueryOnly(doc: string): void {
  const toks = graphqlTokens(doc);
  if (!toks.length) throw new Error("empty GraphQL document");
  const stack: string[] = [];
  let expectDef = true;
  for (const t of toks) {
    if (stack.length === 0 && expectDef) {
      const ok = (t.kind === "punct" && t.value === "{") || (t.kind === "name" && (t.value === "query" || t.value === "fragment"));
      if (!ok) throw new Error(`only query operations may be sent here; found "${t.value}" at the start of a definition`);
      expectDef = false;
    }
    if (t.kind !== "punct") continue;
    if ("{([".includes(t.value)) stack.push(t.value);
    else {
      if (stack.pop() !== CLOSE[t.value]) throw new Error("unbalanced brackets in GraphQL document");
      if (stack.length === 0 && t.value === "}") expectDef = true;
    }
  }
  if (stack.length) throw new Error("unbalanced brackets in GraphQL document");
  if (!expectDef) throw new Error("incomplete GraphQL definition");
}

/** Throws unless `body` is a JSON object whose `query` is a query-only GraphQL document. */
export function assertGraphqlReadBody(body: string | undefined): void {
  let j: unknown;
  try {
    j = JSON.parse(body ?? "");
  } catch {
    throw new Error("a GraphQL read must send a JSON object body");
  }
  if (!j || typeof j !== "object" || Array.isArray(j)) throw new Error("a GraphQL read must send one JSON object (no batches)");
  const q = (j as { query?: unknown }).query;
  if (typeof q !== "string" || !q.trim()) throw new Error("a GraphQL read must carry its query text (persisted queries are refused)");
  assertQueryOnly(q);
}
