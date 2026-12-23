import type { ReactElement } from "react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { jwtEnv } from "./config";
import { ADMIN_COOKIE } from "./http";
import { issueAdminSession, issueUnsubToken } from "./jwt";
import { CONSENT_TEXT, CONSENT_VERSION, consentText, countSignups, csvCell, DAILY_CAP, emailHash, IP_LIMIT_PER_HOUR, listSignups, normalizeEmail, ROW_PREFIX } from "./signup";
import { setStore, type TextStore } from "./store";
import { memoryStore } from "./testing/fakeDrive";

const jar = new Map<string, string>();
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ host: "crossdrive.test" }),
  cookies: async () => ({ get: (name: string) => (jar.has(name) ? { name, value: jar.get(name)! } : undefined) }),
}));
vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
}));

const signupRoute = await import("../../app/api/signup/route");
const unsubRoute = await import("../../app/unsubscribe/route");
const exportRoute = await import("../../app/signups/export/route");
const { default: SignupsPage } = await import("../../app/signups/page");
const { default: Home } = await import("../../app/page");
const { NewsSignupForm } = await import("../../app/news-signup");

const BASE = "http://crossdrive.test";
let store: TextStore;

/** A persistent-looking store: sign-up refuses the in-memory kind. */
const persistentStore = (): TextStore => ({ ...memoryStore(), kind: "supabase" });

beforeEach(() => {
  process.env.VAULT_JWT_SECRET = Buffer.alloc(32, 9).toString("base64");
  process.env.VAULT_ENC_KEY = Buffer.alloc(32, 3).toString("base64");
  process.env.VAULT_BASE_URL = BASE;
  process.env.VAULT_SIGNUP = "on";
  process.env.VAULT_ALLOWED_EMAILS = "owner@example.com";
  jar.clear();
  store = persistentStore();
  setStore(store);
});
afterEach(() => {
  delete process.env.VAULT_SIGNUP;
  delete process.env.VAULT_ALLOWED_EMAILS;
  setStore(undefined);
});

function signup(form: Record<string, string>, headers: Record<string, string> = {}) {
  return signupRoute.POST(
    new Request(`${BASE}/api/signup`, {
      method: "POST",
      headers: { origin: BASE, "content-type": "application/x-www-form-urlencoded", "x-forwarded-for": "203.0.113.7", ...headers },
      body: new URLSearchParams(form).toString(),
    }),
  );
}

const good = (email = "Ada@Example.com") => ({ email, consent: "yes", website: "" });
const outcome = (res: Response) => res.headers.get("location");

async function rows() {
  return listSignups(store);
}

async function signIn() {
  jar.set(ADMIN_COOKIE, await issueAdminSession(jwtEnv(), { email: "owner@example.com" }));
}

describe("sign-up is off by default", () => {
  it("answers 404 on every route and shows no form", async () => {
    delete process.env.VAULT_SIGNUP;
    expect((await signup(good())).status).toBe(404);
    const t = await issueUnsubToken(jwtEnv(), "x");
    expect((await unsubRoute.GET(new Request(`${BASE}/unsubscribe?t=${t}`))).status).toBe(404);
    expect((await unsubRoute.POST(new Request(`${BASE}/unsubscribe?t=${t}`, { method: "POST", body: "List-Unsubscribe=One-Click" }))).status).toBe(404);
    await signIn();
    expect((await exportRoute.GET()).status).toBe(404);
    await expect(SignupsPage()).rejects.toThrow("NEXT_NOT_FOUND");
    const html = renderToStaticMarkup(await Home({}));
    expect(html).not.toContain('id="news"');
    expect(html).not.toContain("/api/signup");
    expect(await rows()).toEqual([]);
  });
});

