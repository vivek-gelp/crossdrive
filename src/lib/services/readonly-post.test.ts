import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setProviderFetch } from "../providers/env";
import { apiFor } from "./context";
import { assertServiceShape, isDeclaredReadOnlyPost } from "./index";
import { assertGraphqlReadBody, assertQueryOnly, graphqlTokens, matchReadOnlyPost } from "./readonly-post";
import { defineService, type ReadOnlyPost, type ServiceDef } from "./types";

const ok = (q: string) => expect(() => assertQueryOnly(q), q).not.toThrow();
const bad = (q: string) => expect(() => assertQueryOnly(q), q).toThrow();

describe("GraphQL query-only check", () => {
  it("accepts queries: shorthand, named, variables, aliases, fragments, directives, several queries", () => {
    ok("{ viewer { id name } }");
    ok("query { issues(first: 10) { nodes { id title } } }");
    ok("query Issues($first: Int = 10, $filter: IssueFilter = { title: { contains: \"x\" } }) { issues(first: $first, filter: $filter) { nodes { id } } }");
    ok("query { mutationCount: issues { nodes { mutation: id subscription: title } } }");
    ok("query A { ...F } fragment F on Query { viewer { id } }");
    ok("fragment F on Query { viewer { id } } query A { ...F }");
    ok("query A { a } query B { b }");
    ok("query Q @cached(ttl: 60) { a }");
    ok("{ a(where: [{ b: 1 }, { c: [1, 2] }]) }");
    ok("query { a(s: \"mutation { x }\") }");
    ok('query { a(s: """\nmutation { evil }\n\\""" still in string\n""") }');
    ok("# mutation { x }\nquery { a }");
    ok("﻿{ a }");
    ok("query{a},,,");
  });

  it("refuses mutations and subscriptions however they are dressed", () => {
    bad("mutation { issueDelete(id: \"1\") { success } }");
    bad("mutation Del { issueDelete(id: \"1\") { success } }");
    bad("subscription { issueUpdated { id } }");
    bad("query A { a } mutation B { b }");
    bad("{ a } mutation { b }");
    bad("fragment F on Query { a } mutation { b }");
    bad("# leading comment\nmutation { b }");
    bad('"described" mutation { b }');
    bad("﻿mutation { b }");
    bad("Mutation { b }");
    bad("MUTATION { b }");
    bad("Query { a }");
    bad("QUERY { a }");
    bad("type Query { a: Int }");
    bad("schema { query: Q mutation: M }");
    bad("extend type Query { b: Int }");
    bad(" mutation { b }");
  });

  it("refuses smuggling through malformed documents", () => {
    bad("");
    bad("   # only a comment");
    bad('query { a(s: "unterminated) } mutation { b }');
    bad('query { a(s: """never closed) } mutation { b }');
    bad("query { a } } mutation { b }");
    bad("query { a(x: 1 }");
    bad("query A");
    bad("query { a ");
    bad("query { a ] }");
  });

  it("tokenizer skips strings, block strings and comments", () => {
    expect(graphqlTokens('# c\n"s" """b""" query')).toEqual([{ kind: "name", value: "query" }]);
  });

  it("checks the JSON body: one object with query text, operationName allowed", () => {
    expect(() => assertGraphqlReadBody(JSON.stringify({ query: "query A { a } query B { b }", operationName: "B", variables: {} }))).not.toThrow();
    expect(() => assertGraphqlReadBody(JSON.stringify({ query: "query A { a } mutation B { b }", operationName: "A" }))).toThrow();
    expect(() => assertGraphqlReadBody(JSON.stringify([{ query: "{ a }" }]))).toThrow(/no batches/);
    expect(() => assertGraphqlReadBody(JSON.stringify({ extensions: { persistedQuery: { sha256Hash: "x" } } }))).toThrow(/persisted/);
    expect(() => assertGraphqlReadBody("query { a }")).toThrow(/JSON object/);
    expect(() => assertGraphqlReadBody(undefined)).toThrow();
  });
});

const entries: ReadOnlyPost[] = [{ path: "/v1/search" }, { path: /^\/v1\/databases\/[0-9a-f-]{32,36}\/query$/ }, { path: "/graphql", graphql: true }];

