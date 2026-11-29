import { docsUrl } from "@/lib/brand";
import type { Ranked, StatsData } from "@/lib/stats";
import { RANGES } from "@/lib/stats";
import type { StatsReport } from "@/lib/stats-store";

/* Markup of /stats: plain HTML and CSS on the shared classes in app/ui.css, no chart library, no client JavaScript. */

const fmt = (n: number) => n.toLocaleString("en-US");

function Change({ value }: { value: number | null }) {
  if (value === null) return <span className="tile-note">No views last week to compare with.</span>;
  const word = value > 0 ? `Up ${value}%` : value < 0 ? `Down ${-value}%` : "No change";
  const mark = value > 0 ? "▲" : value < 0 ? "▼" : "•";
  return (
    <span className={`status ${value >= 0 ? "status-ok" : "status-warn"}`}>
      <span className="status-mark" aria-hidden="true">
        {mark}
      </span>
      {word} on last week
    </span>
  );
}

function Spark({ daily }: { daily: StatsData["daily"] }) {
  const max = Math.max(1, ...daily.map((d) => d.views));
  return (
    <ol className="spark" aria-label={`Views per day, last ${daily.length} days`}>
      {daily.map((d) => (
        <li key={d.day} title={`${d.day}: ${fmt(d.views)} views, ${fmt(d.uniques)} visitors`}>
          <span className="spark-bar" style={{ height: `${Math.max(d.views ? 4 : 0, Math.round((d.views / max) * 100))}%` }} />
          <span className="visually-hidden">
            {d.day}: {d.views} views
          </span>
        </li>
      ))}
    </ol>
  );
}

function Top({ title, rows, empty, uniques }: { title: string; rows: Ranked[]; empty: string; uniques?: boolean }) {
  return (
    <section className="card stats-top">
      <h3>{title}</h3>
      {rows.length === 0 ? (
        <p className="muted">{empty}</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th scope="col">Name</th>
              <th scope="col" className="num">
                Views
              </th>
              {uniques && (
                <th scope="col" className="num">
                  Visitors
                </th>
              )}
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.key}>
                <td>
                  <code>{r.key}</code>
                </td>
                <td className="num">{fmt(r.views)}</td>
                {uniques && <td className="num">{fmt(r.uniques ?? 0)}</td>}
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

export function StatsSignedOut() {
  return (
    <main className="stack" aria-labelledby="page-h">
      <h1 id="page-h">Visits</h1>
      <p>This page is for the owner of this Crossdrive. Sign in with an allowed Google account to see it.</p>
      <p>
        <a className="btn btn-primary" href="/connect/login?next=/stats">
          Sign in
        </a>
      </p>
    </main>
  );
}

export function StatsView({ report }: { report: StatsReport }) {
  if (!report.enabled || !report.data) {
    return (
      <main className="stack page-stats" aria-labelledby="page-h">
        <h1 id="page-h">Visits</h1>
        <div className="notice notice-info">
          <p>{report.reason}</p>
          {report.guide && (
            <p>
              <a href={report.guide}>How to move the store to Supabase</a>
            </p>
          )}
        </div>
      </main>
    );
  }
  const d = report.data;
  const h = report.health;
  return (
    <main className="stack page-stats page-wide" aria-labelledby="page-h">
      <header className="page-head">
        <h1 id="page-h">Visits</h1>
        <p className="lede">
          Views of the public pages, counted on this server without cookies or third-party scripts. Weeks start on Monday (UTC). Today is {d.today}.
        </p>
      </header>

      <div className="tiles">
        <div className="tile">
          <p className="tile-label">This week, views</p>
          <p className="tile-value">{fmt(d.thisWeek.views)}</p>
          <Change value={d.change.views} />
        </div>
        <div className="tile">
          <p className="tile-label">This week, visitors</p>
          <p className="tile-value">{fmt(d.thisWeek.uniques)}</p>
          <Change value={d.change.uniques} />
        </div>
        <div className="tile">
          <p className="tile-label">Last week ({d.lastWeek.week})</p>
          <p className="tile-value tile-value-sm">
            {fmt(d.lastWeek.views)} views · {fmt(d.lastWeek.uniques)} visitors
          </p>
          <p className="tile-note">This week ({d.thisWeek.week}) is still running.</p>
        </div>
      </div>

      <section className="card">
        <h3>Last 30 days</h3>
        <Spark daily={d.daily} />
        <p className="tile-note spark-axis">
          <span>{d.daily[0]?.day}</span>
          <span>{d.daily.at(-1)?.day}</span>
        </p>
      </section>

      <section className="card">
        <h3>12 weeks</h3>
        <table>
          <thead>
            <tr>
              <th scope="col">Week</th>
              <th scope="col">Starts</th>
              <th scope="col" className="num">
                Views
              </th>
              <th scope="col" className="num">
                Visitors
              </th>
              <th scope="col" className="num">
                Change in views
              </th>
            </tr>
          </thead>
          <tbody>
            {d.weeks.map((w, i) => {
              const prev = d.weeks[i + 1];
              const change = prev && prev.views > 0 ? Math.round(((w.views - prev.views) / prev.views) * 100) : null;
              return (
                <tr key={w.week}>
                  <td>{w.week}</td>
                  <td>{w.start}</td>
                  <td className="num">{fmt(w.views)}</td>
                  <td className="num">{fmt(w.uniques)}</td>
                  <td className="num">{change === null ? "–" : `${change > 0 ? "+" : ""}${change}%`}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </section>

      <section className="stack">
        <div className="row stats-range">
          <h2>
            Last {d.range} days: {fmt(d.totals.views)} views, {fmt(d.totals.uniques)} visitors
          </h2>
          <p className="row chips" aria-label="Range">
            {RANGES.map((r) => (
              <a key={r} className="chip" href={`/stats?range=${r}`} aria-current={r === d.range ? "page" : undefined}>
                {r} days
              </a>
            ))}
          </p>
        </div>
        <div className="stats-grid">
          <Top title="Pages" rows={d.pages} empty="No views in this range." uniques />
          <Top title="Referrers" rows={d.referrers} empty="No outside referrers in this range." />
          <Top title="Campaigns (utm_campaign)" rows={d.campaigns} empty="No tagged links used in this range." />
          <Top title="Sources (utm_source)" rows={d.sources} empty="No tagged links used in this range." />
        </div>
      </section>

      <p className="page-links">
        Visitors are approximate and counted once per day. {fmt(d.totals.anonymous)} views in this range count as views only, not visitors (Do Not
        Track, Global Privacy Control, or no client address).{" "}
        {h && h.recordErrors30d > 0 ? `${fmt(h.recordErrors30d)} views could not be recorded in the last 30 days. ` : ""}
        Same data as JSON: <a href={`/api/stats?range=${d.range}`}>/api/stats?range={d.range}</a>. What is counted:{" "}
        <a href={docsUrl("stats.md")}>docs/stats.md</a>.
      </p>
    </main>
  );
}
