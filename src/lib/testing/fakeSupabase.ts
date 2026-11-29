/**
 * Fake of the slice of Supabase's PostgREST API that SupabaseStore uses: the `crossdrive_store` table (select, upsert,
 * insert-or-ignore, delete with eq / gt / gte / lt filters, order, limit) and the `crossdrive_list_top` RPC. Rows are
 * kept in a Map; ordering is plain string order, like the table's `collate "C"` for ASCII paths. Responses are capped at
 * `maxRows` (PostgREST's max-rows, 1000 on Supabase). Every request must carry the key as `apikey` and as a bearer.
 */

export interface FakeSupabase {
  fetch: typeof fetch;
  rows: Map<string, { body: string; updated_at: string }>;
  requests: { method: string; url: string; prefer: string | null }[];
  /** Answer the next requests with this status (and a PostgREST-shaped error body) instead of handling them. */
  failNext: (status: number, times?: number) => void;
}

export const FAKE_SUPABASE_URL = "https://abcdefghij.supabase.co";

export function fakeSupabase(opts: { key: string; maxRows?: number }): FakeSupabase {
  const maxRows = opts.maxRows ?? 1000;
  const rows = new Map<string, { body: string; updated_at: string }>();
  const requests: FakeSupabase["requests"] = [];
  let fail: { status: number; times: number } | undefined;

  const json = (status: number, value: unknown) =>
    new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });

  const matches = (path: string, filters: string[]) =>
    filters.every((f) => {
      const dot = f.indexOf(".");
      const op = f.slice(0, dot);
      const v = f.slice(dot + 1);
      if (op === "eq") return path === v;
      if (op === "gt") return path > v;
      if (op === "gte") return path >= v;
      if (op === "lt") return path < v;
      throw new Error(`fake PostgREST: unsupported operator ${op}`);
    });

  const impl = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = (init.method ?? "GET").toUpperCase();
    const headers = new Headers(init.headers);
    requests.push({ method, url: url.href, prefer: headers.get("prefer") });
    if (headers.get("apikey") !== opts.key || headers.get("authorization") !== `Bearer ${opts.key}`) {
      return json(401, { message: "Invalid API key" });
    }
    if (fail && fail.times > 0) {
      fail.times--;
      return json(fail.status, { code: "XX000", message: "injected failure", details: null, hint: null });
    }
    const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;

    if (url.pathname === "/rest/v1/rpc/crossdrive_list_top" && method === "POST") {
      const prefix = String(body?.p_prefix ?? "");
      const folders = new Set<string>();
      const files: string[] = [];
      for (const p of [...rows.keys()].sort()) {
        if (!p.startsWith(prefix)) continue;
        const rest = p.slice(prefix.length);
        const i = rest.indexOf("/");
        if (i >= 0) folders.add(prefix + rest.slice(0, i + 1));
        else files.push(p);
      }
      return json(200, { folders: [...folders].sort(), files });
    }
    if (url.pathname !== "/rest/v1/crossdrive_store") return json(404, { message: "not found" });

    const filters = url.searchParams.getAll("path");
    if (method === "GET") {
      const select = (url.searchParams.get("select") ?? "*").split(",");
      const limit = Math.min(Number(url.searchParams.get("limit") ?? maxRows), maxRows);
      const out = [...rows.entries()]
        .filter(([p]) => matches(p, filters))
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .slice(0, limit)
        .map(([path, r]) => {
          const full: Record<string, string> = { path, body: r.body, updated_at: r.updated_at };
          return Object.fromEntries(select.map((c) => [c, full[c]]));
        });
      return json(200, out);
    }
    if (method === "POST") {
      const prefer = headers.get("prefer") ?? "";
      const list = (Array.isArray(body) ? body : [body]) as { path: string; body: string; updated_at?: string }[];
      const created: { path: string }[] = [];
      for (const r of list) {
        const exists = rows.has(r.path);
        if (exists && prefer.includes("resolution=ignore-duplicates")) continue;
        if (exists && !prefer.includes("resolution=merge-duplicates")) return json(409, { code: "23505", message: "duplicate key value violates unique constraint" });
        rows.set(r.path, { body: r.body, updated_at: r.updated_at ?? new Date().toISOString() });
        created.push({ path: r.path });
      }
      return prefer.includes("return=representation") ? json(201, created) : new Response(null, { status: 201 });
    }
    if (method === "DELETE") {
      if (filters.length === 0) return json(400, { message: "DELETE requires a filter" });
      for (const p of [...rows.keys()]) if (matches(p, filters)) rows.delete(p);
      return new Response(null, { status: 204 });
    }
    return json(405, { message: "method not allowed" });
  };

  return {
    fetch: impl as typeof fetch,
    rows,
    requests,
    failNext: (status, times = 1) => {
      fail = { status, times };
    },
  };
}