function svc(readOnlyPosts: ReadOnlyPost[], host = "api.example.com"): ServiceDef {
  return defineService({
    id: "demo",
    name: "Demo",
    category: "Work tools",
    blurb: "",
    beta: true,
    auth: { kind: "token", fields: [{ name: "token", label: "Token", secret: true }], createUrl: "", steps: [], readPermissions: [], writePermissions: [], headers: (c) => ({ Authorization: `Bearer ${c.secrets.token}` }) },
    apiBase: `https://${host}/v1`,
    apiHosts: [host],
    readOnlyPosts,
    verify: async () => ({ identity: "x" }),
    levels: { read: "", write: "" },
    instructions: "",
    docs: "services/README.md",
    tools: [],
  });
}

describe("read-only POSTs in the guarded client", () => {
  let sent: { method: string; url: string }[];
  beforeEach(() => {
    sent = [];
    setProviderFetch((async (u: string, init?: RequestInit) => {
      sent.push({ method: init?.method ?? "GET", url: u });
      return Response.json({ ok: true });
    }) as typeof fetch);
  });
  afterEach(() => setProviderFetch(undefined));

  const ro = (def = svc(entries)) => apiFor(def, { secrets: { token: "secret-token-value" }, config: {} }, { readOnly: true });

  it("matches strings exactly and RegExps as given", () => {
    expect(matchReadOnlyPost(entries, "/v1/search")).toBeDefined();
    expect(matchReadOnlyPost(entries, "/v1/search/")).toBeUndefined();
    expect(matchReadOnlyPost(entries, "/v1/search/more")).toBeUndefined();
    expect(matchReadOnlyPost(entries, "/v1/databases/0123456789abcdef0123456789abcdef/query")).toBeDefined();
    expect(matchReadOnlyPost(entries, "/v1/databases/x/query")).toBeUndefined();
    expect(isDeclaredReadOnlyPost(svc(entries), "POST", "https://api.example.com/v1/search")).toBe(true);
    expect(isDeclaredReadOnlyPost(svc(entries), "PATCH", "https://api.example.com/v1/search")).toBe(false);
  });

  it("permits declared POSTs (relative to apiBase) and nothing else", async () => {
    await ro().post("/search", { query: "x" });
    await ro().post("/databases/0123456789abcdef0123456789abcdef/query", {});
    await ro().post("https://api.example.com/graphql", { query: "{ viewer { id } }" });
    expect(sent.map((r) => r.url)).toEqual([
      "https://api.example.com/v1/search",
      "https://api.example.com/v1/databases/0123456789abcdef0123456789abcdef/query",
      "https://api.example.com/graphql",
    ]);
    await expect(ro().post("/pages", {})).rejects.toThrow(/may only read/);
    await expect(ro().patch("/search", {})).rejects.toThrow(/may only read/);
    await expect(ro().put("/search", {})).rejects.toThrow(/may only read/);
    await expect(ro().request("DELETE", "/search")).rejects.toThrow(/DELETE is not allowed/);
    await expect(ro().post("https://evil.example.com/v1/search", {})).rejects.toThrow(/refusing a request/);
    await expect(ro().post("https://api.example.com/graphql", { query: "mutation { issueDelete(id: 1) { success } }" })).rejects.toThrow(/GraphQL request was refused/);
    await expect(ro().request("POST", "https://api.example.com/graphql", { body: "mutation { x }", contentType: "application/graphql" })).rejects.toThrow(/JSON object/);
    expect(sent).toHaveLength(3);
  });

  it("a service without readOnlyPosts keeps refusing every POST; the write client is unaffected", async () => {
    await expect(ro(svc([])).post("/search", {})).rejects.toThrow(/may only read/);
    await apiFor(svc(entries), { secrets: { token: "t0ken" }, config: {} }, { readOnly: false }).post("https://api.example.com/graphql", { query: "mutation { x }" });
    expect(sent).toHaveLength(1);
  });

  it("assertServiceShape validates entries", () => {
    expect(() => assertServiceShape(svc(entries))).not.toThrow();
    expect(() => assertServiceShape(svc([{ path: "v1/search" }]))).toThrow(/pathname/);
    expect(() => assertServiceShape(svc([{ path: "/v1/search?x=1" }]))).toThrow(/pathname/);
    expect(() => assertServiceShape(svc([{ path: /\/query$/ }]))).toThrow(/anchored/);
    expect(() => assertServiceShape(svc([{ path: /^\/q$/g }]))).toThrow(/g or y/);
    expect(() => assertServiceShape(svc([{ path: /^\/graphql$/, graphql: true }]))).toThrow(/exact string path/);
  });
});