describe("POST /api/signup", () => {
  it("stores an encrypted row and redirects with ok", async () => {
    const res = await signup({ ...good(), source: "Newsletter" });
    expect(res.status).toBe(303);
    expect(outcome(res)).toBe(`${BASE}/?signup=ok#news`);
    const all = await rows();
    expect(all).toHaveLength(1);
    expect(all[0]?.row).toMatchObject({ email: "ada@example.com", consentVersion: expect.any(String), source: "newsletter" });
    const paths = await store.listPaths(ROW_PREFIX);
    expect(paths).toEqual([`${ROW_PREFIX}${emailHash("ada@example.com")}`]);
    for (const p of await store.listPaths("")) {
      const raw = (await store.read(p)) ?? "";
      expect(raw.toLowerCase(), p).not.toContain("ada@example.com");
      expect(raw, p).not.toContain("203.0.113.7");
      expect(p).not.toContain("203.0.113.7");
    }
  });

  it("stores the Crossdrive-only wording when the operator has not named themselves", async () => {
    delete process.env.VAULT_OPERATOR;
    delete process.env.CROSSDRIVE_OPERATOR;
    expect(consentText()).toBe(CONSENT_TEXT);
    await signup(good());
    expect((await rows())[0]?.row).toMatchObject({ consentText: CONSENT_TEXT, consentVersion: CONSENT_VERSION });
  });

  it("names the operator's other tools in the box and the stored consent when CROSSDRIVE_OPERATOR is set", async () => {
    process.env.CROSSDRIVE_OPERATOR = "Example Studio";
    try {
      const text = consentText();
      expect(text).toContain("invitations to try other tools from Example Studio");
      expect(text).toContain("Unsubscribe any time.");
      await signup(good());
      expect((await rows())[0]?.row).toMatchObject({ consentText: text, consentVersion: CONSENT_VERSION });
      const html = renderToStaticMarkup(createElement(NewsSignupForm, { status: null, source: null, ready: true }));
      expect(html).toContain("other tools from Example Studio");
    } finally {
      delete process.env.CROSSDRIVE_OPERATOR;
    }
  });

  it("refuses another origin, a missing origin and cross-site fetches", async () => {
    expect((await signup(good(), { origin: "https://evil.example" })).status).toBe(403);
    expect((await signup(good(), { origin: "" })).status).toBe(403);
    expect((await signup(good(), { "sec-fetch-site": "cross-site" })).status).toBe(403);
    expect(await rows()).toEqual([]);
  });

  it("accepts the public site's origin and answers back to it, never to another origin", async () => {
    process.env.VAULT_PUBLIC_SITE = "https://site.crossdrive.test";
    try {
      const res = await signup(good(), { origin: "https://site.crossdrive.test" });
      expect(res.status).toBe(303);
      expect(outcome(res)).toBe("https://site.crossdrive.test/?signup=ok#news");
      expect(outcome(await signup(good("bob@example.com")))).toBe(`${BASE}/?signup=ok#news`);
      expect((await signup(good("eve@example.com"), { origin: "https://evil.example" })).status).toBe(403);
      expect((await signup(good("eve@example.com"), { origin: "http://site.crossdrive.test" })).status).toBe(403);
      expect((await rows()).map((r) => r.row.email).sort()).toEqual(["ada@example.com", "bob@example.com"]);
    } finally {
      delete process.env.VAULT_PUBLIC_SITE;
    }
    expect((await signup(good("late@example.com"), { origin: "https://site.crossdrive.test" })).status).toBe(403);
  });

  it("pretends success for a filled honeypot and stores nothing", async () => {
    const res = await signup({ ...good(), website: "http://spam.example" });
    expect(outcome(res)).toBe(`${BASE}/?signup=ok#news`);
    expect(await rows()).toEqual([]);
  });

  it("needs consent and a valid address", async () => {
    expect(outcome(await signup({ email: "ada@example.com" }))).toBe(`${BASE}/?signup=invalid#news`);
    for (const bad of ["not-an-email", "a@b", "x\r\nBcc: y@example.com", `${"a".repeat(250)}@example.com`, "a..b@example.com"]) {
      expect(outcome(await signup(good(bad), { "x-forwarded-for": `198.51.100.${bad.length % 200}` })), bad).toBe(`${BASE}/?signup=invalid#news`);
    }
    expect(await rows()).toEqual([]);
  });

  it("limits attempts per client address per hour", async () => {
    for (let i = 0; i < IP_LIMIT_PER_HOUR; i++) expect(outcome(await signup(good(`p${i}@example.com`)))).toBe(`${BASE}/?signup=ok#news`);
    expect(outcome(await signup(good("late@example.com")))).toBe(`${BASE}/?signup=limited#news`);
    expect(outcome(await signup(good("other@example.com"), { "x-forwarded-for": "198.51.100.1" }))).toBe(`${BASE}/?signup=ok#news`);
    expect(await rows()).toHaveLength(IP_LIMIT_PER_HOUR + 1);
  });

  it("stops at the daily cap", async () => {
    await store.write(`signup-cap/${new Date().toISOString().slice(0, 10)}`, JSON.stringify({ n: DAILY_CAP }));
    expect(outcome(await signup(good()))).toBe(`${BASE}/?signup=limited#news`);
    expect(await rows()).toEqual([]);
  });

  it("answers the same for an address already on the list and keeps one row", async () => {
    const first = await signup(good());
    const second = await signup(good(" ADA@example.com "), { "x-forwarded-for": "198.51.100.2" });
    expect(outcome(second)).toBe(outcome(first));
    expect(await rows()).toHaveLength(1);
  });

  it("refuses the in-memory store", async () => {
    setStore(memoryStore());
    expect(outcome(await signup(good()))).toBe(`${BASE}/?signup=unavailable#news`);
  });
});

