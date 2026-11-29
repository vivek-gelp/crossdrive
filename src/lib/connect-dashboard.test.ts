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
  serviceSetup,
} from "./connect-dashboard";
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
  it("has one entry per provider, Google first and not beta, the others beta", () => {
    expect(SERVICES.map((s) => s.id)).toEqual(["google", "microsoft", "dropbox", "supabase"]);
    expect(SERVICES.filter((s) => s.beta).map((s) => s.id)).toEqual(["microsoft", "dropbox", "supabase"]);
    for (const s of SERVICES) expect(s.guide).toMatch(/^https:\/\/github\.com\/.+\/docs\/[a-z-]+\.md$/);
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
    expect(s.byService.map((b) => [b.id, b.count, b.ready])).toEqual([
      ["google", 3, true],
      ["microsoft", 0, false],
      ["dropbox", 1, true],
      ["supabase", 0, false],
    ]);
    expect(s.healthy).toBe(false);
    expect(s.attention).toEqual([
      "Something else is wrong.",
      "work: needs reconnecting (the stored sign-in no longer works).",
      'old: Gmail not granted; use "Grant mail access" on its card if you want mail.',
    ]);
    expect(s.notSetUp).toEqual(["Microsoft OneDrive & Outlook", "Supabase"]);
  });

  it("healthy when every account works and Google is set up; Google missing is attention", () => {
    expect(dashboardSummary([acct("personal")], setups).healthy).toBe(true);
    const s = dashboardSummary([], allServiceSetups({}));
    expect(s.healthy).toBe(false);
    expect(s.attention[0]).toMatch(/Google sign-in is not set up: GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET missing/);
  });

  it("groups accounts by service in menu order, skipping empty services", () => {
    const g = groupAccounts([accounts[2]!, ...accounts.slice(0, 2)]);
    expect(g.map((x) => [x.service.id, x.accounts.map((a) => a.label)])).toEqual([
      ["google", ["personal", "work"]],
      ["dropbox", ["files"]],
    ]);
  });
});
