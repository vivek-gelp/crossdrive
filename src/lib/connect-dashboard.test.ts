import { describe, expect, it } from "vitest";
import {
  accessWord,
  accountHealth,
  allServiceSetups,
  dashboardSummary,
  groupAccounts,
  LABEL_PATTERN,
  mailWord,
  SERVICES,
  servicesByCategory,
  serviceSetup,
  serviceState,
} from "./connect-dashboard";
import { SERVICE_CATEGORIES } from "./services/types";
import type { AccountStatus } from "./status";

function acct(label: string, over: Partial<AccountStatus> = {}): AccountStatus {
  return {
    label,
    email: `${label}@example.com`,
    provider: "google",
    mode: "write",
    mail: "draft",
    scopes: ["drive", "gmail.modify", "gmail.compose", "gmail.send"],
    connectedAt: "2026-11-12T10:00:00.000Z",
    ageDays: 3,
    token: { ok: true, checkedAt: "2026-11-12T10:00:00.000Z" },
    gmail: true,
    mailGranted: true,
    storage: "memory",
    ...over,
  };
}

const GOOGLE = { GOOGLE_CLIENT_ID: "123-abc.apps.googleusercontent.com", GOOGLE_CLIENT_SECRET: "GOCSPX-abcdef" };

describe("services menu", () => {
  it("has one entry per provider, Google first and not beta, then the kit registry", () => {
    expect(SERVICES.map((s) => s.id).slice(0, 6)).toEqual(["google", "microsoft", "dropbox", "supabase", "hostinger", "github"]);
    expect(SERVICES.filter((s) => s.beta).map((s) => s.id).slice(0, 5)).toEqual(["microsoft", "dropbox", "supabase", "hostinger", "github"]);
    for (const s of SERVICES) expect(s.guide).toMatch(/^https:\/\/github\.com\/.+\/docs\/([a-z-]+\/)?[a-z-]+\.md$/);
  });

  it("needs setup names the missing variables per service, never values", () => {
    const none = allServiceSetups({});
    expect(none.google).toEqual({ ready: false, missing: ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET"] });
    expect(none.microsoft.missing).toEqual(["MS_CLIENT_ID", "MS_CLIENT_SECRET"]);
    expect(none.dropbox.missing).toEqual(["DROPBOX_CLIENT_ID", "DROPBOX_CLIENT_SECRET"]);
    expect(none.supabase.missing).toEqual(["CROSSDRIVE_SUPABASE_OAUTH_CLIENT_ID", "CROSSDRIVE_SUPABASE_OAUTH_CLIENT_SECRET"]);

    const half = allServiceSetups({ ...GOOGLE, MS_CLIENT_ID: "id-value", VAULT_SUPABASE_OAUTH_CLIENT_ID: "x", VAULT_SUPABASE_OAUTH_CLIENT_SECRET: "y" });
    expect(half.google.ready).toBe(true);
    expect(half.microsoft).toEqual({ ready: false, missing: ["MS_CLIENT_SECRET"] });
    expect(half.supabase.ready).toBe(true);
    expect(JSON.stringify(half)).not.toContain("id-value");
  });

  it("a placeholder Google client is not ready and says why without the value", () => {
    const s = serviceSetup(SERVICES[0]!, { GOOGLE_CLIENT_ID: "PASTE_CLIENT_ID", GOOGLE_CLIENT_SECRET: "GOCSPX-abcdef" });
    expect(s.ready).toBe(false);
    expect(s.problem).toMatch(/GOOGLE_CLIENT_ID/);
    expect(s.problem).not.toContain("PASTE_CLIENT_ID");
  });

  it("label pattern matches the label rule", () => {
    const re = new RegExp(`^${LABEL_PATTERN}$`);
    expect(["work", "a", "client-2", "x".repeat(24)].every((l) => re.test(l))).toBe(true);
    expect(["Work", "2work", "-a", "a_b", "x".repeat(25), ""].some((l) => re.test(l))).toBe(false);
  });
});

describe("status words", () => {
  it("health: working, or needs reconnecting with the token error", () => {
    expect(accountHealth(acct("a"))).toEqual({ word: "Working", tone: "ok" });
    expect(accountHealth(acct("a", { token: { ok: false, checkedAt: "", error: "invalid_grant" } }))).toMatchObject({ word: "Needs reconnecting", tone: "err", detail: "invalid_grant" });
    expect(accountHealth(acct("db", { provider: "supabase" })).word).toBe("Needs reconnecting");
    expect(accountHealth(acct("db", { provider: "supabase", organization: { slug: "acme", name: "Acme" } })).word).toBe("Working");
  });

  it("access and mail in plain words; widening states are flagged", () => {
    expect(accessWord({ provider: "google", mode: "read" }).word).toBe("Read only");
    expect(accessWord({ provider: "dropbox", mode: "write" }).word).toBe("Read and edit");
    expect(accessWord({ provider: "supabase", mode: "read" }).word).toBe("Read only");
    expect(accessWord({ provider: "supabase", mode: "write" })).toEqual({ word: "SQL writes allowed", tone: "warn" });
    expect(accessWord({ provider: "supabase", mode: "manage" })).toEqual({ word: "Can manage projects", tone: "warn" });
    expect(mailWord({ provider: "google", mail: "draft", mailGranted: true })?.word).toBe("Drafts only");
    expect(mailWord({ provider: "google", mail: "off", mailGranted: true })?.word).toBe("Mail off");
    expect(mailWord({ provider: "microsoft", mail: "send", mailGranted: true })).toEqual({ word: "Can send mail", tone: "warn" });
    expect(mailWord({ provider: "google", mail: "draft", mailGranted: false })?.word).toBe("Mail not granted");
    expect(mailWord({ provider: "dropbox", mail: "off", mailGranted: false })).toBeNull();
    expect(mailWord({ provider: "supabase", mail: "off", mailGranted: false })).toBeNull();
  });
});

describe("dashboard summary and grouping", () => {
  const setups = allServiceSetups({ ...GOOGLE, DROPBOX_CLIENT_ID: "x", DROPBOX_CLIENT_SECRET: "y" });
  const accounts = [
    acct("personal"),
    acct("work", { token: { ok: false, checkedAt: "", error: "invalid_grant" } }),
    acct("files", { provider: "dropbox", mail: "off", mailGranted: false, gmail: false }),
    acct("old", { gmail: false, mailGranted: false, scopes: ["drive"] }),
  ];

  it("counts per service and lists what needs attention", () => {
    const s = dashboardSummary(accounts, setups, ["work: token check failed: invalid_grant", "Something else is wrong."]);
    expect(s.total).toBe(4);
    // Only services that have accounts are counted.
    expect(s.byService.map((b) => [b.id, b.count, b.ready])).toEqual([
      ["google", 3, true],
      ["dropbox", 1, true],
    ]);
    expect(s.healthy).toBe(false);
    expect(s.attention).toEqual([
      "Something else is wrong.",
      "work: needs reconnecting (the stored sign-in no longer works).",
      'old: Gmail not granted; use "Grant mail access" on its card if you want mail.',
    ]);
    // Every OAuth service without its env vars is listed, core and kit alike; token services never are.
    const expected = SERVICES.filter((x) => x.id !== "google" && x.envVars.length > 0 && setups[x.id]?.ready === false).map((x) => x.name);
    expect(expected).toEqual(expect.arrayContaining(["Microsoft OneDrive & Outlook", "Supabase"]));
    expect(s.notSetUp).toEqual(expected);
    for (const x of SERVICES.filter((x) => x.kind === "token")) expect(s.notSetUp).not.toContain(x.name);
    for (const x of SERVICES.filter((x) => x.kind === "redirect" && x.id !== "google")) {
      expect(setups[x.id]?.ready === false).toBe(s.notSetUp.includes(x.name));
      if (!setups[x.id]?.ready) expect(setups[x.id]?.missing).toEqual(x.envVars.map((v) => v.name));
    }
  });

  it("healthy when every account works and Google is set up; Google missing is attention", () => {
    expect(dashboardSummary([acct("personal")], setups).healthy).toBe(true);
    const s = dashboardSummary([], allServiceSetups({}));
    expect(s.healthy).toBe(false);
    expect(s.attention[0]).toMatch(/Google sign-in is not set up: GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET missing/);
  });

  it("token services are always ready; the catalogue groups by category; a service shows its state", () => {
    const setups0 = allServiceSetups({});
    expect(setups0.github).toEqual({ ready: true, missing: [] });
    const cats = servicesByCategory().map((g) => g.category);
    expect(cats).toEqual(SERVICE_CATEGORIES.filter((c) => cats.includes(c)));
    expect(cats).toEqual(expect.arrayContaining(["Files & mail", "Code", "Data"]));
    expect(serviceState(setups0.github, 0).word).toBe("Ready to connect");
    expect(serviceState(setups0.microsoft, 0).word).toBe("Needs setup");
    expect(serviceState(setups0.github, 2)).toEqual({ word: "2 connected", tone: "ok" });
    const gh = SERVICES.find((s) => s.id === "github")!;
    expect(gh).toMatchObject({ kind: "token", startPath: "/connect/service/github", category: "Code" });
    expect(gh.token?.fields.map((f) => [f.name, f.secret])).toEqual([["token", true]]);
  });

  it("kit accounts: read only or read and write, no mail word", () => {
    expect(accessWord({ provider: "github", mode: "read" })).toEqual({ word: "Read only", tone: "neutral" });
    expect(accessWord({ provider: "github", mode: "write" })).toEqual({ word: "Can act directly", tone: "warn" });
    expect(accessWord({ provider: "github", mode: "approve" })).toEqual({ word: "Ask me first", tone: "neutral" });
    expect(mailWord({ provider: "github", mail: "off", mailGranted: false })).toBeNull();
  });

  it("collapses account groups above eight accounts, except groups that need attention", () => {
    const many = [...Array.from({ length: 8 }, (_, i) => acct(`g${i}`)), acct("broken", { provider: "github", token: { ok: false, checkedAt: "", error: "401" } })];
    const g = groupAccounts(many);
    expect(g.map((x) => [x.service.id, x.open, x.attention])).toEqual([
      ["google", false, false],
      ["github", true, true],
    ]);
    expect(groupAccounts(many.slice(0, 8))[0]!.open).toBe(true);
  });

  it("keeps small groups open, and opens the group named by ?open= (a service id or one of its labels)", () => {
    const many = [...Array.from({ length: 8 }, (_, i) => acct(`g${i}`)), acct("code", { provider: "github" })];
    expect(groupAccounts(many).map((x) => [x.service.id, x.open])).toEqual([
      ["google", false],
      ["github", true],
    ]);
    expect(groupAccounts(many, "g3")[0]!.open).toBe(true);
    expect(groupAccounts(many, "google")[0]!.open).toBe(true);
    expect(groupAccounts(many, "code")[0]!.open).toBe(false);
  });

  it("groups accounts by service in menu order, skipping empty services", () => {
    const g = groupAccounts([accounts[2]!, ...accounts.slice(0, 2)]);
    expect(g.map((x) => [x.service.id, x.accounts.map((a) => a.label)])).toEqual([
      ["google", ["personal", "work"]],
      ["dropbox", ["files"]],
    ]);
  });
});
