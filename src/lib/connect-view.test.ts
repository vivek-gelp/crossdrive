import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { AdminView, SignedOutView, type AdminViewProps } from "../../app/connect/view";
import { allServiceSetups } from "./connect-dashboard";
import { SERVICES as KIT_SERVICES } from "./services/index";
import type { AccountStatus } from "./status";

function account(label: string, email: string): AccountStatus {
  return {
    label,
    email,
    provider: "google",
    mode: "write",
    mail: "draft",
    scopes: ["drive", "gmail"],
    connectedAt: "2026-11-12T10:00:00.000Z",
    ageDays: 0,
    token: { ok: true, checkedAt: "2026-11-12T10:00:00.000Z" },
    gmail: true,
    mailGranted: true,
    storage: "memory",
  };
}

const base: AdminViewProps = {
  email: "me@gmail.com",
  csrf: "t",
  accounts: [],
  warnings: [],
  setups: allServiceSetups({ GOOGLE_CLIENT_ID: "123-abc.apps.googleusercontent.com", GOOGLE_CLIENT_SECRET: "GOCSPX-abcdef" }),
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
const text = (html: string) => html.replace(/<[^>]+>/g, "");

const withSupabase = allServiceSetups({
  GOOGLE_CLIENT_ID: "123-abc.apps.googleusercontent.com",
  GOOGLE_CLIENT_SECRET: "GOCSPX-abcdef",
  CROSSDRIVE_SUPABASE_OAUTH_CLIENT_ID: "x",
  CROSSDRIVE_SUPABASE_OAUTH_CLIENT_SECRET: "y",
});

describe("/connect view", () => {
  it("has a Sign out button that posts the CSRF token to /connect/logout", () => {
    const html = render({});
    expect(html).toMatch(/<form[^>]*action="\/connect\/logout" method="post"><input type="hidden" name="csrf" value="[^"]+"\/><button type="submit"[^>]*>Sign out<\/button><\/form>/);
  });

  it("offers a kit service's extra abilities as checkboxes, ticked as stored, and tags the ones that are on", () => {
    const gh: AccountStatus = { ...account("code", ""), provider: "github", mode: "write", mail: "off", mailGranted: false, gmail: false, identity: "octocat", options: ["merge"] };
    const html = render({ accounts: [gh] });
    expect(html).toContain('name="action" value="options"');
    expect(html).toContain('<input type="checkbox" name="option" checked="" value="merge"/>');
    expect(html).toContain('<input type="checkbox" name="option" value="actions"/>');
    expect(text(html)).toContain("Merge and approve pull requests");
    expect(html).toMatch(/class="tag tag-warn">Merge and approve pull requests</);
    const wa: AccountStatus = { ...gh, label: "acme-wa", provider: "whatsapp", options: undefined };
    expect(render({ accounts: [wa] })).not.toContain('value="options"');
  });

  it("links a connected service's catalogue tile to its accounts, and labels group headings as toggles", () => {
    const gh: AccountStatus = { ...account("code", ""), provider: "github", mode: "read", mail: "off", mailGranted: false, gmail: false, identity: "octocat" };
    const html = render({ accounts: [gh] });
    expect(html).toContain('href="/connect?open=github#group-github"');
    expect(text(html)).toContain("Manage the connected account");
    expect(html).toContain('class="group-toggle"');
  });

  it("shows a kit account's owner-only setup facts (the WhatsApp webhook) on its card", () => {
    const wa: AccountStatus = { ...account("acme-wa", ""), provider: "whatsapp", mode: "read", mail: "off", mailGranted: false, gmail: false, identity: "+1 555-010-0001" };
    const html = render({ accounts: [wa], details: { "acme-wa": { title: "Inbox webhook (for the Meta app dashboard)", items: [{ name: "Verify token", value: "cdwa_example" }] } } });
    expect(html).toContain("Inbox webhook (for the Meta app dashboard)");
    expect(html).toContain('<code translate="no">cdwa_example</code>');
    expect(render({ accounts: [wa] })).not.toContain("Inbox webhook");
  });

  it("mail accounts get the sender name and signature forms, filled from the owner's settings; mail off hides them", () => {
    const html = render({ accounts: [account("work", "alex@acme.example")], mailIdentity: { work: { fromName: "Alex Doe", signature: "Alex <b>Acme</b>" } } });
    expect(html).toContain('<input type="hidden" name="action" value="mail-from-name"/>');
    expect(html).toContain('value="Alex Doe"');
    expect(html).toContain('<input type="hidden" name="action" value="mail-signature"/>');
    expect(html).toContain("Alex &lt;b&gt;Acme&lt;/b&gt;</textarea>");
    expect(text(html)).toContain("Leave empty to use the signature set in Gmail.");
    expect(render({ accounts: [{ ...account("work", "alex@acme.example"), mail: "off" }] })).not.toContain("mail-signature");
  });

  it("Supabase: connect form when configured, card with the level switch and organisation, no mail", () => {
    const sb: AccountStatus = { ...account("db-main", ""), provider: "supabase", mode: "read", mail: "off", mailGranted: false, gmail: false, organization: { slug: "acme", name: "Acme" } };
    const html = render({ setups: withSupabase, accounts: [sb] });
    const t = text(html);
    expect(html).toContain('action="/connect/supabase/start"');
    expect(t).toContain("Acme (acme)");
    expect(html).toMatch(/<button type="submit" value="manage" aria-pressed="false" class="seg-btn seg-widen" name="value">/);
    expect(html).toMatch(/<button type="submit" value="read" aria-pressed="true" class="seg-btn seg-on" name="value">/);
    expect(html).toContain("/connect/supabase/start?label=db-main&amp;reconnect=1");
    expect(t).toContain("No level can delete a project");
    expect(html).not.toContain('legend>Mail<');
    expect(render({}).includes('action="/connect/supabase/start"')).toBe(false);
  });

  it("services without env vars show Needs setup with the variable names and a guide link, not a button", () => {
    const html = render({});
    const t = text(html);
    expect(t).toContain("Needs setup");
    expect(t).toContain("MS_CLIENT_ID");
    expect(t).toContain("DROPBOX_CLIENT_SECRET");
    expect(t).toContain("CROSSDRIVE_SUPABASE_OAUTH_CLIENT_ID");
    expect(html).toContain("docs/providers.md");
    expect(html).toContain("docs/setup-supabase-orgs.md");
    expect(html).not.toContain('action="/connect/microsoft/start"');
    expect(html).not.toContain('action="/connect/dropbox/start"');
    expect(t.match(/Beta/g)?.length).toBe(4 + KIT_SERVICES.filter((s) => s.beta).length);
  });

  it("services without write tools show no level switch, and OAuth services list their missing variables on the card", () => {
    const readOnly = KIT_SERVICES.filter((d) => !d.tools.some((t) => t.level === "write"));
    expect(readOnly.map((d) => d.id)).toEqual(expect.arrayContaining(["stripe"]));
    const accts = readOnly.map((d, i): AccountStatus => ({ ...account(`ro-${i}`, ""), provider: d.id as AccountStatus["provider"], mode: "read", mail: "off", gmail: false, mailGranted: false }));
    const html = render({ accounts: accts });
    for (const a of accts) {
      const card = html.slice(html.indexOf(`id="account-${a.label}"`), html.indexOf("</article>", html.indexOf(`id="account-${a.label}"`)));
      expect(card).toContain("Level: read only");
      expect(card).not.toContain('value="write"');
    }
    const empty = render({});
    for (const d of KIT_SERVICES.filter((x) => x.auth.kind === "oauth")) {
      const card = empty.slice(empty.indexOf(`id="service-${d.id}"`), empty.indexOf("</article>", empty.indexOf(`id="service-${d.id}"`)));
      expect(card).toContain("Needs setup");
      expect(card).toContain(`CROSSDRIVE_${(d.auth as { env: { clientId: string } }).env.clientId}`);
      expect(card).not.toContain("Connect…</summary>");
    }
  });

  it("token services: a password form posting to the generic route, with steps and minimal permissions", () => {
    const html = render({});
    expect(html).toContain('action="/connect/service/github"');
    const input = /<input id="connect-github-token"[^>]*>/.exec(html)?.[0] ?? "";
    expect(input).toContain('type="password"');
    expect(input).toMatch(/autocomplete="off"/i);
    const t = text(html);
    expect(t).toContain("Where do I get this?");
    expect(t).toContain("Contents: Read");
    expect(t).toContain("Stored encrypted on this server only");
    expect(t).toContain("Ready to connect");
    expect(html.indexOf('id="cat-Code"')).toBeGreaterThan(html.indexOf('id="cat-Files-mail"'));
  });

  it("Hostinger Mail: a token form posting to its own route, the token as a password field, the mailbox optional", () => {
    const html = render({});
    expect(html).toContain('action="/connect/hostinger"');
    const token = /<input id="connect-hostinger-apiToken"[^>]*>/.exec(html)?.[0] ?? "";
    expect(token).toContain('type="password"');
    expect(token).toMatch(/autocomplete="off"/i);
    expect(token).toContain("required");
    const mailbox = /<input id="connect-hostinger-mailbox"[^>]*>/.exec(html)?.[0] ?? "";
    expect(mailbox).toContain('type="email"');
    expect(mailbox).not.toContain("required");
    const t = text(html);
    expect(t).toContain("Hostinger Mail");
    expect(t).toContain("Agentic Mail");
    expect(html).not.toMatch(/name="apiToken"[^>]*value="[^"]/);
  });

  it("Hostinger account card: mail switch and mailbox level, token replacement without the mailbox field, no files", () => {
    const hm: AccountStatus = { ...account("hello", "hello@megagrid.example"), provider: "hostinger", mode: "write", mail: "draft", scopes: ["mail"], gmail: false, mailGranted: true };
    const html = render({ accounts: [hm] });
    const t = text(html);
    expect(t).toContain("hello@megagrid.example");
    expect(t).toContain("Drafts only");
    expect(html).toMatch(/class="seg-btn seg-widen" name="value">Can send/);
    expect(t).toContain("Replace token for hello");
    const card = html.slice(html.indexOf('id="account-hello"'));
    const replace = card.slice(card.indexOf("Replace token"), card.indexOf("Disconnect"));
    expect(replace).toContain('action="/connect/hostinger"');
    expect(replace).toContain('name="reconnect" value="1"');
    expect(replace).toContain('name="apiToken"');
    expect(replace).not.toContain('name="mailbox"');
    expect(text(replace)).toContain("The mailbox and its settings stay as they are.");
    expect(t).not.toContain("Grant mail access");
    expect(t).toContain("Hostinger Mail 1");
  });

  it("kit account card: identity, level switch, token replacement form, no mail", () => {
    const gh: AccountStatus = { ...account("code", "octocat"), provider: "github", mode: "read", mail: "off", mailGranted: false, gmail: false, identity: "octocat", detail: "Octo Cat" };
    const html = render({ accounts: [gh] });
    const t = text(html);
    expect(t).toContain("octocat (Octo Cat)");
    expect(html).toMatch(/class="seg-btn seg-widen" name="value">Ask me first/);
    expect(html).toMatch(/class="seg-btn seg-widen" name="value">Can act directly/);
    expect(t).toContain("Replace token for code");
    expect(html).toContain('name="reconnect" value="1"');
    expect(html).not.toContain("legend>Mail<");
    expect(t).toContain("GitHub 1");
  });

  it("kit card: three levels; a publishing service recommends Ask me first and warns at Can act directly", () => {
    const tgAcct: AccountStatus = { ...account("news", "@bot"), provider: "telegram", mode: "write", mail: "off", mailGranted: false, gmail: false, identity: "@bot" };
    const html = render({ accounts: [tgAcct] });
    const t = text(html);
    expect(html).toMatch(/value="approve" aria-pressed="false" class="seg-btn seg-widen" name="value">Ask me first<span class="seg-tag">recommended<\/span>/);
    expect(html).toMatch(/value="write" aria-pressed="true" class="seg-btn seg-on"/);
    expect(t).toContain("go out without you seeing them first");
    const ask = text(render({ accounts: [{ ...tgAcct, mode: "approve" }] }));
    expect(ask).toContain("Ask me first: The AI prepares");
    expect(ask).toContain("expire after 7 days");
    const gh = render({ accounts: [{ ...tgAcct, label: "code", provider: "github", mode: "read" }] });
    expect(gh).not.toContain("recommended</span>");
  });

  it("overview: the waiting tile links to /outbox when something waits or an account asks first", () => {
    expect(render({ waiting: 0 })).not.toContain('href="/outbox"');
    const html = render({ waiting: 3 });
    expect(html).toContain('class="tile tile-link tile-wait" href="/outbox"');
    expect(text(html)).toContain("3 items are waiting for your approval.");
    const tgAcct: AccountStatus = { ...account("news", "@bot"), provider: "telegram", mode: "approve", mail: "off", mailGranted: false, gmail: false };
    expect(text(render({ waiting: 0, accounts: [tgAcct] }))).toContain("Nothing to approve.");
  });

  it("signed out: explains the two steps", () => {
    const html = renderToStaticMarkup(createElement(SignedOutView, { error: null, googleProblem: null }));
    expect(text(html)).toContain("Sign in to manage this instance.");
    expect(text(html)).toContain("Then connect each cloud account under a label.");
  });

  it("nothing connected: says so, pre-fills the admin's account, one primary button", () => {
    const html = render({});
    const t = text(html);
    expect(t).toContain("is not connected yet");
    expect(t).toContain("Connect your first account");
    expect(t).toContain("Nothing is connected yet");
    expect(html.match(/btn-primary/g)).toHaveLength(1);
    expect(html).toContain('value="personal"');
    expect(html).toContain('value="me@gmail.com"');
    expect(html).not.toContain("Disconnect everything");
  });

  it("overview: counts per service, health, storage with its consequence, version", () => {
    const html = render({
      accounts: [account("work", "w@example.com"), { ...account("old", "o@example.com"), token: { ok: false, checkedAt: "", error: "invalid_grant" } }],
      storage: "blob",
    });
    const t = text(html);
    expect(t).toMatch(/Connected accounts2/);
    expect(t).toContain("Google Drive &amp; Gmail 2");
    expect(t).toContain("1 thing needs attention");
    expect(t).toContain("old: needs reconnecting");
    expect(t).toContain("Vercel Blob");
    expect(t).toContain("free tier has a monthly limit; see setup");
    expect(t).toContain("v1.2.0");
    expect(t).toContain("Needs reconnecting");
    expect(t).toContain("invalid_grant");
    expect(text(render({ storage: "memory" }))).toContain("Data is lost on restart");
    expect(text(render({ accounts: [account("me", "me@gmail.com")] }))).toContain("Everything works");
  });

  it("account card: plain words, mail and files switches, widening options marked, disconnect behind details", () => {
    const html = render({ accounts: [account("work", "w@example.com")] });
    const t = text(html);
    expect(t).toContain("Working");
    expect(t).toContain("Read and edit");
    expect(t).toContain("Drafts only");
    expect(html).toMatch(/class="seg-btn seg-widen" name="value">Can send/);
    expect(t).toContain("(gives more access)");
    expect(html).toContain('name="csrf" value="t"');
    expect(html).toMatch(/<details class="danger"><summary class="btn btn-danger">Disconnect…<\/summary>/);
    expect(html).not.toMatch(/confirm\(|alert\(|<script/);
    const noMail = text(render({ accounts: [{ ...account("old", "o@example.com"), gmail: false, mailGranted: false }] }));
    expect(noMail).toContain("Mail not granted");
    expect(noMail).toContain("Grant mail access");
  });

  it("add form comes before the account list; kill switch last; accounts grouped by service", () => {
    const html = render({ accounts: [account("work", "w@example.com"), { ...account("box", "b@example.com"), provider: "dropbox", mailGranted: false, gmail: false }] });
    const add = html.indexOf('id="add"');
    const list = html.indexOf('id="accounts"');
    const kill = html.indexOf("Disconnect everything");
    expect(add).toBeGreaterThan(-1);
    expect(add).toBeLessThan(list);
    expect(list).toBeLessThan(kill);
    expect(html.indexOf('id="group-google"')).toBeLessThan(html.indexOf('id="group-dropbox"'));
    // admin not connected while others are: a one-click connect with a de-duplicated label suggestion
    expect(text(html)).toContain("Connect me@gmail.com as");
    expect(html).toContain('name="email" value="me@gmail.com"');
    // suggestions skip labels in use
    expect(html).not.toMatch(/class="chip"[^>]*>work</);
  });

  it("label inputs carry the label rule as pattern and in words", () => {
    const html = render({});
    expect(html).toContain('pattern="[a-z][a-z0-9\\-]{0,23}"');
    expect(text(html)).toContain("Lower-case letters, digits and hyphens, starting with a letter; up to 24 characters.");
  });

  it("no notice once the admin's own account is connected", () => {
    const html = render({ accounts: [account("personal", "Me@Gmail.com")] });
    expect(text(html)).not.toContain("is not connected yet");
  });

  it("success and error banners, escaped", () => {
    const ok = render({ accounts: [account("work", "w@example.com")], connected: "work" });
    expect(text(ok)).toContain("Connected w@example.com as work: read + write, mail drafts only.");
    expect(ok).toContain("https://x.example/api/mcp");
    const bad = render({ error: "<script>x</script> Google consent failed: access_denied" });
    expect(bad).not.toContain("<script>");
    const denied = render({ error: "Google consent failed: access_denied" });
    expect(text(denied)).toContain("cancelled or declined");
  });

  it("Notion: the token form always works; Sign in with Notion is offered first once its client id and secret are set", () => {
    const off = render({});
    const card = (html: string) => html.slice(html.indexOf('id="service-notion"'), html.indexOf("</article>", html.indexOf('id="service-notion"')));
    const offCard = card(off);
    expect(offCard).toContain('action="/connect/service/notion"');
    expect(text(offCard)).toContain("Integration secret or personal access token");
    expect(text(offCard)).toContain("Sign in with Notion (not set up on this server)");
    expect(offCard).toContain("<code>CROSSDRIVE_NOTION_CLIENT_ID</code>");
    expect(offCard).not.toContain('action="/connect/service/notion/start"');
    expect(text(offCard)).toContain("Ready to connect");

    const on = render({ setups: allServiceSetups({ GOOGLE_CLIENT_ID: "123-abc.apps.googleusercontent.com", GOOGLE_CLIENT_SECRET: "GOCSPX-abcdef", VAULT_NOTION_CLIENT_ID: "x", VAULT_NOTION_CLIENT_SECRET: "y" }) });
    const onCard = card(on);
    expect(onCard).toContain('action="/connect/service/notion/start"');
    expect(onCard.indexOf('action="/connect/service/notion/start"')).toBeLessThan(onCard.indexOf('action="/connect/service/notion"'));
    expect(text(onCard)).toContain("Sign in with Notion (any workspace you belong to)");
    expect(text(onCard)).toContain("Or paste an integration secret or personal access token");
    expect(text(onCard)).not.toContain("not set up on this server");
  });

  it("Notion account cards say how each label was connected and offer the other way", () => {
    const ws = (label: string, connectedWith: "sign-in" | "token", detail: string): AccountStatus => ({ ...account(label, "Crossdrive"), provider: "notion", mode: "read", mail: "off", mailGranted: false, gmail: false, identity: "Crossdrive", detail, connectedWith });
    const setups = allServiceSetups({ GOOGLE_CLIENT_ID: "123-abc.apps.googleusercontent.com", GOOGLE_CLIENT_SECRET: "GOCSPX-abcdef", VAULT_NOTION_CLIENT_ID: "x", VAULT_NOTION_CLIENT_SECRET: "y" });
    const html = render({ accounts: [ws("client-co", "sign-in", "Client Co"), ws("work", "token", "Acme HQ")], setups });
    const t = text(html);
    expect(t).toContain("Crossdrive (Client Co)");
    expect(t).toContain("Crossdrive (Acme HQ)");
    expect(t).toContain("Signed in with Notion");
    expect(t).toContain("Connected with a pasted secret or token");
    expect(html).toContain('href="/connect/service/notion/start?label=client-co&amp;reconnect=1"');
    expect(t).toContain("Use a token instead…");
    expect(t).toContain("Replace token for work");
    expect(html).toContain('href="/connect/service/notion/start?label=work&amp;reconnect=1"');
    expect(t).toContain("Sign in with Notion instead");
    const noSignIn = render({ accounts: [ws("work", "token", "Acme HQ")] });
    expect(text(noSignIn)).not.toContain("Sign in with Notion instead");
  });

  it("Notion: each form field has its own id, a personal access token says what it reaches, and Reconnect needs the sign-in set up", () => {
    const setups = allServiceSetups({ GOOGLE_CLIENT_ID: "123-abc.apps.googleusercontent.com", GOOGLE_CLIENT_SECRET: "GOCSPX-abcdef", VAULT_NOTION_CLIENT_ID: "x", VAULT_NOTION_CLIENT_SECRET: "y" });
    const on = render({ setups });
    const ids = [...on.matchAll(/ id="([^"]+)"/g)].map((m) => m[1]);
    expect(ids.filter((id, i) => ids.indexOf(id) !== i)).toEqual([]);
    expect(on).toContain('id="connect-notion-signin-label"');
    const pat: AccountStatus = { ...account("client-pat", "Alice Example"), provider: "notion", mode: "read", mail: "off", mailGranted: false, gmail: false, identity: "Alice Example", connectedWith: "personal" };
    expect(text(render({ accounts: [pat], setups }))).toContain("Personal access token: sees everything you can see in this workspace and acts as you");
    const signedIn: AccountStatus = { ...pat, label: "client-co", identity: "Crossdrive", detail: "Client Co", connectedWith: "sign-in" };
    const off = render({ accounts: [signedIn] });
    expect(off).not.toContain("/connect/service/notion/start?label=client-co");
    expect(text(off)).toContain("Use a token instead…");
  });
});
