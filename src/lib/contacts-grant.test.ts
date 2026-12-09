import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AdminView, type AdminViewProps } from "../../app/connect/view";
import { allServiceSetups, contactsOffer } from "./connect-dashboard";
import { CALENDAR_SCOPE, CONTACTS_SCOPES, googleConsentUrl, parseGrantedScopes } from "./google";
import { buildInstructions } from "./instructions";
import { microsoftConsentUrl, msConsentScopes, msGrantedScopes, msRefreshScopes } from "./providers/tokens";
import type { AccountStatus } from "./status";
import { calendarGranted, contactsGranted, type Account } from "./store";

const scopes = (u: string) => (new URL(u).searchParams.get("scope") ?? "").split(" ");

describe("Google consent with Contacts", () => {
  beforeEach(() => {
    process.env.GOOGLE_CLIENT_ID = "cid";
    process.env.GOOGLE_CLIENT_SECRET = "secret";
  });
  afterEach(() => {
    delete process.env.GOOGLE_CLIENT_ID;
    delete process.env.GOOGLE_CLIENT_SECRET;
  });
  it("asks for the two read-only contacts scopes only when Contacts is requested, independently of Calendar", () => {
    expect([...CONTACTS_SCOPES]).toEqual(["https://www.googleapis.com/auth/contacts.readonly", "https://www.googleapis.com/auth/contacts.other.readonly"]);
    const plain = scopes(googleConsentUrl("st"));
    const con = scopes(googleConsentUrl("st", { contacts: true }));
    const both = scopes(googleConsentUrl("st", { calendar: true, contacts: true }));
    for (const s of CONTACTS_SCOPES) {
      expect(plain).not.toContain(s);
      expect(con).toContain(s);
      expect(both).toContain(s);
    }
    expect(con).not.toContain(CALENDAR_SCOPE);
    expect(both).toContain(CALENDAR_SCOPE);
    expect(scopes(googleConsentUrl("st", { calendar: true })).some((s) => s.includes("contacts"))).toBe(false);
    // Read only: never the read-write contacts scope.
    expect(con.some((s) => s.endsWith("/auth/contacts"))).toBe(false);
  });
  it("stores the contacts scopes as short names; either one is a grant", () => {
    const s = parseGrantedScopes(`openid ${CONTACTS_SCOPES.join(" ")} https://www.googleapis.com/auth/drive`);
    expect(s).toEqual(["contacts.other.readonly", "contacts.readonly", "drive"]);
    const base: Account = { label: "work", email: "a@b.example", refresh_token: "r", connectedAt: "2026-01-01T00:00:00Z" };
    expect(contactsGranted({ ...base, scopes: s })).toBe(true);
    expect(contactsGranted({ ...base, scopes: ["drive", "contacts.other.readonly"] })).toBe(true);
    expect(contactsGranted({ ...base, scopes: ["drive", "calendar.events"] })).toBe(false);
    expect(calendarGranted({ ...base, scopes: s })).toBe(false);
    expect(contactsGranted(base)).toBe(false);
    expect(contactsGranted({ ...base, provider: "dropbox", scopes: ["contacts.readonly"] })).toBe(false);
  });
});

describe("Microsoft consent with Contacts", () => {
  beforeEach(() => {
    process.env.MS_CLIENT_ID = "ms";
    process.env.MS_CLIENT_SECRET = "secret";
  });
  afterEach(() => {
    delete process.env.MS_CLIENT_ID;
    delete process.env.MS_CLIENT_SECRET;
  });
  it("adds Contacts.Read when asked, keeps it on refresh and records it as granted", () => {
    expect(msConsentScopes(true, false, true)).toContain("Contacts.Read");
    expect(msConsentScopes(true, true)).not.toContain("Contacts.Read");
    expect(new URL(microsoftConsentUrl("st", "ch", undefined, false, false, true)).searchParams.get("scope")).toBe("offline_access Files.ReadWrite.All User.Read Contacts.Read");
    expect(new URL(microsoftConsentUrl("st", "ch", undefined, false, true)).searchParams.get("scope")).toBe("offline_access Files.ReadWrite.All User.Read Calendars.ReadWrite");
    const granted = msGrantedScopes("https://graph.microsoft.com/Files.ReadWrite.All https://graph.microsoft.com/User.Read https://graph.microsoft.com/Contacts.Read", msConsentScopes(false, false, true));
    expect(granted).toEqual(["offline_access", "Files.ReadWrite.All", "User.Read", "Contacts.Read"]);
    expect(msRefreshScopes({ scopes: granted })).toContain("Contacts.Read");
    expect(contactsGranted({ provider: "microsoft", scopes: granted })).toBe(true);
    expect(calendarGranted({ provider: "microsoft", scopes: granted })).toBe(false);
    expect(contactsGranted({ provider: "microsoft", scopes: ["offline_access", "Files.ReadWrite.All"] })).toBe(false);
  });
});

function account(label: string, provider: AccountStatus["provider"], contacts: boolean): AccountStatus {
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
    calendarGranted: true,
    contactsGranted: contacts,
    storage: "memory",
  };
}

describe("/connect contacts grant", () => {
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

  it('offers "Reconnect (grant Contacts)" to Google and Microsoft accounts without the grant, with contacts=1', () => {
    const html = render({ accounts: [account("work", "google", false), account("con", "google", true), account("office", "microsoft", false), account("files", "dropbox", false)] });
    expect(card(html, "work")).toContain("Reconnect (grant Contacts)");
    expect(card(html, "work")).toContain("/connect/start?label=work&amp;reconnect=1&amp;contacts=1");
    expect(card(html, "office")).toContain("/connect/microsoft/start?label=office&amp;reconnect=1&amp;contacts=1");
    expect(card(html, "con")).not.toContain("grant Contacts");
    expect(card(html, "con")).toContain(">Contacts<");
    expect(card(html, "files")).not.toContain("grant Contacts");
    expect(contactsOffer({ provider: "google" })).toBe(true);
    expect(contactsOffer({ provider: "microsoft", contactsGranted: true })).toBe(false);
  });

  it("the Google and Microsoft connect forms carry an optional Contacts checkbox, off by default", () => {
    const html = render({});
    expect(html).toContain('id="connect-google-contacts" type="checkbox" name="contacts" value="1"/>');
    expect(html).toContain('id="connect-microsoft-contacts" type="checkbox" name="contacts" value="1"/>');
    expect(html).toContain("Also grant Contacts (read only");
    expect(html).not.toContain('id="connect-dropbox-contacts"');
  });
});

describe("instructions mention contacts tools only when an account has the grant", () => {
  it("names the accounts and the confirm-before-sending rule", () => {
    const text = buildInstructions([{ label: "work", provider: "google", scopes: ["drive", "contacts.readonly"] }, { label: "home", provider: "google", scopes: ["drive"] }], { full: false });
    expect(text).toContain("Contacts (work)");
    expect(text).toContain("contacts_resolve");
    expect(text).toMatch(/show the user the resolved addresses/);
    expect(buildInstructions([{ label: "home", provider: "google", scopes: ["drive"] }], { full: true })).not.toContain("contacts_");
  });
});
