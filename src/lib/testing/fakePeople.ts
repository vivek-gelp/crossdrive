/**
 * Fake of the Google People API search surface used by contacts.ts: people:searchContacts (saved contacts) and
 * otherContacts:search ("Other contacts"). Bearer `tok-<label>` selects the account. Like the real API, a search only
 * sees contacts after a warm-up request with an empty query for that source; before it, results are empty. Every
 * query word must be the start of a word of a name, e-mail or organisation. A label in `disabled` answers with
 * Google's SERVICE_DISABLED 403. otherContacts:search refuses a readMask with fields it does not support.
 */

export interface FakePerson {
  name?: string;
  emails?: { value: string; type?: string; primary?: boolean }[];
  phones?: { value: string; type?: string }[];
  organization?: { name?: string; title?: string };
  updateTime?: string;
}

export interface FakePeople {
  fetchImpl: typeof fetch;
  disabled: Set<string>;
  /** Requests by label, source and query ("" is a warm-up). */
  log: { label: string; source: "contacts" | "other"; query: string; readMask: string }[];
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const OTHER_FIELDS = new Set(["emailAddresses", "metadata", "names", "phoneNumbers", "photos"]);

function words(p: FakePerson): string[] {
  return [p.name ?? "", ...(p.emails ?? []).map((e) => e.value), p.organization?.name ?? ""].join(" ").toLowerCase().split(/[\s@.]+/).filter(Boolean);
}

function person(p: FakePerson, withOrg: boolean) {
  return {
    resourceName: "people/x",
    ...(p.name ? { names: [{ displayName: p.name, metadata: { primary: true } }] } : {}),
    ...(p.emails ? { emailAddresses: p.emails.map((e) => ({ value: e.value, ...(e.type ? { type: e.type, formattedType: e.type[0]!.toUpperCase() + e.type.slice(1) } : {}), metadata: { primary: e.primary === true } })) } : {}),
    ...(p.phones ? { phoneNumbers: p.phones.map((x) => ({ value: x.value, ...(x.type ? { type: x.type } : {}) })) } : {}),
    ...(withOrg && p.organization ? { organizations: [p.organization] } : {}),
    ...(p.updateTime ? { metadata: { sources: [{ type: "CONTACT", updateTime: p.updateTime }] } } : {}),
  };
}

export function fakePeople(accounts: Record<string, { contacts?: FakePerson[]; other?: FakePerson[] }>): FakePeople {
  const state: FakePeople = { fetchImpl: undefined as unknown as typeof fetch, disabled: new Set(), log: [] };
  const warm = new Set<string>();
  state.fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    if ((init?.method ?? "GET").toUpperCase() !== "GET") return json({ error: { code: 405, message: "read only" } }, 405);
    const source = url.pathname === "/v1/people:searchContacts" ? "contacts" : url.pathname === "/v1/otherContacts:search" ? "other" : undefined;
    if (url.hostname !== "people.googleapis.com" || !source) return json({ error: { code: 404, message: "not found" } }, 404);
    const label = (new Headers(init?.headers).get("authorization") ?? "").replace(/^Bearer tok-/, "");
    const spec = accounts[label];
    if (!spec) return json({ error: { code: 401, message: "invalid credentials" } }, 401);
    const query = url.searchParams.get("query") ?? "";
    const readMask = url.searchParams.get("readMask") ?? "";
    state.log.push({ label, source, query, readMask });
    if (state.disabled.has(label)) {
      return json(
        {
          error: {
            code: 403,
            message: "People API has not been used in project 123 before or it is disabled.",
            status: "PERMISSION_DENIED",
            details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "SERVICE_DISABLED" }],
          },
        },
        403,
      );
    }
    if (!readMask) return json({ error: { code: 400, message: "readMask is required" } }, 400);
    if (source === "other" && readMask.split(",").some((f) => !OTHER_FIELDS.has(f))) return json({ error: { code: 400, message: "Invalid readMask for other contacts" } }, 400);
    const pageSize = Number(url.searchParams.get("pageSize") ?? "10");
    if (pageSize > 30) return json({ error: { code: 400, message: "pageSize must be at most 30" } }, 400);
    const key = `${label}:${source}`;
    if (query === "") {
      warm.add(key);
      return json({});
    }
    if (!warm.has(key)) return json({});
    const q = query.toLowerCase().split(/\s+/).filter(Boolean);
    const people = (source === "contacts" ? spec.contacts : spec.other) ?? [];
    const hits = people.filter((p) => q.every((t) => words(p).some((w) => w.startsWith(t)))).slice(0, pageSize);
    return json(hits.length ? { results: hits.map((p) => ({ person: person(p, source === "contacts") })) } : {});
  }) as typeof fetch;
  return state;
}
