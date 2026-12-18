import Link from "next/link";
import { headers } from "next/headers";
import { dropboxConfigured, env, microsoftConfigured, resolveBaseUrl, supabaseOrgsConfigured, VERSION } from "@/lib/config";
import { googleRedirectUris, setupChecks, type SetupCheck } from "@/lib/setup";
import { BLOB_HOBBY_LIMITS, MOVE_TO_SUPABASE, STORE_COSTS, storageInfo, SUPABASE_STORE_GUIDE } from "@/lib/storage-info";
import { SCHEDULING_GUIDE, scheduleGraceMs, schedulerHealth, type SchedulerHealth } from "@/lib/services/schedule";
import { getStore, loadAccounts } from "@/lib/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const fmt = (n: number) => n.toLocaleString("en-US");

function CheckRow({ c }: { c: SetupCheck }) {
  const optional = c.ok === null && c.detail?.startsWith("Optional");
  const [word, tone, mark] =
    c.ok === true ? ["Pass", "ok", "✓"] : c.ok === false ? ["Fail", "err", "✕"] : optional ? ["Optional, not set", "neutral", "–"] : ["Check by hand", "neutral", "•"];
  return (
    <li>
      <span className={`status status-${tone}`}>
        <span className="status-mark" aria-hidden="true">
          {mark}
        </span>
        {word}
      </span>
      <span>
        <span className="check-title">{c.title}</span>
        {c.detail && <span className="check-detail">{c.detail}</span>}
      </span>
    </li>
  );
}

function SchedulingSection({ h, base }: { h: SchedulerHealth | null; base: string }) {
  const [word, tone, mark] =
    h === null ? ["Cannot be checked", "neutral", "•"] : h.state === "off" ? ["Off", "neutral", "–"] : h.state === "stalled" ? ["Stalled", "err", "✕"] : ["On", "ok", "✓"];
  const ago = h?.lastTickAt ? Math.max(0, Math.round((Date.now() - Date.parse(h.lastTickAt)) / 60_000)) : null;
  return (
    <section className="stack" id="scheduling" aria-labelledby="scheduling-h">
      <h2 id="scheduling-h" className="section-head">
        Scheduled sending
      </h2>
      <div className="card stack">
        <p>
          <span className={`status status-${tone}`}>
            <span className="status-mark" aria-hidden="true">
              {mark}
            </span>
            {word}
          </span>
        </p>
        {h?.state === "off" && <p>{h.reason}</p>}
        {h && h.state !== "off" && (
          <p>
            {ago === null ? "The timer has not called the dispatcher yet." : `Last tick ${ago < 1 ? "less than a minute" : `${ago} min`} ago.`} {h.scheduled} scheduled
            {h.missed ? `, ${h.missed} missed` : ""}.{" "}
            {h.state === "stalled" ? "Items are scheduled but nothing has called the dispatcher for 20 minutes or more: check the timer." : ""}
          </p>
        )}
        <p className="muted">
          Approve now, post at a set time. A timer outside Vercel calls <code>{base}/api/cron/dispatch</code> every 5 minutes with the header{" "}
          <code>Authorization: Bearer $CRON_SECRET</code>; posts go out on the first tick at or after their time (up to about 5 minutes late). Items more than{" "}
          {Math.round(scheduleGraceMs() / 360_000) / 10} hours late are not sent (missed). Needs <code>CRON_SECRET</code> and the Supabase store. Recipes for n8n, Supabase pg_cron and crontab:{" "}
          <a href={SCHEDULING_GUIDE}>docs/scheduling.md</a>.
        </p>
      </div>
    </section>
  );
}

