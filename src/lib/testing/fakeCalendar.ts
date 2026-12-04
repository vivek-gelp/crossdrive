/**
 * Fake of the Google Calendar v3 REST surface used by calendar.ts: calendarList, events list/get/insert/patch
 * (sendUpdates and conferenceDataVersion recorded), freeBusy. Bearer `tok-<label>` selects the account; events live
 * under the calendar id as the client sends it ("primary" or another id). A label in `disabled` answers every call
 * with Google's SERVICE_DISABLED 403. There is no delete route: the client never deletes.
 */

export interface FakeGEvent {
  id: string;
  summary?: string;
  description?: string;
  location?: string;
  start: { dateTime?: string; date?: string; timeZone?: string };
  end: { dateTime?: string; date?: string; timeZone?: string };
  attendees?: { email: string; responseStatus?: string; self?: boolean; organizer?: boolean; displayName?: string; optional?: boolean }[];
  organizer?: { email: string; self?: boolean };
  status?: string;
  htmlLink?: string;
  hangoutLink?: string;
  recurrence?: string[];
}

export interface FakeGoogleCalendar {
  fetchImpl: typeof fetch;
  /** label -> calendarId -> eventId -> event */
  events: Map<string, Map<string, Map<string, FakeGEvent>>>;
  /** Busy blocks of other people's calendars, by e-mail (free/busy). */
  external: Record<string, { start: string; end: string }[]>;
  disabled: Set<string>;
  log: { method: string; url: string; body?: string }[];
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
let seq = 0;

function instant(t: { dateTime?: string; date?: string }): number {
  return Date.parse(t.dateTime ?? `${t.date}T00:00:00Z`);
}

export function fakeGoogleCalendar(accounts: Record<string, { email: string; events?: FakeGEvent[]; calendars?: { id: string; summary: string; accessRole?: string }[] }>): FakeGoogleCalendar {
  const events = new Map<string, Map<string, Map<string, FakeGEvent>>>();
  for (const [label, spec] of Object.entries(accounts)) {
    const primary = new Map((spec.events ?? []).map((e) => [e.id, structuredClone(e)]));
    events.set(label, new Map([["primary", primary]]));
    for (const c of spec.calendars ?? []) events.get(label)!.set(c.id, new Map());
  }
  const state: FakeGoogleCalendar = { fetchImpl: undefined as unknown as typeof fetch, events, external: {}, disabled: new Set(), log: [] };

  const view = (label: string, e: FakeGEvent) => {
    const me = accounts[label]!.email;
    return {
      ...e,
      status: e.status ?? "confirmed",
      htmlLink: e.htmlLink ?? `https://calendar.google.com/event?eid=${e.id}`,
      organizer: e.organizer ? { ...e.organizer, ...(e.organizer.email === me ? { self: true } : {}) } : undefined,
      attendees: e.attendees?.map((a) => ({ ...a, ...(a.email === me ? { self: true } : {}) })),
    };
  };

  state.fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = (init?.method ?? "GET").toUpperCase();
    const body = typeof init?.body === "string" ? init.body : undefined;
    state.log.push({ method, url: url.toString(), ...(body ? { body } : {}) });
    if (url.hostname !== "www.googleapis.com" || !url.pathname.startsWith("/calendar/v3/")) return json({ error: { message: "not found" } }, 404);
    const auth = new Headers(init?.headers).get("authorization") ?? "";
    const label = auth.replace(/^Bearer tok-/, "");
    const spec = accounts[label];
    if (!spec) return json({ error: { code: 401, message: "invalid credentials" } }, 401);
    if (state.disabled.has(label)) {
      return json(
        {
          error: {
            code: 403,
            message: "Google Calendar API has not been used in project 123 before or it is disabled.",
            status: "PERMISSION_DENIED",
            errors: [{ reason: "accessNotConfigured" }],
            details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "SERVICE_DISABLED" }],
          },
        },
        403,
      );
    }
    const path = url.pathname.slice("/calendar/v3".length);
    const cals = events.get(label)!;

    if (method === "GET" && path === "/users/me/calendarList") {
      return json({
        items: [
          { id: spec.email, summary: spec.email, primary: true, accessRole: "owner", timeZone: "Europe/Berlin" },
          ...(spec.calendars ?? []).map((c) => ({ id: c.id, summary: c.summary, accessRole: c.accessRole ?? "writer", timeZone: "UTC" })),
        ],
      });
    }
    if (method === "POST" && path === "/freeBusy") {
      const req = JSON.parse(body ?? "{}") as { timeMin: string; timeMax: string; items: { id: string }[] };
      const lo = Date.parse(req.timeMin);
      const hi = Date.parse(req.timeMax);
      const calendars: Record<string, unknown> = {};
      for (const { id } of req.items) {
        if (id === "primary") {
          const busy = [...cals.get("primary")!.values()]
            .filter((e) => e.status !== "cancelled" && instant(e.end) > lo && instant(e.start) < hi)
            .map((e) => ({ start: new Date(instant(e.start)).toISOString(), end: new Date(instant(e.end)).toISOString() }));
          calendars[id] = { busy };
        } else if (state.external[id]) calendars[id] = { busy: state.external[id] };
        else calendars[id] = { errors: [{ domain: "global", reason: "notFound" }], busy: [] };
      }
      return json({ kind: "calendar#freeBusy", timeMin: req.timeMin, timeMax: req.timeMax, calendars });
    }
    const m = /^\/calendars\/([^/]+)\/events(?:\/([^/]+))?$/.exec(path);
    if (!m) return json({ error: { message: "not found" } }, 404);
    const calId = decodeURIComponent(m[1]!);
    const cal = cals.get(calId === spec.email ? "primary" : calId);
    if (!cal) return json({ error: { code: 404, message: "Not Found" } }, 404);
    const eventId = m[2] ? decodeURIComponent(m[2]) : undefined;

    if (!eventId && method === "GET") {
      const lo = Date.parse(url.searchParams.get("timeMin") ?? "1970-01-01T00:00:00Z");
      const hi = Date.parse(url.searchParams.get("timeMax") ?? "2100-01-01T00:00:00Z");
      const q = (url.searchParams.get("q") ?? "").toLowerCase();
      const max = Number(url.searchParams.get("maxResults") ?? 250);
      const offset = Number(url.searchParams.get("pageToken") ?? 0);
      const all = [...cal.values()]
        .filter((e) => instant(e.end) > lo && instant(e.start) < hi)
        .filter((e) => !q || [e.summary, e.description, e.location].some((s) => (s ?? "").toLowerCase().includes(q)))
        .sort((x, y) => instant(x.start) - instant(y.start));
      const page = all.slice(offset, offset + max);
      return json({ items: page.map((e) => view(label, e)), ...(offset + max < all.length ? { nextPageToken: String(offset + max) } : {}) });
    }
    if (!eventId && method === "POST") {
      const b = JSON.parse(body ?? "{}") as FakeGEvent & { conferenceData?: { createRequest?: unknown } };
      const id = `evt${++seq}`;
      const e: FakeGEvent = {
        id,
        summary: b.summary,
        description: b.description,
        location: b.location,
        start: b.start,
        end: b.end,
        attendees: b.attendees?.map((a) => ({ email: a.email, responseStatus: "needsAction" })),
        organizer: { email: spec.email },
        recurrence: b.recurrence,
        ...(b.conferenceData?.createRequest ? { hangoutLink: `https://meet.google.com/fak-${id}` } : {}),
      };
      cal.set(id, e);
      return json(view(label, e));
    }
    const e = eventId ? cal.get(eventId) : undefined;
    if (!e) return json({ error: { code: 404, message: "Not Found" } }, 404);
    if (method === "GET") return json(view(label, e));
    if (method === "PATCH") {
      const b = JSON.parse(body ?? "{}") as Partial<FakeGEvent> & { conferenceData?: { createRequest?: unknown } };
      const { conferenceData, ...rest } = b;
      Object.assign(e, rest);
      if (b.attendees) e.attendees = b.attendees.map((a) => ({ email: a.email, responseStatus: a.responseStatus ?? "needsAction", ...(a.optional ? { optional: true } : {}) }));
      if (conferenceData?.createRequest) e.hangoutLink = `https://meet.google.com/fak-${e.id}`;
      return json(view(label, e));
    }
    return json({ error: { message: "method not allowed" } }, 405);
  }) as typeof fetch;
  return state;
}