describe("/unsubscribe", () => {
  async function tokenFor(email: string) {
    await signup(good(email), { "x-forwarded-for": `192.0.2.${email.length}` });
    return issueUnsubToken(jwtEnv(), emailHash(normalizeEmail(email)!));
  }

  it("GET shows a confirm form and changes nothing", async () => {
    const t = await tokenFor("ada@example.com");
    const res = await unsubRoute.GET(new Request(`${BASE}/unsubscribe?t=${t}`));
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('method="post"');
    expect(countSignups(await rows())).toMatchObject({ active: 1, unsubscribed: 0 });
  });

  it("POST with the confirm button unsubscribes, drops the address and is idempotent", async () => {
    const t = await tokenFor("ada@example.com");
    const post = () => unsubRoute.POST(new Request(`${BASE}/unsubscribe?t=${t}`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "confirm=yes" }));
    expect((await post()).status).toBe(200);
    expect((await post()).status).toBe(200);
    const all = await rows();
    expect(all).toHaveLength(1);
    expect(all[0]?.row.unsubscribedAt).toBeTruthy();
    expect(all[0]?.row.email).toBeUndefined();
  });

  it("supports RFC 8058 one-click", async () => {
    const t = await tokenFor("ada@example.com");
    const res = await unsubRoute.POST(new Request(`${BASE}/unsubscribe?t=${t}`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "List-Unsubscribe=One-Click" }));
    expect(res.status).toBe(200);
    expect(countSignups(await rows())).toMatchObject({ active: 0, unsubscribed: 1 });
  });

  it("refuses a bad token, another kind of token and a POST without confirmation", async () => {
    const t = await tokenFor("ada@example.com");
    const admin = await issueAdminSession(jwtEnv(), { email: "owner@example.com" });
    expect((await unsubRoute.GET(new Request(`${BASE}/unsubscribe?t=nope`))).status).toBe(400);
    expect((await unsubRoute.POST(new Request(`${BASE}/unsubscribe?t=${admin}`, { method: "POST", body: "confirm=yes" }))).status).toBe(400);
    expect((await unsubRoute.POST(new Request(`${BASE}/unsubscribe?t=${t}`, { method: "POST", body: "" }))).status).toBe(400);
    expect(countSignups(await rows())).toMatchObject({ active: 1 });
  });

  it("re-subscribing after unsubscribe needs fresh consent", async () => {
    const t = await tokenFor("ada@example.com");
    await unsubRoute.POST(new Request(`${BASE}/unsubscribe?t=${t}`, { method: "POST", body: "List-Unsubscribe=One-Click" }));
    await signup({ email: "ada@example.com" }, { "x-forwarded-for": "192.0.2.200" });
    expect(countSignups(await rows())).toMatchObject({ active: 0, unsubscribed: 1 });
    await signup(good("ada@example.com"), { "x-forwarded-for": "192.0.2.201" });
    const all = await rows();
    expect(countSignups(all)).toMatchObject({ active: 1, unsubscribed: 0 });
    expect(all[0]?.row.email).toBe("ada@example.com");
  });
});

