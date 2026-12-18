# Visit stats

Crossdrive counts visits to its own public pages so the owner can see how many people come each week and from where,
without an analytics product, third-party scripts or cookies. The numbers are on `/stats` (admin only) and as JSON at
`/api/stats?range=7`, `30` or `90` (admin session only).

Counting is **on when the store is Supabase** ([setup-supabase.md](setup-supabase.md)) and **off on Vercel Blob**: every
counted view is one store write, and on Blob's free Hobby plan writes come out of a small monthly allowance that also
keeps Crossdrive itself running. With Blob, `/stats` says that counting is off and links the Supabase guide.

## What is counted

Page views of the public pages only: `/`, `/setup`, `/privacy` and `/terms`. Never `/connect`, `/stats`, `/api/*`,
`/oauth/*`, `/health`, `/.well-known/*` or anything else. A view is counted when it is an ordinary `GET` from a browser
(including in-app navigation between those pages). Not counted:

- obvious bots, crawlers, link-preview fetchers (Slack, Discord, X, LinkedIn, WhatsApp and the like), scripts, headless
  browsers and uptime monitors, judged by the User-Agent;
- prefetches and prerenders (browser speculation and Next.js link prefetching);
- `HEAD` and other methods;
- your own visits while you are signed in as admin (a valid admin session cookie).

For each UTC day and page Crossdrive keeps: views, approximate unique visitors, the referrer's **host** (never the full
URL; "direct" when there is none; links between Crossdrive's own pages are not a source), and `utm_source`,
`utm_medium` and `utm_campaign` when present (lower case, only `a-z 0-9 . _ -`, at most 40 characters). One day keeps
at most 100 referrers, 50 sources, 30 mediums and 50 campaigns; anything beyond is added to "other", so junk traffic
cannot grow it without bound. At most about 20,000 views are recorded per UTC day; past that, views are silently not
counted until the next day, so a flood of requests cannot fill the store. Daily figures are kept for 400 days.

## What is never collected

No cookies, no localStorage, no fingerprinting script, no client JavaScript at all. No IP address is stored or logged.
No request leaves the server for this. Full referrer URLs, query strings other than the three `utm_` fields, and
User-Agents are not stored.

### How unique visitors work

For each view the server computes `HMAC(daily salt, IP address + User-Agent)`. The daily salt is derived with HKDF from
`CROSSDRIVE_JWT_SECRET` and the UTC date, is never stored, and changes every day. Of that hash only 16 bits are kept: a
[HyperLogLog](https://en.wikipedia.org/wiki/HyperLogLog) register number (1 of 1,024) and a rank. Thousands of different
people share each such value, so it cannot single anyone out, and the next day the same person gets an unrelated one.
When a day is compacted, those values are merged into the day's 1,024 registers and the individual events are deleted,
so after that no per-visitor value exists at all, only a register array from which the count is estimated.

This is why "visitors" in a week is the sum of the daily figures: by design the same person cannot be recognised on
two different days.

**Do Not Track / Global Privacy Control.** A request with `DNT: 1` or `Sec-GPC: 1` is counted as an anonymous view
(page, referrer host, campaign) and no hash is computed for it, so it never appears in unique visitors. `/stats` shows
how many views were anonymous.

## Tagging your links

Add `utm_source` (where the link is posted), and optionally `utm_medium` and `utm_campaign`, to links you share.
Replace `https://your-domain` with your deployment's address:

| Where | Link |
|---|---|
| Reddit | `https://your-domain/?utm_source=reddit&utm_medium=social&utm_campaign=launch` |
| Hacker News | `https://your-domain/?utm_source=hn&utm_medium=social&utm_campaign=show-hn` |
| LinkedIn | `https://your-domain/?utm_source=linkedin&utm_medium=social&utm_campaign=launch` |
| X | `https://your-domain/?utm_source=x&utm_medium=social&utm_campaign=launch` |
| GitHub issue or discussion comment | `https://your-domain/?utm_source=github&utm_medium=comment` |
| MCP directories (one per listing) | `https://your-domain/?utm_source=mcp-directory-name&utm_medium=directory` |
| Newsletter | `https://your-domain/?utm_source=newsletter&utm_medium=email&utm_campaign=2026-12-issue` |
| Setup guide link | `https://your-domain/setup?utm_source=reddit&utm_campaign=launch` |

Many sites (X, LinkedIn apps, mail clients) send no referrer, so without tags those visits show up as "direct".

## Reading /stats

- **This week vs last week**: views and visitors from Monday (UTC) to now against the whole previous ISO week. The
  current week is still running, so early in the week it looks lower.
- **Last 30 days**: one bar per day; today is highlighted. Hover a bar for the numbers.
- **12 weeks**: ISO weeks (Monday start, UTC; e.g. 2027-01-01 is in 2026-W53) with the change in views.
- **Pages, referrers, campaigns, sources** for the last 7, 30 or 90 days.

For a script or an AI assistant: `GET /api/stats?range=7` with the admin session cookie returns the same data as JSON.

## How it is stored

Each counted view writes one empty row `stats/events/<day>/<id>~<page>~<token>~<referrer>~<source>~<medium>~<campaign>`
(everything is in the path, so a day is read from a single listing). Concurrent views never touch the same row.
Thirty minutes after UTC midnight a day is closed; compaction then folds its events, in a fixed order, into
`stats/days/<day>.json`, created only if absent, and deletes the events afterwards. Two overlapping compactions see the
same closed set and the first create wins, so nothing is counted twice or lost. Compaction runs when `/stats` is
opened and from a daily Vercel cron (`/api/stats/compact`, 00:47 UTC; it exists only when `CRON_SECRET` is set, and then accepts only
Vercel's cron call). It also deletes aggregates older than 400 days. These rows are Crossdrive's own bookkeeping, not
your files.

The daily cap is shared by all server instances without a counter row: each instance claims the day's capacity in
slots of 100 views, one `stats/events/<day>/quota-<n>` row each (created only if absent; once every slot is taken,
recording stops for the day). Those rows are removed with the day's events at compaction.

Store cost on Supabase: one write per counted view, plus one quota row per 100 views of an instance; opening `/stats` costs about five listings plus one read per
stored day in the range shown (up to about 90), plus the one-off work of closing finished days.

If recording fails (for example the store is unreachable) the page still loads; the failure is noted under
`stats/errors/` when possible and shown on `/stats`.

## Limits

- Unique visitors are an estimate (about 3% error at larger numbers, near exact for small ones), are counted per day,
  and change when someone switches network or browser. People behind one shared address with the same browser count
  once.
- Bot filtering is by User-Agent only. Bots that pretend to be browsers are counted; bots that announce themselves
  are not.
- Visits that never reach the server (a page served from a browser's back/forward cache) are not counted.
- A flood of fake requests can inflate views; it cannot grow a day's stored record beyond the caps above.
