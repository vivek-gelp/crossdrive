/**
 * Outlook calendar (Microsoft Graph v1.0, delegated Calendars.ReadWrite) behind calendar.ts's CalendarClient. BETA:
 * tested only against a fake of Graph. Times are requested in UTC (`Prefer: outlook.timezone="UTC"`); "primary" is
 * the default calendar (/me/calendar). Graph sends invitations and updates to attendees itself, so a meeting with
 * attendees cannot be created or changed silently (calendar tools then require sendUpdates "all"). No delete or cancel.
 * Recurrence rules are not translated to Graph's pattern yet and are refused.
 */
import type { BusyBlock, CalEvent, CalendarClient, CalendarInfo, CalendarResponse, EventInput, EventTime, FetchLike, SendUpdates } from "./calendar";
import { CalendarError } from "./calendar";
import { GRAPH_BASE } from "./outlook";
import { fetchWithRetry, isIdempotentMethod } from "./retry";

interface GraphTime {
  dateTime?: string;
  timeZone?: string;
}

interface GraphEvent {
  id: string;
  subject?: string | null;
  body?: { contentType?: string; content?: string };
  bodyPreview?: string;
  start?: GraphTime;
  end?: GraphTime;
  isAllDay?: boolean;
  isCancelled?: boolean;
  isOrganizer?: boolean;
  location?: { displayName?: string };
  attendees?: { emailAddress?: { address?: string; name?: string }; status?: { response?: string }; type?: string }[];
  organizer?: { emailAddress?: { address?: string; name?: string } };
  onlineMeeting?: { joinUrl?: string } | null;
  webLink?: string;
  seriesMasterId?: string | null;
}

const RESPONSE: Record<string, string> = {
  accepted: "accepted",
  organizer: "accepted",
  declined: "declined",
  tentativelyAccepted: "tentative",
  none: "needsAction",
  notResponded: "needsAction",
};

const SELECT = "id,subject,body,bodyPreview,start,end,isAllDay,isCancelled,isOrganizer,location,attendees,organizer,onlineMeeting,webLink,seriesMasterId";

function fromGraphTime(t: GraphTime | undefined, allDay: boolean): EventTime {
  if (!t?.dateTime) return {};
  if (allDay) return { date: t.dateTime.slice(0, 10) };
  if ((t.timeZone ?? "UTC").toUpperCase() === "UTC") return { dateTime: `${t.dateTime.slice(0, 19)}Z` };
  return { dateTime: t.dateTime.slice(0, 19), timeZone: t.timeZone };
}

/** Graph wants a local dateTime plus a zone: instants with an offset go as UTC, local times keep their zone. */
function toGraphTime(t: EventTime): GraphTime {
  if (t.date) return { dateTime: `${t.date}T00:00:00`, timeZone: t.timeZone ?? "UTC" };
  const v = t.dateTime ?? "";
  if (/(Z|[+-]\d{2}:\d{2})$/.test(v)) return { dateTime: new Date(v).toISOString().slice(0, 19), timeZone: "UTC" };
  return { dateTime: v, timeZone: t.timeZone ?? "UTC" };
}

export class OutlookCalendarClient implements CalendarClient {
  readonly provider = "microsoft" as const;
  readonly alwaysNotifies = true;

  constructor(
    private readonly accessToken: string,
    private readonly email: string,
    private readonly fetchImpl: FetchLike = fetch,
    private readonly base = `${GRAPH_BASE}/me`,
  ) {}

