import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ReconnectAll } from "../../app/connect/view";
import { verifyState, issueState } from "./jwt";
import { chainConsentOpts, chainEmailMismatch, chainLabels, chainSummary, extrasFrom, nextInChain } from "./reconnect-all";
import type { AccountStatus } from "./status";
import type { Account } from "./store";

const acc = (label: string, extra: Partial<Account> = {}): Account => ({
  label,
  email: `${label}@x.example`,
  refresh_token: "r",
  connectedAt: "2026-12-01T00:00:00Z",
  scopes: ["drive", "gmail.modify"],
  ...extra,
});
const none = { calendar: false, contacts: false, mailSettings: false };

describe("reconnect all Google accounts", () => {
  it("chains only Google accounts, in label order", () => {
    const accounts = [acc("work"), acc("files", { provider: "dropbox" }), acc("home"), acc("office", { provider: "microsoft" })];
    expect(chainLabels(accounts)).toEqual(["home", "work"]);
  });

  it("asks for the chosen extras on every account and keeps grants an account already has", () => {
    const plain = acc("home");
    const withCal = acc("work", { scopes: ["drive", "calendar.events"] });
    expect(chainConsentOpts(plain, none)).toEqual({ loginHint: "home@x.example", calendar: false, contacts: false, mailSettings: false });
    expect(chainConsentOpts(withCal, none).calendar).toBe(true);
    expect(chainConsentOpts(plain, { calendar: false, contacts: true, mailSettings: true })).toMatchObject({ contacts: true, mailSettings: true, calendar: false });
  });

  it("skips labels that were disconnected or are no longer Google while the chain ran", () => {
    const accounts = [acc("a"), acc("c"), acc("d", { provider: "dropbox" })];
    expect(nextInChain(["b", "c", "d"], accounts)).toEqual({ label: "c", rest: ["d"] });
    expect(nextInChain(["b", "d"], accounts)).toBeNull();
    expect(nextInChain([], accounts)).toBeNull();
  });

  it("refuses a step that came back as a different Google account", () => {
    expect(chainEmailMismatch(acc("work"), "WORK@x.example")).toBeNull();
    expect(chainEmailMismatch(acc("work"), "home@x.example")).toMatch(/"work" is work@x.example, but Google signed in home@x.example/);
    expect(chainEmailMismatch(undefined, "a@b.example")).toBeNull();
  });

  it("summarises a finished and a stopped chain", () => {
    expect(chainSummary({ done: ["a", "b"] })).toBe("Reconnected a, b.");
    expect(chainSummary({ done: [] })).toBe("No Google accounts to reconnect.");
    const s = chainSummary({ done: ["a"] }, { label: "b", reason: "Google consent failed: access_denied", rest: ["c"] });
    expect(s).toContain("Reconnected a.");
    expect(s).toContain('Stopped at "b": Google consent failed: access_denied.');
    expect(s).toContain("Not reconnected yet: b, c.");
  });

  it("reads the extras from the form", () => {
    expect(extrasFrom(new URLSearchParams("all=1&calendar=1&mailsettings=1"))).toEqual({ calendar: true, contacts: false, mailSettings: true });
    expect(extrasFrom(new URLSearchParams("all=1"))).toEqual(none);
  });

  it("the chain round-trips in the signed state and cannot be edited", async () => {
    const env = { secret: Buffer.alloc(32, 7).toString("base64"), issuer: "https://x.example" };
    const chain = { rest: ["b", "c"], done: ["a"], ...none, calendar: true };
    const token = await issueState(env, { purpose: "drive", label: "b", chain });
    const claims = await verifyState(env, token);
    expect(claims.purpose === "drive" && claims.chain).toEqual(chain);
    const [h, , s] = token.split(".");
    const forged = `${h}.${Buffer.from(JSON.stringify({ ...claims, chain: { ...chain, rest: ["evil"] } })).toString("base64url")}.${s}`;
    await expect(verifyState(env, forged)).rejects.toThrow();
  });
});

describe("/connect Reconnect all button", () => {
  const status = (label: string, provider: AccountStatus["provider"]): AccountStatus => ({
    label,
    email: `${label}@x.example`,
    provider,
    mode: "write",
    mail: "draft",
    scopes: ["drive"],
    connectedAt: "2026-12-01T00:00:00.000Z",
    ageDays: 0,
    token: { ok: true, checkedAt: "2026-12-01T00:00:00.000Z" },
    gmail: provider === "google",
    mailGranted: true,
    calendarGranted: false,
    contactsGranted: false,
    mailSettingsGranted: false,
    storage: "memory",
  });
  const render = (accounts: AccountStatus[]) => renderToStaticMarkup(createElement(ReconnectAll, { accounts }));

  it("appears with two or more Google accounts and posts all=1 with the optional grants to /connect/start", () => {
    const html = render([status("home", "google"), status("work", "google"), status("files", "dropbox")]);
    expect(html).toContain('action="/connect/start"');
    expect(html).toContain('name="all" value="1"');
    expect(html).toContain("Reconnect all 2 Google accounts in one go.");
    expect(html).toContain("(home, work)");
    for (const n of ["calendar", "contacts", "mailsettings"]) expect(html).toContain(`name="${n}" value="1"`);
  });

  it("is not shown for a single Google account", () => {
    expect(render([status("home", "google"), status("files", "dropbox")])).toBe("");
  });
});
