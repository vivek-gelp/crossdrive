/**
 * Fake of the Microsoft Graph calendar surface used by outlook-calendar.ts: /me/calendars, calendarView (default and
 * named calendars, @odata.nextLink paging), getSchedule, event create/get/PATCH and accept/decline/tentativelyAccept.
 * Bearer `ms-tok-<label>` selects the mailbox. Times are kept in UTC like a `Prefer: outlook.timezone="UTC"` answer.
 * There is no delete route.
 */

export interface FakeGraphEvent {
  id: string;
  calendarId?: string;
  subject: string;
  body?: string;
  start: string;
  end: string;
  isAllDay?: boolean;
  location?: string;
  attendees?: { address: string; response?: string; type?: string }[];
  organizer: string;
  isOnlineMeeting?: boolean;
  /** Your own response when invited. */
  myResponse?: string;
}

export interface FakeGraphCalendar {
  fetchImpl: typeof fetch;
  mailboxes: Map<string, Map<string, FakeGraphEvent>>;
  log: { method: string; url: string; body?: string }[];
}

const GRAPH = "https://graph.microsoft.com/v1.0";
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
let seq = 0;

/** "2026-12-05T09:00:00Z" or a Graph {dateTime,timeZone} in UTC -> epoch ms. */
const ms = (v: string) => Date.parse(/Z$|[+-]\d{2}:\d{2}$/.test(v) ? v : `${v}Z`);
const graphTime = (iso: string) => ({ dateTime: `${new Date(ms(iso)).toISOString().slice(0, 19)}.0000000`, timeZone: "UTC" });

