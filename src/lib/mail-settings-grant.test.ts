import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AdminView, type AdminViewProps } from "../../app/connect/view";
import { allServiceSetups, mailSettingsOffer } from "./connect-dashboard";
import { CONTACTS_SCOPES, googleConsentUrl, MAIL_SETTINGS_SCOPE, parseGrantedScopes } from "./google";
import { buildInstructions } from "./instructions";
import { microsoftConsentUrl, msConsentScopes, msGrantedScopes, msRefreshScopes } from "./providers/tokens";
import type { AccountStatus } from "./status";
import { contactsGranted, gmailGranted, mailSettingsGranted, type Account } from "./store";

const scopes = (u: string) => (new URL(u).searchParams.get("scope") ?? "").split(" ");

describe("Google consent with Mail settings", () => {
  beforeEach(() => {
    process.env.GOOGLE_CLIENT_ID = "cid";
    process.env.GOOGLE_CLIENT_SECRET = "secret";
  });
  afterEach(() => {
    delete process.env.GOOGLE_CLIENT_ID;
    delete process.env.GOOGLE_CLIENT_SECRET;
  });
  it("asks for gmail.settings.basic only when Mail settings is requested, never the sharing (forwarding) scope", () => {
    expect(MAIL_SETTINGS_SCOPE).toBe("https://www.googleapis.com/auth/gmail.settings.basic");
    expect(scopes(googleConsentUrl("st"))).not.toContain(MAIL_SETTINGS_SCOPE);
    const set = scopes(googleConsentUrl("st", { mailSettings: true }));
    expect(set).toContain(MAIL_SETTINGS_SCOPE);
    expect(set.some((s) => s.includes("contacts"))).toBe(false);
    const all = scopes(googleConsentUrl("st", { contacts: true, mailSettings: true }));
    for (const s of [...CONTACTS_SCOPES, MAIL_SETTINGS_SCOPE]) expect(all).toContain(s);
    for (const u of [set, all]) expect(u.some((s) => s.includes("settings.sharing"))).toBe(false);
  });
  it("stores the scope as a short name; the grant is independent of Gmail and Contacts", () => {
    const s = parseGrantedScopes(`openid https://www.googleapis.com/auth/drive ${MAIL_SETTINGS_SCOPE}`);
    expect(s).toEqual(["drive", "gmail.settings.basic"]);
    const base: Account = { label: "work", email: "a@b.example", refresh_token: "r", connectedAt: "2026-01-01T00:00:00Z" };
    expect(mailSettingsGranted({ ...base, scopes: s })).toBe(true);
    expect(gmailGranted({ ...base, scopes: s })).toBe(false);
    expect(contactsGranted({ ...base, scopes: s })).toBe(false);
    expect(mailSettingsGranted({ ...base, scopes: ["drive", "gmail.modify"] })).toBe(false);
    expect(mailSettingsGranted(base)).toBe(false);
    expect(mailSettingsGranted({ ...base, provider: "dropbox", scopes: ["gmail.settings.basic"] })).toBe(false);
  });
});

describe("Microsoft consent with Mail settings", () => {
  beforeEach(() => {
    process.env.MS_CLIENT_ID = "ms";
    process.env.MS_CLIENT_SECRET = "secret";
  });
  afterEach(() => {
    delete process.env.MS_CLIENT_ID;
    delete process.env.MS_CLIENT_SECRET;
  });
  it("adds MailboxSettings.ReadWrite when asked, keeps it on refresh and records it as granted", () => {
    expect(msConsentScopes(true, false, false, true)).toContain("MailboxSettings.ReadWrite");
    expect(msConsentScopes(true, true, true)).not.toContain("MailboxSettings.ReadWrite");
    expect(new URL(microsoftConsentUrl("st", "ch", undefined, false, false, false, true)).searchParams.get("scope")).toBe("offline_access Files.ReadWrite.All User.Read MailboxSettings.ReadWrite");
    const granted = msGrantedScopes(
      "https://graph.microsoft.com/Files.ReadWrite.All https://graph.microsoft.com/User.Read https://graph.microsoft.com/MailboxSettings.ReadWrite",
      msConsentScopes(false, false, false, true),
    );
    expect(granted).toEqual(["offline_access", "Files.ReadWrite.All", "User.Read", "MailboxSettings.ReadWrite"]);
    expect(msRefreshScopes({ scopes: granted })).toContain("MailboxSettings.ReadWrite");
    expect(mailSettingsGranted({ provider: "microsoft", scopes: granted })).toBe(true);
    expect(mailSettingsGranted({ provider: "microsoft", scopes: ["offline_access", "Files.ReadWrite.All", "Mail.ReadWrite"] })).toBe(false);
  });
});

function account(label: string, provider: AccountStatus["provider"], mailSettings: boolean): AccountStatus {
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
    contactsGranted: true,
    mailSettingsGranted: mailSettings,
    storage: "memory",
  };
}

describe("/connect mail settings grant", () => {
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

  it('offers "Reconnect (grant Mail settings)" to Google and Microsoft accounts without the grant, with mailsettings=1', () => {
    const html = render({ accounts: [account("work", "google", false), account("set", "google", true), account("office", "microsoft", false), account("files", "dropbox", false)] });
    expect(card(html, "work")).toContain("Reconnect (grant Mail settings)");
    expect(card(html, "work")).toContain("/connect/start?label=work&amp;reconnect=1&amp;mailsettings=1");
    expect(card(html, "office")).toContain("/connect/microsoft/start?label=office&amp;reconnect=1&amp;mailsettings=1");
    expect(card(html, "set")).not.toContain("grant Mail settings");
    expect(card(html, "set")).toContain(">Mail settings<");
    expect(card(html, "files")).not.toContain("grant Mail settings");
    expect(mailSettingsOffer({ provider: "google" })).toBe(true);
    expect(mailSettingsOffer({ provider: "microsoft", mailSettingsGranted: true })).toBe(false);
  });

  it("the Google and Microsoft connect forms carry an optional Mail settings checkbox, off by default", () => {
    const html = render({});
    expect(html).toContain('id="connect-google-mailsettings" type="checkbox" name="mailsettings" value="1"/>');
    expect(html).toContain('id="connect-microsoft-mailsettings" type="checkbox" name="mailsettings" value="1"/>');
    expect(html).toContain("Also grant Mail settings (");
    expect(html).not.toContain('id="connect-dropbox-mailsettings"');
  });
});

describe("instructions mention the mail settings tools only when an account has the grant", () => {
  const gmail = ["drive", "gmail.compose", "gmail.modify", "gmail.send"];
  it("names the accounts and says filters never forward", () => {
    const text = buildInstructions(
      [
        { label: "work", provider: "google", mail: "send", scopes: [...gmail, "gmail.settings.basic"] },
        { label: "home", provider: "google", mail: "send", scopes: gmail },
      ],
      { full: true },
    );
    expect(text).toContain("work (mail: can send, mail settings)");
    expect(text).toContain("Mail settings (work)");
    expect(text).toMatch(/mail_filter_create.*never forwarding/);
    expect(text).toContain("mail_autoreply_set");
    expect(buildInstructions([{ label: "home", provider: "google", mail: "send", scopes: gmail }], { full: true })).not.toContain("mail_filter");
  });
});
