/**
 * Outlook contacts (Microsoft Graph v1.0, delegated Contacts.Read) behind contacts.ts's ContactsClient. BETA: tested
 * only against a fake of Graph. Searches /me/contacts with $search; when a mailbox refuses $search (400) it falls back
 * to a $filter on the start of the name, company or address. Read only.
 */
import type { ContactsClient, FetchLike, RawContact } from "./contacts";
import { ContactsError } from "./contacts";
import { GRAPH_BASE } from "./outlook";
import { fetchWithRetry } from "./retry";

interface GraphContact {
  displayName?: string | null;
  givenName?: string | null;
  surname?: string | null;
  emailAddresses?: { address?: string | null; name?: string | null }[];
  businessPhones?: string[];
  homePhones?: string[];
  mobilePhone?: string | null;
  companyName?: string | null;
  jobTitle?: string | null;
  lastModifiedDateTime?: string;
}

const SELECT = "displayName,givenName,surname,emailAddresses,businessPhones,homePhones,mobilePhone,companyName,jobTitle,lastModifiedDateTime";
const MAX_TOP = 50;

export class OutlookContactsClient implements ContactsClient {
  readonly provider = "microsoft" as const;

  constructor(
    private readonly accessToken: string,
    private readonly fetchImpl: FetchLike = fetch,
    private readonly base = `${GRAPH_BASE}/me`,
  ) {}

  private async list(params: URLSearchParams): Promise<{ status: number; value: GraphContact[] }> {
    const res = await fetchWithRetry(this.fetchImpl, `${this.base}/contacts?${params}`, { headers: { Authorization: `Bearer ${this.accessToken}` } }, { idempotent: true });
    if (res.status === 400) return { status: 400, value: [] };
    if (!res.ok) {
      let detail = "";
      try {
        const body = (await res.json()) as { error?: { code?: string; message?: string } };
        detail = body.error?.message ?? body.error?.code ?? "";
      } catch {
        /* ignore */
      }
      const hint = res.status === 403 ? ' (is Contacts granted? use "Reconnect (grant Contacts)" on /connect; the Azure app needs the delegated permission Contacts.Read)' : "";
      throw new ContactsError(`Outlook contacts API ${res.status}${detail ? `: ${detail}` : ""}${hint}`, res.status);
    }
    return { status: res.status, value: ((await res.json()) as { value?: GraphContact[] }).value ?? [] };
  }

  async search(query: string, limit: number): Promise<RawContact[]> {
    const top = String(Math.min(limit, MAX_TOP));
    const words = query.replace(/["\\]/g, " ").trim();
    let r = await this.list(new URLSearchParams({ $search: `"${words}"`, $top: top, $select: SELECT }));
    if (r.status === 400) {
      const v = query.trim().replace(/'/g, "''");
      const filter = `startswith(displayName,'${v}') or startswith(givenName,'${v}') or startswith(surname,'${v}') or startswith(companyName,'${v}') or emailAddresses/any(a:startswith(a/address,'${v}'))`;
      r = await this.list(new URLSearchParams({ $filter: filter, $top: top, $select: SELECT }));
      if (r.status === 400) throw new ContactsError("Outlook contacts API 400: this mailbox refused both $search and $filter for that query", 400);
    }
    return r.value.map(fromGraph);
  }
}

function fromGraph(c: GraphContact): RawContact {
  const name = c.displayName || [c.givenName, c.surname].filter(Boolean).join(" ");
  return {
    name: name ?? "",
    emails: (c.emailAddresses ?? []).filter((e) => e.address).map((e) => ({ address: e.address!.trim().toLowerCase() })),
    phones: [
      ...(c.mobilePhone ? [{ number: c.mobilePhone, type: "mobile" }] : []),
      ...(c.businessPhones ?? []).map((n) => ({ number: n, type: "work" })),
      ...(c.homePhones ?? []).map((n) => ({ number: n, type: "home" })),
    ],
    ...(c.companyName ? { organization: c.companyName } : {}),
    ...(c.jobTitle ? { title: c.jobTitle } : {}),
    source: "contacts",
    ...(c.lastModifiedDateTime ? { updated: c.lastModifiedDateTime } : {}),
  };
}
