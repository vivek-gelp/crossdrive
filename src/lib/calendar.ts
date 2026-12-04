/**
 * Calendar for Google (Calendar API v3, scope calendar.events) and, in beta, Microsoft (Graph, Calendars.ReadWrite; see
 * outlook-calendar.ts) behind one CalendarClient surface. The grant is optional: accounts get it on /connect with
 * "Reconnect (grant Calendar)". Writes follow the account's mode (read-only accounts are refused) and need the grant.
 * There is deliberately no delete or cancel: Google's events.delete is the only way to cancel and it removes the
 * event, so it is left out (trash is the only delete).
 */
import { randomUUID } from "node:crypto";
import { checkAccountWritable } from "./access";
import { baseUrl } from "./config";
import { OutlookCalendarClient } from "./outlook-calendar";
import { currentProviderFetch } from "./providers/env";
import { PROVIDER_NAMES } from "./providers/guards";
import { providerAccessToken } from "./providers/tokens";
import { fetchWithRetry, isIdempotentMethod } from "./retry";
import { accessTokenFor, accountProvider, calendarGranted, getAccount, type Account } from "./store";

export type FetchLike = typeof fetch;
export type SendUpdates = "none" | "all" | "externalOnly";
export type CalendarResponse = "accepted" | "declined" | "tentative";

export interface EventTime {
  dateTime?: string;
  date?: string;
  timeZone?: string;
}

export interface EventAttendee {
  email: string;
  name?: string;
  responseStatus: string;
  self?: boolean;
  organizer?: boolean;
  optional?: boolean;
}

/** An event in one shape for both providers. `description` is the raw text; tools cut and wrap it. */
export interface CalEvent {
  id: string;
  calendarId: string;
  summary: string;
  start: EventTime;
  end: EventTime;
  allDay: boolean;
  status: string;
  location?: string;
  attendees: EventAttendee[];
  organizer?: { email: string; name?: string; self?: boolean };
  meetLink?: string;
  htmlLink?: string;
  recurrence?: string[];
  recurringEventId?: string;
  description?: string;
}

export interface CalendarInfo {
  id: string;
  summary: string;
  primary: boolean;
  accessRole: string;
  timeZone?: string;
}

export interface EventInput {
  summary?: string;
  start?: EventTime;
  end?: EventTime;
  description?: string;
  location?: string;
  attendees?: string[];
  addMeet?: boolean;
  recurrence?: string[];
}

export interface BusyBlock {
  start: string;
  end: string;
}

export interface CalendarClient {
  provider: "google" | "microsoft";
  /** Outlook notifies attendees itself on every create/update of a meeting; there is no silent mode. */
  alwaysNotifies: boolean;
  listCalendars(): Promise<CalendarInfo[]>;
  listEvents(o: { calendarId: string; timeMin: string; timeMax: string; q?: string; pageToken?: string; maxResults: number }): Promise<{ events: CalEvent[]; nextPageToken?: string }>;
  /** `ids`: "primary" for the account itself, or e-mail addresses. */
  freeBusy(o: { timeMin: string; timeMax: string; ids: string[] }): Promise<Record<string, { busy: BusyBlock[]; error?: string }>>;
  getEvent(calendarId: string, eventId: string): Promise<CalEvent>;
  createEvent(calendarId: string, input: EventInput, sendUpdates: SendUpdates): Promise<CalEvent>;
  updateEvent(calendarId: string, eventId: string, patch: EventInput, sendUpdates: SendUpdates): Promise<CalEvent>;
  respond(calendarId: string, eventId: string, response: CalendarResponse, sendUpdates: SendUpdates): Promise<CalEvent>;
}

export class CalendarError extends Error {
  constructor(
    message: string,
    public readonly status: number,
  ) {
    super(message);
  }
}

let calendarFetch: FetchLike | undefined;

/** Test seam: route every calendar client (Google and Outlook) through this fetch. */
export function setCalendarFetch(f: FetchLike | undefined) {
  calendarFetch = f;
}

export function calendarNotGranted(label: string): Error {
  return new Error(`Calendar is not granted for ${label}: nothing was read or changed. Open ${baseUrl()}/connect and use "Reconnect (grant Calendar)" on its card.`);
}