  private async request(pathOrUrl: string, init: RequestInit = {}): Promise<Response> {
    const url = pathOrUrl.startsWith("https://") ? pathOrUrl : `${this.base}${pathOrUrl}`;
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${this.accessToken}`);
    headers.set("Prefer", 'outlook.timezone="UTC", outlook.body-content-type="text"');
    if (init.body) headers.set("Content-Type", "application/json");
    const res = await fetchWithRetry(this.fetchImpl, url, { ...init, headers }, { idempotent: isIdempotentMethod(init.method) });
    if (!res.ok) {
      let detail = "";
      try {
        const body = (await res.json()) as { error?: { code?: string; message?: string } };
        detail = body.error?.message ?? body.error?.code ?? "";
      } catch {
        /* ignore */
      }
      const hint = res.status === 403 ? ' (is Calendar granted? use "Reconnect (grant Calendar)" on /connect; the Azure app needs the delegated permission Calendars.ReadWrite)' : "";
      throw new CalendarError(`Outlook calendar API ${res.status}${detail ? `: ${detail}` : ""}${hint}`, res.status);
    }
    return res;
  }

  private async json<T>(pathOrUrl: string, init: RequestInit = {}): Promise<T> {
    return (await this.request(pathOrUrl, init)).json() as Promise<T>;
  }

  private calPath(calendarId: string): string {
    return calendarId === "primary" ? "/calendar" : `/calendars/${encodeURIComponent(calendarId)}`;
  }

  private event(calendarId: string, e: GraphEvent): CalEvent {
    const allDay = e.isAllDay === true;
    const organizer = e.organizer?.emailAddress?.address?.toLowerCase();
    const description = e.body?.content ?? e.bodyPreview;
    return {
      id: e.id,
      calendarId,
      summary: e.subject ?? "",
      start: fromGraphTime(e.start, allDay),
      end: fromGraphTime(e.end, allDay),
      allDay,
      status: e.isCancelled ? "cancelled" : "confirmed",
      ...(e.location?.displayName ? { location: e.location.displayName } : {}),
      attendees: (e.attendees ?? [])
        .filter((a) => a.emailAddress?.address)
        .map((a) => {
          const email = a.emailAddress!.address!.toLowerCase();
          return {
            email,
            ...(a.emailAddress?.name ? { name: a.emailAddress.name } : {}),
            responseStatus: RESPONSE[a.status?.response ?? "none"] ?? "needsAction",
            ...(email === this.email ? { self: true } : {}),
            ...(email === organizer ? { organizer: true } : {}),
            ...(a.type === "optional" ? { optional: true } : {}),
          };
        }),
      ...(organizer ? { organizer: { email: organizer, ...(e.organizer?.emailAddress?.name ? { name: e.organizer.emailAddress.name } : {}), ...(e.isOrganizer ? { self: true } : {}) } } : {}),
      ...(e.onlineMeeting?.joinUrl ? { meetLink: e.onlineMeeting.joinUrl } : {}),
      ...(e.webLink ? { htmlLink: e.webLink } : {}),
      ...(e.seriesMasterId ? { recurringEventId: e.seriesMasterId } : {}),
      ...(description ? { description } : {}),
    };
  }

  async listCalendars(): Promise<CalendarInfo[]> {
    const r = await this.json<{ value?: { id: string; name?: string; isDefaultCalendar?: boolean; canEdit?: boolean }[] }>("/calendars?$select=id,name,isDefaultCalendar,canEdit&$top=100");
    return (r.value ?? []).map((c) => ({ id: c.id, summary: c.name ?? c.id, primary: c.isDefaultCalendar === true, accessRole: c.isDefaultCalendar ? "owner" : c.canEdit ? "writer" : "reader" }));
  }

  async listEvents(o: { calendarId: string; timeMin: string; timeMax: string; q?: string; pageToken?: string; maxResults: number }) {
    let url: string;
    if (o.pageToken) {
      // nextLink is a Graph URL; accept only this mailbox's calendar views, never another host.
      if (!o.pageToken.startsWith(`${this.base}/`)) throw new Error("pageToken is not a calendar page of this account");
      url = o.pageToken;
    } else {
      const q = new URLSearchParams({ startDateTime: o.timeMin, endDateTime: o.timeMax, $top: String(o.maxResults), $orderby: "start/dateTime", $select: SELECT });
      url = `${this.calPath(o.calendarId)}/calendarView?${q}`;
    }
    const page = await this.json<{ value?: GraphEvent[]; "@odata.nextLink"?: string }>(url);
    let events = (page.value ?? []).map((e) => this.event(o.calendarId, e));
    if (o.q) {
      // calendarView has no $search: filter the page on subject, location, body and attendees.
      const needle = o.q.toLowerCase();
      events = events.filter((e) => [e.summary, e.location ?? "", e.description ?? "", ...e.attendees.map((a) => `${a.email} ${a.name ?? ""}`)].some((s) => s.toLowerCase().includes(needle)));
    }
    return { events, ...(page["@odata.nextLink"] ? { nextPageToken: page["@odata.nextLink"] } : {}) };
  }

  async freeBusy(o: { timeMin: string; timeMax: string; ids: string[] }) {
    const schedules = o.ids.map((id) => (id === "primary" ? this.email : id));
    const r = await this.json<{
      value?: { scheduleId?: string; scheduleItems?: { status?: string; start?: GraphTime; end?: GraphTime }[]; error?: { message?: string; responseCode?: string } }[];
    }>("/calendar/getSchedule", {
      method: "POST",
      body: JSON.stringify({
        schedules,
        startTime: { dateTime: o.timeMin.slice(0, 19), timeZone: "UTC" },
        endTime: { dateTime: o.timeMax.slice(0, 19), timeZone: "UTC" },
        availabilityViewInterval: 15,
      }),
    });
    const out: Record<string, { busy: BusyBlock[]; error?: string }> = {};
    o.ids.forEach((id, i) => {
      const want = schedules[i]!.toLowerCase();
      const s = (r.value ?? []).find((v) => (v.scheduleId ?? "").toLowerCase() === want);
      if (!s) out[id] = { busy: [], error: "no answer for this calendar" };
      else if (s.error) out[id] = { busy: [], error: s.error.message ?? s.error.responseCode ?? "error" };
      else
        out[id] = {
          busy: (s.scheduleItems ?? [])
            .filter((x) => (x.status ?? "busy") !== "free" && x.start?.dateTime && x.end?.dateTime)
            .map((x) => ({ start: new Date(`${x.start!.dateTime!.slice(0, 19)}Z`).toISOString(), end: new Date(`${x.end!.dateTime!.slice(0, 19)}Z`).toISOString() })),
        };
    });
    return out;
  }

  async getEvent(calendarId: string, eventId: string) {
    return this.event(calendarId, await this.json<GraphEvent>(`/events/${encodeURIComponent(eventId)}?$select=${SELECT}`));
  }

  private body(input: EventInput, current?: CalEvent): Record<string, unknown> {
    if (input.recurrence) throw new Error("recurrence is not supported on Outlook accounts yet (beta): create the first occurrence, then make it recurring in Outlook");
    const b: Record<string, unknown> = {};
    if (input.summary !== undefined) b.subject = input.summary;
    if (input.description !== undefined) b.body = { contentType: "text", content: input.description };
    if (input.location !== undefined) b.location = { displayName: input.location };
    if (input.start) b.start = toGraphTime(input.start);
    if (input.end) b.end = toGraphTime(input.end);
    if (input.start || input.end) {
      const allDay = !!(input.start?.date ?? input.end?.date);
      if (allDay || current?.allDay) b.isAllDay = allDay;
    }
    if (input.attendees) {
      const optional = new Set((current?.attendees ?? []).filter((a) => a.optional).map((a) => a.email));
      b.attendees = input.attendees.map((address) => ({ emailAddress: { address }, type: optional.has(address.toLowerCase()) ? "optional" : "required" }));
    }
    if (input.addMeet && !current?.meetLink) {
      b.isOnlineMeeting = true;
      b.onlineMeetingProvider = "teamsForBusiness";
    }
    return b;
  }

  async createEvent(calendarId: string, input: EventInput) {
    const e = await this.json<GraphEvent>(`${this.calPath(calendarId)}/events`, { method: "POST", body: JSON.stringify(this.body(input)) });
    return this.event(calendarId, e);
  }

  async updateEvent(calendarId: string, eventId: string, patch: EventInput) {
    const current = patch.attendees || patch.addMeet || patch.start || patch.end ? await this.getEvent(calendarId, eventId) : undefined;
    const e = await this.json<GraphEvent>(`/events/${encodeURIComponent(eventId)}`, { method: "PATCH", body: JSON.stringify(this.body(patch, current)) });
    return this.event(calendarId, e);
  }

  async respond(calendarId: string, eventId: string, response: CalendarResponse, sendUpdates: SendUpdates) {
    const action = response === "accepted" ? "accept" : response === "declined" ? "decline" : "tentativelyAccept";
    await this.request(`/events/${encodeURIComponent(eventId)}/${action}`, { method: "POST", body: JSON.stringify({ sendResponse: sendUpdates !== "none" }) });
    return this.getEvent(calendarId, eventId);
  }
}
