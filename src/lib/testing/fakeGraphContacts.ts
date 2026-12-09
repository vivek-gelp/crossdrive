/**
 * Fake of Microsoft Graph /me/contacts as outlook-contacts.ts uses it: $search="words" (every word the start of a word
 * of the name, company or an address) and, when `noSearch` is set for a mailbox, a 400 for $search so the client falls
 * back to $filter (startswith on the whole value). Bearer `ms-tok-<label>` selects the mailbox. Read only.
 */

export interface FakeGraphContact {
  displayName: string;
  emailAddresses?: { address: string; name?: string }[];
  mobilePhone?: string;
  businessPhones?: string[];
  companyName?: string;
  jobTitle?: string;
  lastModifiedDateTime?: string;
}

export interface FakeGraphContacts {
  fetchImpl: typeof fetch;
  noSearch: Set<string>;
  log: { label: string; url: string }[];
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

export function fakeGraphContacts(accounts: Record<string, FakeGraphContact[]>): FakeGraphContacts {
  const state: FakeGraphContacts = { fetchImpl: undefined as unknown as typeof fetch, noSearch: new Set(), log: [] };
  state.fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.hostname !== "graph.microsoft.com" || url.pathname !== "/v1.0/me/contacts" || (init?.method ?? "GET") !== "GET") return json({ error: { code: "NotFound" } }, 404);
    const label = (new Headers(init?.headers).get("authorization") ?? "").replace(/^Bearer ms-tok-/, "");
    const list = accounts[label];
    if (!list) return json({ error: { code: "InvalidAuthenticationToken" } }, 401);
    state.log.push({ label, url: url.toString() });
    const top = Number(url.searchParams.get("$top") ?? "10");
    const search = url.searchParams.get("$search");
    const filter = url.searchParams.get("$filter");
    const fields = (c: FakeGraphContact) => [c.displayName, c.companyName ?? "", ...(c.emailAddresses ?? []).map((e) => e.address)].join(" ").toLowerCase();
    let hits: FakeGraphContact[] = [];
    if (search !== null) {
      if (state.noSearch.has(label)) return json({ error: { code: "ErrorInvalidUrlQuery", message: "$search not supported" } }, 400);
      const q = search.replace(/^"|"$/g, "").toLowerCase().split(/\s+/).filter(Boolean);
      hits = list.filter((c) => q.every((t) => fields(c).split(/[\s@.]+/).some((w) => w.startsWith(t))));
    } else if (filter !== null) {
      const v = (/startswith\(displayName,'((?:[^']|'')*)'\)/.exec(filter)?.[1] ?? "").replace(/''/g, "'").toLowerCase();
      hits = list.filter((c) => c.displayName.toLowerCase().startsWith(v) || (c.companyName ?? "").toLowerCase().startsWith(v) || (c.emailAddresses ?? []).some((e) => e.address.toLowerCase().startsWith(v)));
    }
    return json({
      value: hits.slice(0, top).map((c) => ({ id: c.displayName, givenName: null, surname: null, homePhones: [], businessPhones: c.businessPhones ?? [], ...c })),
    });
  }) as typeof fetch;
  return state;
}