export function calendarApiDisabled(): string {
  return (
    "the Google Calendar API is not enabled in the Google Cloud project of this server's OAuth client. The owner must enable it " +
    "(Google Cloud console > APIs & Services > Library > Google Calendar API > Enable), wait a few minutes and retry"
  );
}

export interface CalendarCtx {
  account: Account;
  provider: "google" | "microsoft";
  client: CalendarClient;
  email: string;
}

/**
 * Calendar context for `label`. The record is read fresh (mode is an access control). `write` refuses read-only
 * accounts; both refuse accounts without the calendar grant. Nothing reaches the provider before these checks.
 */
export async function calendarCtxFor(label: string, need: "read" | "write" = "read"): Promise<CalendarCtx> {
  const account = await getAccount(label, { fresh: true });
  const provider = accountProvider(account);
  if (provider !== "google" && provider !== "microsoft") {
    throw new Error(`"${label}" is a ${PROVIDER_NAMES[provider]} account; the calendar tools work on Google and Microsoft accounts only.`);
  }
  if (need === "write") checkAccountWritable(account);
  if (!calendarGranted(account)) throw calendarNotGranted(label);
  const email = account.email.toLowerCase();
  if (provider === "microsoft") {
    return { account, provider, email, client: new OutlookCalendarClient(await providerAccessToken(account), email, calendarFetch ?? currentProviderFetch()) };
  }
  return { account, provider, email, client: new GoogleCalendarClient(await accessTokenFor(account), email, label, calendarFetch ?? fetch) };
}

// ---- times ---------------------------------------------------------------------

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const OFFSET_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/;
const LOCAL_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/;

/** RFC 3339 instant with an offset (timeMin/timeMax and free/busy windows). */
export function parseInstant(value: string, name: string): string {
  if (!OFFSET_RE.test(value) || Number.isNaN(Date.parse(value))) throw new Error(`${name} must be an RFC 3339 time with an offset, e.g. 2026-12-05T09:00:00Z or 2026-12-05T09:00:00+05:30`);
  return new Date(value).toISOString();
}

/** An event start or end: YYYY-MM-DD (all day), RFC 3339 with offset, or a local time with `timeZone` (IANA name). */
export function parseWhen(value: string, name: string, timeZone?: string): EventTime {
  if (DATE_RE.test(value)) {
    if (Number.isNaN(Date.parse(value))) throw new Error(`${name} is not a valid date`);
    return { date: value, ...(timeZone ? { timeZone } : {}) };
  }
  if (OFFSET_RE.test(value) && !Number.isNaN(Date.parse(value))) return { dateTime: value, ...(timeZone ? { timeZone } : {}) };
  if (LOCAL_RE.test(value) && !Number.isNaN(Date.parse(`${value}Z`))) {
    if (!timeZone) throw new Error(`${name} has no offset: add one (2026-12-05T09:00:00+01:00) or give timeZone (e.g. Europe/Berlin)`);
    return { dateTime: value.length === 16 ? `${value}:00` : value, timeZone };
  }
  throw new Error(`${name} must be YYYY-MM-DD (all day), an RFC 3339 time such as 2026-12-05T09:00:00+01:00, or a local time with timeZone`);
}

