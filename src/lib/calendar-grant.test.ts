import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AdminView, type AdminViewProps } from "../../app/connect/view";
import { calendarOffer, allServiceSetups } from "./connect-dashboard";
import { CALENDAR_SCOPE, googleConsentUrl, parseGrantedScopes } from "./google";
import { buildInstructions } from "./instructions";
import { microsoftConsentUrl, msConsentScopes, msGrantedScopes, msRefreshScopes } from "./providers/tokens";
import type { AccountStatus } from "./status";
import { calendarGranted, type Account } from "./store";

describe("Google consent with Calendar", () => {
  beforeEach(() => {
    process.env.GOOGLE_CLIENT_ID = "cid";
    process.env.GOOGLE_CLIENT_SECRET = "secret";
  });
  afterEach(() => {
    delete process.env.GOOGLE_CLIENT_ID;
    delete process.env.GOOGLE_CLIENT_SECRET;
  });
  it("asks for calendar.events only when Calendar is requested", () => {
    const scopes = (u: string) => (new URL(u).searchParams.get("scope") ?? "").split(" ");
    expect(CALENDAR_SCOPE).toBe("https://www.googleapis.com/auth/calendar.events");
    expect(scopes(googleConsentUrl("st", { calendar: true }))).toContain(CALENDAR_SCOPE);
    expect(scopes(googleConsentUrl("st"))).not.toContain(CALENDAR_SCOPE);
    expect(scopes(googleConsentUrl("st", { calendar: true })).some((s) => s.endsWith("/auth/calendar"))).toBe(false);
  });
  it("stores calendar.events as a granted short name and reports the grant", () => {
    const s = parseGrantedScopes(`openid ${CALENDAR_SCOPE} https://www.googleapis.com/auth/drive https://www.googleapis.com/auth/calendar.readonly`);
    expect(s).toEqual(["calendar.events", "drive"]);
    const base: Account = { label: "work", email: "a@b.example", refresh_token: "r", connectedAt: "2026-01-01T00:00:00Z" };
    expect(calendarGranted({ ...base, scopes: s })).toBe(true);
    expect(calendarGranted({ ...base, scopes: ["drive"] })).toBe(false);
    expect(calendarGranted(base)).toBe(false);
    expect(calendarGranted({ ...base, provider: "dropbox", scopes: ["calendar.events"] })).toBe(false);
  });
});

describe("Microsoft consent with Calendar", () => {
  beforeEach(() => {
    process.env.MS_CLIENT_ID = "ms";
    process.env.MS_CLIENT_SECRET = "secret";
  });
  afterEach(() => {
    delete process.env.MS_CLIENT_ID;
    delete process.env.MS_CLIENT_SECRET;
  });
  it("adds Calendars.ReadWrite when asked, keeps it on refresh and records it as granted", () => {
    expect(msConsentScopes(true, true)).toContain("Calendars.ReadWrite");
    expect(msConsentScopes(true)).not.toContain("Calendars.ReadWrite");
    expect(new URL(microsoftConsentUrl("st", "ch", undefined, false, true)).searchParams.get("scope")).toBe("offline_access Files.ReadWrite.All User.Read Calendars.ReadWrite");
    const granted = msGrantedScopes("https://graph.microsoft.com/Files.ReadWrite.All https://graph.microsoft.com/User.Read https://graph.microsoft.com/Calendars.ReadWrite", msConsentScopes(false, true));
    expect(granted).toEqual(["offline_access", "Files.ReadWrite.All", "User.Read", "Calendars.ReadWrite"]);
    expect(msRefreshScopes({ scopes: granted })).toContain("Calendars.ReadWrite");
    expect(calendarGranted({ provider: "microsoft", scopes: granted })).toBe(true);
    expect(calendarGranted({ provider: "microsoft", scopes: ["offline_access", "Files.ReadWrite.All"] })).toBe(false);
  });
});

function account(label: string, provider: AccountStatus["provider"], calendar: boolean): AccountStatus {
  return {
    label,
    email: `${label}@x.example`,
    provider,
    mode: "write",
    mail: "draft",
    scopes: ["drive"],
    connectedAt: "2026-11-12T10:00:00.000Z",
    ageDays: 0,
    token: { ok: true, checkedAt: "2026-11-12T10:00:00.000Z" },
    gmail: provider === "google",
    mailGranted: true,
    calendarGranted: calendar,
    storage: "memory",
  };
}

describe("/connect calendar grant", () => {
  const base: AdminViewProps = {
    email: "me@gmail.com",
    csrf: "t",
    accounts: [],
    warnings: [],
    setups: allServiceSetups({ GOOGLE_CLIENT_ID: "123-abc.apps.googleusercontent.com", GOOGLE_CLIENT_SECRET: "GOCSPX-abcdef", MS_CLIENT_ID: "x", MS_CLIENT_SECRET: "y" }),
    storage: "supabase",
    version: "1.2.0",
    mcpUrl: "https://x.example/api/mcp",
    connected: null,
    notice: null,
    error: null,
    prefill: {},
    waiting: 0,
  };
  const render = (p: Partial<AdminViewProps>) => renderToStaticMarkup(createElement(AdminView, { ...base, ...p }));
  const card = (html: string, label: string) => html.slice(html.indexOf(`id="account-${label}"`), html.indexOf("</article>", html.indexOf(`id="account-${label}"`)));

  it('offers "Reconnect (grant Calendar)" to Google and Microsoft accounts without the grant, with calendar=1', () => {
    const html = render({ accounts: [account("work", "google", false), account("cal", "google", true), account("office", "microsoft", false), account("files", "dropbox", false)] });
    expect(card(html, "work")).toContain("Reconnect (grant Calendar)");
    expect(card(html, "work")).toContain("/connect/start?label=work&amp;reconnect=1&amp;calendar=1");
    expect(card(html, "office")).toContain("/connect/microsoft/start?label=office&amp;reconnect=1&amp;calendar=1");
    expect(card(html, "cal")).not.toContain("grant Calendar");
    expect(card(html, "cal")).toContain(">Calendar<");
    expect(card(html, "files")).not.toContain("grant Calendar");
    expect(calendarOffer({ provider: "google" })).toBe(true);
  });

  it("the Google and Microsoft connect forms carry an optional Calendar checkbox", () => {
    const html = render({});
    expect(html).toContain('id="connect-google-calendar" type="checkbox" name="calendar" value="1"');
    expect(html).toContain('id="connect-microsoft-calendar" type="checkbox" name="calendar" value="1"');
    expect(html).not.toContain('id="connect-dropbox-calendar"');
  });
});

describe("instructions mention calendar tools only when an account has the grant", () => {
  it("lists read tools on read-only tokens and write tools on full ones", () => {
    const accts = [{ label: "work", provider: "google" as const, scopes: ["drive", "calendar.events"] }, { label: "home", provider: "google" as const, scopes: ["drive"] }];
    const full = buildInstructions(accts, { full: true });
    expect(full).toContain("Calendar (work)");
    expect(full).toContain("calendar_event_create");
    expect(full).toContain("There is no delete or cancel tool");
    const ro = buildInstructions(accts, { full: false });
    expect(ro).toContain("calendar_events");
    expect(ro).not.toContain("calendar_event_create");
    expect(buildInstructions([{ label: "home", provider: "google", scopes: ["drive"] }], { full: true })).not.toContain("calendar_");
  });
});