export function fakeGraphCalendar(accounts: Record<string, { email: string; events?: FakeGraphEvent[] }>): FakeGraphCalendar {
  const mailboxes = new Map(Object.entries(accounts).map(([label, s]) => [label, new Map((s.events ?? []).map((e) => [e.id, structuredClone(e)]))]));
  const state: FakeGraphCalendar = { fetchImpl: undefined as unknown as typeof fetch, mailboxes, log: [] };

  const view = (label: string, e: FakeGraphEvent) => {
    const me = accounts[label]!.email;
    return {
      id: e.id,
      subject: e.subject,
      body: { contentType: "text", content: e.body ?? "" },
      bodyPreview: (e.body ?? "").slice(0, 255),
      start: graphTime(e.start),
      end: graphTime(e.end),
      isAllDay: e.isAllDay ?? false,
      isCancelled: false,
      isOrganizer: e.organizer === me,
      location: { displayName: e.location ?? "" },
      attendees: (e.attendees ?? []).map((a) => ({ emailAddress: { address: a.address }, type: a.type ?? "required", status: { response: a.address === me ? (e.myResponse ?? "none") : (a.response ?? "none") } })),
      organizer: { emailAddress: { address: e.organizer } },
      onlineMeeting: e.isOnlineMeeting ? { joinUrl: `https://teams.microsoft.com/l/meetup-join/${e.id}` } : null,
      webLink: `https://outlook.office365.com/owa/?itemid=${e.id}`,
    };
  };

  const fromBody = (b: Record<string, unknown>, e: Partial<FakeGraphEvent>) => {
    if (b.subject !== undefined) e.subject = b.subject as string;
    if (b.body) e.body = (b.body as { content: string }).content;
    if (b.location) e.location = (b.location as { displayName: string }).displayName;
    if (b.start) e.start = (b.start as { dateTime: string }).dateTime;
    if (b.end) e.end = (b.end as { dateTime: string }).dateTime;
    if (b.isAllDay !== undefined) e.isAllDay = b.isAllDay as boolean;
    if (b.attendees) e.attendees = (b.attendees as { emailAddress: { address: string }; type?: string }[]).map((a) => ({ address: a.emailAddress.address.toLowerCase(), type: a.type }));
    if (b.isOnlineMeeting) e.isOnlineMeeting = true;
  };

  state.fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = (init?.method ?? "GET").toUpperCase();
    const body = typeof init?.body === "string" ? init.body : undefined;
    state.log.push({ method, url: url.toString(), ...(body ? { body } : {}) });
    const auth = new Headers(init?.headers).get("authorization") ?? "";
    const label = auth.replace(/^Bearer ms-tok-/, "");
    const box = mailboxes.get(label);
    if (!box) return json({ error: { code: "InvalidAuthenticationToken", message: "bad token" } }, 401);
    const me = accounts[label]!.email;
    const path = url.pathname.replace(/^\/v1\.0\/me/, "");

    if (method === "GET" && path === "/calendars") {
      return json({ value: [{ id: "cal-default", name: "Calendar", isDefaultCalendar: true, canEdit: true }, { id: "cal-team", name: "Team", isDefaultCalendar: false, canEdit: false }] });
    }
    const view1 = /^\/(?:calendar|calendars\/([^/]+))\/calendarView$/.exec(path);
    if (method === "GET" && view1) {
      const cal = view1[1] ? decodeURIComponent(view1[1]) : "cal-default";
      const lo = ms(url.searchParams.get("startDateTime")!);
      const hi = ms(url.searchParams.get("endDateTime")!);
      const top = Number(url.searchParams.get("$top") ?? 10);
      const skip = Number(url.searchParams.get("$skip") ?? 0);
      const all = [...box.values()].filter((e) => (e.calendarId ?? "cal-default") === cal && ms(e.end) > lo && ms(e.start) < hi).sort((x, y) => ms(x.start) - ms(y.start));
      const next = new URL(url);
      next.searchParams.set("$skip", String(skip + top));
      return json({ value: all.slice(skip, skip + top).map((e) => view(label, e)), ...(skip + top < all.length ? { "@odata.nextLink": next.toString() } : {}) });
    }
    if (method === "POST" && path === "/calendar/getSchedule") {
      const b = JSON.parse(body ?? "{}") as { schedules: string[]; startTime: { dateTime: string }; endTime: { dateTime: string } };
      const lo = ms(b.startTime.dateTime);
      const hi = ms(b.endTime.dateTime);
      return json({
        value: b.schedules.map((s) =>
          s.toLowerCase() === me
            ? {
                scheduleId: s,
                scheduleItems: [...box.values()].filter((e) => ms(e.end) > lo && ms(e.start) < hi).map((e) => ({ status: "busy", start: graphTime(e.start), end: graphTime(e.end) })),
              }
            : { scheduleId: s, error: { message: "not shared", responseCode: "ErrorFreeBusyGenerateFailed" } },
        ),
      });
    }
    const create = /^\/(?:calendar|calendars\/([^/]+))\/events$/.exec(path);
    if (method === "POST" && create) {
      const e: FakeGraphEvent = { id: `gev${++seq}`, calendarId: create[1] ? decodeURIComponent(create[1]) : "cal-default", subject: "", start: "", end: "", organizer: me };
      fromBody(JSON.parse(body ?? "{}") as Record<string, unknown>, e);
      box.set(e.id, e);
      return json(view(label, e), 201);
    }
    const ev = /^\/events\/([^/]+)(?:\/(accept|decline|tentativelyAccept))?$/.exec(path);
    if (ev) {
      const e = box.get(decodeURIComponent(ev[1]!));
      if (!e) return json({ error: { code: "ErrorItemNotFound", message: "not found" } }, 404);
      if (ev[2] && method === "POST") {
        e.myResponse = ev[2] === "accept" ? "accepted" : ev[2] === "decline" ? "declined" : "tentativelyAccepted";
        return new Response(null, { status: 202 });
      }
      if (method === "GET") return json(view(label, e));
      if (method === "PATCH") {
        fromBody(JSON.parse(body ?? "{}") as Record<string, unknown>, e);
        return json(view(label, e));
      }
    }
    return json({ error: { code: "BadRequest", message: `unsupported ${method} ${path} (${GRAPH})` } }, 400);
  }) as typeof fetch;
  return state;
}