/** First-run doctor. Public: shows pass/fail and counts only, never env values, labels or e-mails. */
export default async function SetupPage() {
  const h = await headers();
  const host = h.get("x-forwarded-host") ?? h.get("host") ?? "localhost:3000";
  const proto = h.get("x-forwarded-proto") ?? (host.startsWith("localhost") ? "http" : "https");
  const requestOrigin = `${proto}://${host}`;
  let accounts: number | null = null;
  try {
    accounts = env("ENC_KEY") ? (await loadAccounts()).length : 0;
  } catch {
    accounts = null;
  }
  const checks = setupChecks({ env: process.env, requestOrigin, accounts });
  let scheduler: SchedulerHealth | null = null;
  try {
    scheduler = env("ENC_KEY") ? await schedulerHealth() : null;
  } catch {
    scheduler = null;
  }
  const resolved = resolveBaseUrl();
  const base = resolved.source === "default" ? requestOrigin : resolved.url;
  const providerRedirects = [
    ...(microsoftConfigured() ? [{ name: "Microsoft (Azure app, platform Web)", uri: `${base}/connect/microsoft/callback` }] : []),
    ...(dropboxConfigured() ? [{ name: "Dropbox app (OAuth 2 redirect URIs)", uri: `${base}/connect/dropbox/callback` }] : []),
    ...(supabaseOrgsConfigured() ? [{ name: "Supabase OAuth app (organisations, Authorization callback URL)", uri: `${base}/connect/supabase/callback` }] : []),
  ];
  const failing = checks.filter((c) => c.ok === false).length;
  const passing = checks.filter((c) => c.ok === true).length;
  const store = storageInfo(getStore().kind);
  const L = BLOB_HOBBY_LIMITS;

  return (
    <main className="stack page-connect page-wide" aria-labelledby="page-h">
      <header className="page-head">
        <h1 id="page-h">Setup</h1>
        <p className="lede">Checks this deployment&apos;s configuration. Shows pass or fail only, never the values.</p>
      </header>

      <section className="overview" aria-labelledby="overview-h">
        <h2 id="overview-h" className="visually-hidden">
          Overview
        </h2>
        <div className="tiles">
          <div className="tile">
            <p className="tile-label">Checks</p>
            <p className="tile-status">
              <span className={`status status-${failing ? "warn" : "ok"}`}>
                <span className="status-mark" aria-hidden="true">
                  {failing ? "!" : "✓"}
                </span>
                {failing ? `${failing} item(s) need attention` : "Everything that can be checked passes"}
              </span>
            </p>
            <p className="tile-note">
              {passing} of {checks.length} pass; the rest are optional or need a look by hand.
            </p>
          </div>
          <div className="tile">
            <p className="tile-label">Data is kept in</p>
            <p className="tile-status">
              <span className={`status status-${store.tone === "ok" ? "ok" : store.tone === "warn" ? "err" : "neutral"}`}>
                <span className="status-mark" aria-hidden="true">
                  {store.tone === "ok" ? "✓" : store.tone === "warn" ? "✕" : "•"}
                </span>
                {store.name}
              </span>
            </p>
            <p className="tile-note">
              {store.consequence} <a href="#storage">Storage options</a>
            </p>
          </div>
          <div className="tile">
            <p className="tile-label">Server</p>
            <p className="tile-value tile-value-sm">v{VERSION}</p>
            <p className="tile-note">
              <a href="/connect">Connect accounts</a> · <a href="/health">Health</a>
            </p>
          </div>
        </div>
        {store.kind === "blob" && (
          <p className="notice notice-info attention">
            Vercel Blob is a fine way to start. On the free Hobby plan it has a monthly limit; when that runs out the store is paused for up to 30 days and every call fails.
            For regular use, <a href="#move">move to free Supabase</a>.
          </p>
        )}
      </section>

      <section className="stack" aria-labelledby="checks-h">
        <h2 id="checks-h" className="section-head">
          Checklist
        </h2>
        <ul className="check-list">
          {checks.map((c) => (
            <CheckRow key={c.id} c={c} />
          ))}
        </ul>
      </section>

      <SchedulingSection h={scheduler} base={base} />

      <section className="stack" id="storage" aria-labelledby="storage-h">
        <div className="section-head">
          <h2 id="storage-h">Where Crossdrive keeps its data</h2>
          <p className="section-sub">
            Crossdrive stores the encrypted account list, the audit log and short-lived sign-in records in a store you own. It never stores your files or mail.
          </p>
        </div>
        <div className="services">
          <article className="card service">
            <header className="service-head">
              <h3>Vercel Blob</h3>
              <span className="badge">Easy start</span>
            </header>
            <p className="service-gives">No extra account: attach a private Blob store to the Vercel project and it works. On the free Hobby plan Vercel allows, per month:</p>
            <ul className="limits">
              <li>
                <b>{L.storage}</b>
                <span>storage</span>
              </li>
              <li>
                <b>{fmt(L.simpleOperations)}</b>
                <span>simple operations (reads)</span>
              </li>
              <li>
                <b>{fmt(L.advancedOperations)}</b>
                <span>advanced operations (writes, listings)</span>
              </li>
              <li>
                <b>{L.dataTransfer}</b>
                <span>data transfer</span>
              </li>
            </ul>
            <p className="small">
              When a limit is exceeded on Hobby, Vercel blocks the store and &quot;you will have to wait until 30 days have passed&quot;. Every call then fails with{" "}
              <code>Vercel Blob: Failed to fetch blob: 403 Forbidden</code>. Browsing the store in the Vercel dashboard counts as operations too.
            </p>
            <p className="small muted">
              Vercel&apos;s numbers as of {L.asOf}, from its <a href={L.source}>Blob usage and pricing page</a>.
            </p>
          </article>
          <article className="card service service-primary">
            <header className="service-head">
              <h3>Supabase</h3>
              <span className="badge badge-ok">Recommended</span>
            </header>
            <p className="service-gives">
              A free Supabase project has no per-operation limit for this workload. The free plan gives a 500 MB database and pauses a project after a week without activity;
              Crossdrive&apos;s daily cron on <code>/health</code> keeps it awake.
            </p>
            <p className="small">
              Use the <b>secret key</b> (it starts with <code>sb_secret_</code>), never the publishable key: with the publishable key every call fails with{" "}
              <code>permission denied for table crossdrive_store</code>.
            </p>
            <p className="small">
              <a href={SUPABASE_STORE_GUIDE}>Supabase store guide</a>
            </p>
          </article>
        </div>

        <div className="card stack">
          <h3>What a call costs on Blob</h3>
          <p className="small muted">
            Counted from the code. A read is a simple operation, a write or a listing an advanced one. Reads of the account list are cached for 5 seconds per server
            instance, so the lower number applies during a burst of calls.
          </p>
          <table>
            <thead>
              <tr>
                <th scope="col">Call</th>
                <th scope="col">Reads</th>
                <th scope="col">Writes / listings</th>
              </tr>
            </thead>
            <tbody>
              {STORE_COSTS.map((r) => (
                <tr key={r.what}>
                  <td>{r.what}</td>
                  <td>{r.reads}</td>
                  <td>{r.writes}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="small">
            So {fmt(L.advancedOperations)} advanced operations last for roughly {fmt(L.advancedOperations)} write tool calls a month (about {Math.floor(L.advancedOperations / 30)} a day), fewer if you
            use copies between accounts or the audit tool.
          </p>
        </div>

        <div className="card stack" id="move">
          <h3>Move to Supabase (free)</h3>
          <ol className="steps-numbered stack">
            {MOVE_TO_SUPABASE.map((s) => (
              <li key={s}>{s}</li>
            ))}
          </ol>
        </div>
      </section>

      <section className="card stack" aria-labelledby="google-h">
        <h2 id="google-h">Google Cloud redirect URIs</h2>
        <p className="muted">Paste both into the OAuth client (type: Web application) under Authorized redirect URIs:</p>
        <ul>
          {googleRedirectUris(base).map((u) => (
            <li key={u}>
              <code>{u}</code>
            </li>
          ))}
        </ul>
        <p className="muted">
          Next, on <a href="/connect">/connect</a>: sign in to manage this instance, then connect each cloud account under a label (signing in alone connects nothing). MCP
          clients connect to <code>{base}/api/mcp</code>.
        </p>
      </section>
      {providerRedirects.length > 0 && (
        <section className="card stack" aria-labelledby="beta-h">
          <h2 id="beta-h">Beta provider redirect URIs</h2>
          <p className="muted">OneDrive, Dropbox and Supabase organisation support is beta and has not yet been tested against live accounts.</p>
          <ul>
            {providerRedirects.map((p) => (
              <li key={p.uri}>
                {p.name}: <code>{p.uri}</code>
              </li>
            ))}
          </ul>
        </section>
      )}
      <p className="muted">
        Want release and security news for Crossdrive? Sign up at{" "}
        <a href="https://crossdrive.shiroienergy.com/#news" rel="noopener">
          https://crossdrive.shiroienergy.com/#news
        </a>
        .
      </p>
      <p className="page-links">
        <Link href="/">Home</Link> · <a href="/connect">Connect</a> · <a href="/health">Health</a>
      </p>
    </main>
  );
}