describe("/signups and the export", () => {
  it("requires the owner session", async () => {
    await signup(good());
    expect((await exportRoute.GET()).status).toBe(401);
    const html = renderToStaticMarkup((await SignupsPage()) as ReactElement);
    expect(html).toContain("/connect/login?next=/signups");
    expect(html).not.toContain("ada@example.com");
  });

  it("shows counts and exports active rows as CSV with formula cells neutralised", async () => {
    await signup(good("+cmd@example.com"));
    await signup(good("bob@example.com"));
    await signup(good("gone@example.com"));
    await unsubRoute.POST(new Request(`${BASE}/unsubscribe?t=${await issueUnsubToken(jwtEnv(), emailHash("gone@example.com"))}`, { method: "POST", body: "List-Unsubscribe=One-Click" }));
    await signIn();
    const html = renderToStaticMarkup((await SignupsPage()) as ReactElement);
    expect(html).toContain("/signups/export");
    expect(html).not.toContain("bob@example.com");
    const res = await exportRoute.GET();
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toMatch(/^attachment; filename="crossdrive-signups-/);
    const lines = (await res.text()).trim().split("\r\n");
    expect(lines[0]).toBe("email,createdAt,source,unsubscribeUrl,consentVersion");
    expect(lines[1]!.endsWith(`,${CONSENT_VERSION}`)).toBe(true);
    expect(lines).toHaveLength(3);
    expect(lines.some((l) => l.startsWith("'+cmd@example.com,"))).toBe(true);
    expect(lines.join("\n")).not.toContain("gone@example.com");
    const url = lines.find((l) => l.startsWith("bob@"))!.split(",")[3]!;
    expect(url.startsWith(`${BASE}/unsubscribe?t=`)).toBe(true);
    const unsub = await unsubRoute.POST(new Request(url, { method: "POST", body: "List-Unsubscribe=One-Click" }));
    expect(unsub.status).toBe(200);
    expect(countSignups(await rows())).toMatchObject({ active: 1, unsubscribed: 2 });
  });

  it("csvCell quotes formulas and separators", () => {
    for (const c of ["=1+1", "+a", "-a", "@a", "\tx"]) expect(csvCell(c).startsWith("'") || csvCell(c).startsWith(`"'`)).toBe(true);
    expect(csvCell('a,"b"')).toBe('"a,""b"""');
    expect(csvCell("plain")).toBe("plain");
  });
});

describe("home page form", () => {
  it("has the required, unchecked consent box, a hidden honeypot and fixed messages only", () => {
    const html = renderToStaticMarkup(createElement(NewsSignupForm, { status: "invalid", source: "newsletter", ready: true }));
    expect(html).toContain('id="news"');
    expect(html).toContain('action="/api/signup"');
    expect(html).toMatch(/<input[^>]*type="email"[^>]*required=""[^>]*maxLength="254"[^>]*autoComplete="email"/);
    expect(html).toContain('<input type="checkbox" required="" name="consent" value="yes"/>');
    expect(html).not.toContain("checked");
    expect(html).toContain('name="website"');
    expect(html).toContain('href="/privacy#news"');
    expect(html).toContain('name="source" value="newsletter"');
    expect(html).toContain("Enter a valid email address");
  });

  it("says unavailable instead of showing the form on a non-persistent store", () => {
    const html = renderToStaticMarkup(createElement(NewsSignupForm, { status: null, source: null, ready: false }));
    expect(html).not.toContain("<form");
    expect(html).toContain("unavailable");
  });
});