function addDays(date: string, n: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** Checks a start/end pair. All-day ends are exclusive; an end equal to the start means a one-day event. */
export function checkRange(start: EventTime, end: EventTime): { start: EventTime; end: EventTime } {
  if (!!start.date !== !!end.date) throw new Error("start and end must both be dates (all day) or both be times");
  if (start.date && end.date) {
    if (end.date < start.date) throw new Error("end is before start");
    return { start, end: end.date === start.date ? { ...end, date: addDays(start.date, 1) } : end };
  }
  const offset = (t: EventTime) => OFFSET_RE.test(t.dateTime ?? "");
  if (offset(start) && offset(end) && Date.parse(end.dateTime!) <= Date.parse(start.dateTime!)) throw new Error("end must be after start");
  if (!offset(start) && !offset(end) && start.timeZone === end.timeZone && end.dateTime! <= start.dateTime!) throw new Error("end must be after start");
  return { start, end };
}

/** Default window: now to seven days ahead. */
export function windowFor(timeMin?: string, timeMax?: string, maxDays = 366): { timeMin: string; timeMax: string } {
  const min = timeMin ? parseInstant(timeMin, "timeMin") : new Date().toISOString();
  const max = timeMax ? parseInstant(timeMax, "timeMax") : new Date(Date.parse(min) + 7 * 86_400_000).toISOString();
  if (Date.parse(max) <= Date.parse(min)) throw new Error("timeMax must be after timeMin");
  if (Date.parse(max) - Date.parse(min) > maxDays * 86_400_000) throw new Error(`the window may span at most ${maxDays} days`);
  return { timeMin: min, timeMax: max };
}

/** Union of busy blocks, sorted, overlapping or touching blocks merged. */
export function mergeBusy(blocks: BusyBlock[]): BusyBlock[] {
  const sorted = blocks.map((b) => ({ s: Date.parse(b.start), e: Date.parse(b.end) })).filter((b) => b.e > b.s).sort((x, y) => x.s - y.s);
  const out: { s: number; e: number }[] = [];
  for (const b of sorted) {
    const last = out[out.length - 1];
    if (last && b.s <= last.e) last.e = Math.max(last.e, b.e);
    else out.push({ ...b });
  }
  return out.map((b) => ({ start: new Date(b.s).toISOString(), end: new Date(b.e).toISOString() }));
}

/** Gaps of at least `minMinutes` inside the window that no busy block covers. */
export function freeGaps(busy: BusyBlock[], timeMin: string, timeMax: string, minMinutes: number): BusyBlock[] {
  const out: BusyBlock[] = [];
  let cursor = Date.parse(timeMin);
  const end = Date.parse(timeMax);
  for (const b of mergeBusy(busy)) {
    const s = Math.max(Date.parse(b.start), Date.parse(timeMin));
    if (s - cursor >= minMinutes * 60_000) out.push({ start: new Date(cursor).toISOString(), end: new Date(s).toISOString() });
    cursor = Math.max(cursor, Date.parse(b.end));
  }
  if (end - cursor >= minMinutes * 60_000) out.push({ start: new Date(cursor).toISOString(), end: new Date(end).toISOString() });
  return out;
}

// ---- Google Calendar v3 ------------------------------------------------------------

const GOOGLE_BASE = "https://www.googleapis.com/calendar/v3";

interface GEvent {
  id: string;
  status?: string;
  htmlLink?: string;
  summary?: string;
  description?: string;
  location?: string;
  start?: EventTime;
  end?: EventTime;
  attendees?: { email?: string; displayName?: string; responseStatus?: string; self?: boolean; organizer?: boolean; optional?: boolean }[];
  organizer?: { email?: string; displayName?: string; self?: boolean };
  hangoutLink?: string;
  conferenceData?: { entryPoints?: { entryPointType?: string; uri?: string }[] };
  recurrence?: string[];
  recurringEventId?: string;
}

interface GoogleErrorBody {
  error?: { message?: string; status?: string; errors?: { reason?: string }[]; details?: { reason?: string }[] };
}

export class GoogleCalendarClient implements CalendarClient {
  readonly provider = "google" as const;
  readonly alwaysNotifies = false;

  constructor(
    private readonly accessToken: string,
    private readonly email: string,
    private readonly label: string,
    private readonly fetchImpl: FetchLike = fetch,
  ) {}

  private async json<T>(path: string, init: RequestInit = {}): Promise<T> {
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${this.accessToken}`);
    if (init.body) headers.set("Content-Type", "application/json");
    const res = await fetchWithRetry(this.fetchImpl, `${GOOGLE_BASE}${path}`, { ...init, headers }, { idempotent: isIdempotentMethod(init.method) });
    if (!res.ok) {
      let body: GoogleErrorBody = {};
      try {
        body = (await res.json()) as GoogleErrorBody;
      } catch {
        /* ignore */
      }
      const reasons = [...(body.error?.errors ?? []), ...(body.error?.details ?? [])].map((e) => e.reason ?? "");
      if (res.status === 403 && reasons.some((r) => r === "SERVICE_DISABLED" || r === "accessNotConfigured")) {
        throw new CalendarError(`Google Calendar API 403 for ${this.label}: ${calendarApiDisabled()}`, 403);
      }
      if (res.status === 403 && (reasons.includes("insufficientPermissions") || reasons.includes("ACCESS_TOKEN_SCOPE_INSUFFICIENT"))) {
        throw new CalendarError(`Google Calendar API 403 for ${this.label}: Calendar is not granted; open ${baseUrl()}/connect and use "Reconnect (grant Calendar)"`, 403);
      }
      const detail = body.error?.message ?? "";
      throw new CalendarError(`Google Calendar API ${res.status}${detail ? `: ${detail}` : ""}`, res.status);
    }
    return res.json() as Promise<T>;
  }

  private event(calendarId: string, e: GEvent): CalEvent {
    const video = e.conferenceData?.entryPoints?.find((p) => p.entryPointType === "video")?.uri;
    return {
      id: e.id,
      calendarId,
      summary: e.summary ?? "",
      start: e.start ?? {},
      end: e.end ?? {},
      allDay: !!e.start?.date,
      status: e.status ?? "confirmed",
      ...(e.location ? { location: e.location } : {}),
      attendees: (e.attendees ?? [])
        .filter((a) => a.email)
        .map((a) => ({
          email: a.email!.toLowerCase(),
          ...(a.displayName ? { name: a.displayName } : {}),
          responseStatus: a.responseStatus ?? "needsAction",
          ...(a.self ? { self: true } : {}),
          ...(a.organizer ? { organizer: true } : {}),
          ...(a.optional ? { optional: true } : {}),
        })),
      ...(e.organizer?.email ? { organizer: { email: e.organizer.email.toLowerCase(), ...(e.organizer.displayName ? { name: e.organizer.displayName } : {}), ...(e.organizer.self ? { self: true } : {}) } } : {}),
      ...((e.hangoutLink ?? video) ? { meetLink: e.hangoutLink ?? video } : {}),
      ...(e.htmlLink ? { htmlLink: e.htmlLink } : {}),
      ...(e.recurrence?.length ? { recurrence: e.recurrence } : {}),
      ...(e.recurringEventId ? { recurringEventId: e.recurringEventId } : {}),
      ...(e.description ? { description: e.description } : {}),
    };
  }

  private cal(calendarId: string): string {
    return `/calendars/${encodeURIComponent(calendarId)}`;
  }

  async listCalendars(): Promise<CalendarInfo[]> {
    const out: CalendarInfo[] = [];
    let pageToken: string | undefined;
    do {
      const q = new URLSearchParams({ maxResults: "250" });
      if (pageToken) q.set("pageToken", pageToken);
      const page = await this.json<{ items?: { id: string; summary?: string; summaryOverride?: string; primary?: boolean; accessRole?: string; timeZone?: string }[]; nextPageToken?: string }>(
        `/users/me/calendarList?${q}`,
      );
      for (const c of page.items ?? []) {
        out.push({ id: c.id, summary: c.summaryOverride ?? c.summary ?? c.id, primary: c.primary === true, accessRole: c.accessRole ?? "reader", ...(c.timeZone ? { timeZone: c.timeZone } : {}) });
      }
      pageToken = page.nextPageToken;
    } while (pageToken && out.length < 1000);
    return out;
  }

  async listEvents(o: { calendarId: string; timeMin: string; timeMax: string; q?: string; pageToken?: string; maxResults: number }) {
    const q = new URLSearchParams({ timeMin: o.timeMin, timeMax: o.timeMax, singleEvents: "true", orderBy: "startTime", maxResults: String(o.maxResults) });
    if (o.q) q.set("q", o.q);
    if (o.pageToken) q.set("pageToken", o.pageToken);
    const page = await this.json<{ items?: GEvent[]; nextPageToken?: string }>(`${this.cal(o.calendarId)}/events?${q}`);
    return { events: (page.items ?? []).map((e) => this.event(o.calendarId, e)), ...(page.nextPageToken ? { nextPageToken: page.nextPageToken } : {}) };
  }

  async freeBusy(o: { timeMin: string; timeMax: string; ids: string[] }) {
    const r = await this.json<{ calendars?: Record<string, { busy?: BusyBlock[]; errors?: { reason?: string }[] }> }>("/freeBusy", {
      method: "POST",
      body: JSON.stringify({ timeMin: o.timeMin, timeMax: o.timeMax, items: o.ids.map((id) => ({ id })) }),
    });
    const out: Record<string, { busy: BusyBlock[]; error?: string }> = {};
    for (const id of o.ids) {
      const c = r.calendars?.[id];
      if (!c) out[id] = { busy: [], error: "no answer for this calendar" };
      else if (c.errors?.length) out[id] = { busy: [], error: c.errors.map((e) => e.reason ?? "error").join(", ") };
      else out[id] = { busy: (c.busy ?? []).map((b) => ({ start: new Date(b.start).toISOString(), end: new Date(b.end).toISOString() })) };
    }
    return out;
  }

  async getEvent(calendarId: string, eventId: string) {
    return this.event(calendarId, await this.json<GEvent>(`${this.cal(calendarId)}/events/${encodeURIComponent(eventId)}`));
  }

  private body(input: EventInput, current?: CalEvent): Record<string, unknown> {
    const b: Record<string, unknown> = {};
    if (input.summary !== undefined) b.summary = input.summary;
    if (input.description !== undefined) b.description = input.description;
    if (input.location !== undefined) b.location = input.location;
    if (input.start) b.start = input.start.date ? { date: input.start.date } : input.start;
    if (input.end) b.end = input.end.date ? { date: input.end.date } : input.end;
    if (input.recurrence) b.recurrence = input.recurrence;
    if (input.attendees) {
      // Keep the response of people who stay on the list; Google replaces the whole list.
      const known = new Map((current?.attendees ?? []).map((a) => [a.email, a]));
      b.attendees = input.attendees.map((email) => {
        const k = known.get(email.toLowerCase());
        return k ? { email: k.email, responseStatus: k.responseStatus, ...(k.optional ? { optional: true } : {}) } : { email };
      });
    }
    if (input.addMeet && !current?.meetLink) b.conferenceData = { createRequest: { requestId: randomUUID(), conferenceSolutionKey: { type: "hangoutsMeet" } } };
    return b;
  }

  async createEvent(calendarId: string, input: EventInput, sendUpdates: SendUpdates) {
    const q = new URLSearchParams({ sendUpdates, conferenceDataVersion: "1" });
    const e = await this.json<GEvent>(`${this.cal(calendarId)}/events?${q}`, { method: "POST", body: JSON.stringify(this.body(input)) });
    return this.event(calendarId, e);
  }

  async updateEvent(calendarId: string, eventId: string, patch: EventInput, sendUpdates: SendUpdates) {
    const current = patch.attendees || patch.addMeet ? await this.getEvent(calendarId, eventId) : undefined;
    const q = new URLSearchParams({ sendUpdates, conferenceDataVersion: "1" });
    const e = await this.json<GEvent>(`${this.cal(calendarId)}/events/${encodeURIComponent(eventId)}?${q}`, { method: "PATCH", body: JSON.stringify(this.body(patch, current)) });
    return this.event(calendarId, e);
  }

  async respond(calendarId: string, eventId: string, response: CalendarResponse, sendUpdates: SendUpdates) {
    const raw = await this.json<GEvent>(`${this.cal(calendarId)}/events/${encodeURIComponent(eventId)}`);
    const attendees = raw.attendees ?? [];
    const me = attendees.find((a) => a.self) ?? attendees.find((a) => a.email?.toLowerCase() === this.email);
    if (!me) throw new Error(`${this.label} is not an attendee of this event, so there is nothing to respond to`);
    me.responseStatus = response;
    const q = new URLSearchParams({ sendUpdates });
    const e = await this.json<GEvent>(`${this.cal(calendarId)}/events/${encodeURIComponent(eventId)}?${q}`, { method: "PATCH", body: JSON.stringify({ attendees }) });
    return this.event(calendarId, e);
  }
}
