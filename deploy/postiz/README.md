# Postiz behind Crossdrive: a deploy kit for one small server

Postiz ([github.com/gitroomhq/postiz-app](https://github.com/gitroomhq/postiz-app), AGPL-3.0) is an open-source
social media scheduler. In this setup it runs on **your own server**, with **your own developer apps** on each
platform, and Crossdrive sits in front of it: your AI assistant prepares posts through Crossdrive, you approve them on
Crossdrive's `/outbox`, and only then does Crossdrive hand them to Postiz, which takes care of timing, media and
publishing. Crossdrive only calls Postiz's public HTTP API; this kit contains no Postiz code, only configuration that
pulls Postiz's published images.

Nothing here has been run yet: the kit was written from Postiz's and Temporal's documentation and checked offline
(`docker compose config`, `bash -n`). Treat the first install as a test.

| File | What it is |
|---|---|
| `docker-compose.yml` | The lean stack (default): Postiz, one PostgreSQL, Redis, Temporal; optional bundled Caddy, Temporal UI and tools as profiles |
| `docker-compose.elasticsearch.yml` | The official layout's Elasticsearch for Temporal, as an override (needs more memory) |
| `Caddyfile` | The bundled Caddy's config, for a server without a reverse proxy |
| `nginx-site.conf.example` | The same for a server that already runs nginx |
| `.env.example` | Every setting, explained; `install.sh` copies it to `.env` and generates the secrets |
| `install.sh` | Checks the server, refuses when it would not fit, generates secrets, starts the stack |
| `backup.sh`, `upgrade.sh` | Timestamped backups; upgrade = backup, then pull the pinned versions |
| `initdb/10-temporal.sh`, `dynamicconfig/` | Creates Temporal's databases on first start; Temporal's dynamic config as Postiz ships it |

## Contents

1. [Will it fit?](#will-it-fit) · 2. [What this costs to run](#what-this-costs-to-run) · 3. [Prerequisites and DNS](#prerequisites-and-dns) ·
4. [Install](#install) · 5. [Reverse proxy](#reverse-proxy) · 6. [Close registration](#close-registration) ·
7. [Organisations per company](#organisations-per-company) · 8. [Connect Postiz to Crossdrive](#connect-postiz-to-crossdrive) ·
9. [Platforms](#platforms) · 10. [Backups and restore](#backups-and-restore) · 11. [Upgrading](#upgrading) · 12. [Memory](#memory)

## Will it fit?

What the documentation says, and what is an estimate:

- **Postiz** ([system requirements](https://docs.postiz.com/self-host/installation/system-requirements)): supported
  floor **2 vCPU and 2 GB RAM** "all-in-one, light use"; the official compose "has been tested on a 2 GB / 2 vCPU
  Ubuntu VM running everything on one host" and "leaves no headroom"; plan for **4 GB or more** with several users,
  and **8 GB** is recommended. That tested layout includes Elasticsearch (JVM heap capped at 256 MB) and the Temporal UI.
- **Per-container idle memory is not documented** by Postiz or Temporal. The figures below are **estimates, not
  measurements**; the kit has not been run. Measure with `docker stats --no-stream` after the first start.

| Container (lean profile) | Memory limit in this kit | Idle estimate (unmeasured) |
|---|---|---|
| `postiz` (frontend, backend and orchestrator: three Node.js processes in one container) | 1280 MB | 600 to 1000 MB |
| `temporal` (auto-setup server) | 512 MB | 150 to 300 MB |
| `postiz-postgres` (Postiz + Temporal databases, `shared_buffers=64MB`) | 384 MB | 60 to 150 MB |
| `postiz-redis` | 128 MB | 10 to 30 MB |
| `postiz-caddy` (only when bundled) | 128 MB | 20 to 40 MB |
| **Lean total** | | **about 0.9 to 1.5 GB** |
| Elasticsearch override adds | 768 MB | 0.5 to 0.8 GB |

So the stack needs, **next to whatever already runs**, roughly **1.5 GB of available memory (RAM plus swap), of
which at least 1 GB is real RAM**. `install.sh` checks exactly that (`MIN_FREE_MB=1800` by default, plus 1000 MB of
`MemAvailable`) and stops with the numbers and your options instead of starting.

| Server | Verdict |
|---|---|
| **2 GB / 1 vCPU, already running other apps (n8n, an API, Caddy)** | **Not viable.** It is below Postiz's documented floor (2 vCPU), and the other apps leave well under 1.5 GB free. Swap would let it start, but a 1-vCPU machine swapping under Postiz, Temporal and n8n risks slowing or stopping the apps you already run. `install.sh` will refuse here unless you lower the limit yourself. |
| 2 GB / 2 vCPU with nothing else | Marginal: the documented floor, lean profile only, add 2 GB swap (`--create-swap 2G`). |
| **4 GB / 2 vCPU** (alone or with small apps) | Fits the lean profile with headroom; the Elasticsearch override fits too. Postiz's own "plan for 4 GB" figure. |
| 8 GB | Comfortable for either profile; Postiz's recommendation. |

**Free alternative (unverified).** A free-tier arm64 virtual machine from a cloud provider could host the lean
profile at no monthly cost, if your provider's free tier offers enough memory and is available in your region (check
its current terms; free tiers change and may reclaim idle machines). The pinned images publish arm64 builds:
`ghcr.io/gitroomhq/postiz-app:v2.26.0` (its image index lists linux/amd64 and linux/arm64, checked on 2026-11-29),
`temporalio/auto-setup:1.28.1`, `postgres:16.16-alpine`, `redis:7.2.17-alpine` and `caddy:2.11.9-alpine`. The
Elasticsearch override's arm64 support was not checked. Nobody has run Postiz on such a machine for this kit.

## What this costs to run

- **Licence:** zero. Postiz is AGPL-3.0 and you run it unmodified for yourself; Crossdrive is fair-code (Sustainable
  Use License) and only calls its API. If you modify Postiz and let others use it over a network, the AGPL requires you to offer them your changes.
- **Money:** nothing extra if it runs on a server you already pay for (or a free tier). Platform APIs are free for
  your own accounts, except **X**, whose API is paid ([Platforms](#x-twitter-paid)).
- **Time and risk:** one more system to patch (`./upgrade.sh` after reading release notes), to back up
  (`./backup.sh`, copied off the server), and to watch. It is a **single point of failure**: while the server or
  Postiz is down, scheduled posts do not go out; Postiz does not silently retry a post a platform rejected
  ([scheduling docs](https://docs.postiz.com/general/composer/scheduling)), and Crossdrive's `postiz_posts` shows such
  failures with the platform's error.

## Prerequisites and DNS

- Ubuntu 22.04 or 24.04 with Docker Engine and the Compose plugin
  ([install Docker](https://docs.docker.com/engine/install/ubuntu/)); `openssl` and `ss` (installed by default).
- About 6 GB of free disk for images, databases and uploads (`install.sh` checks).
- A hostname for Postiz, such as `social.example.com`, with a DNS **A** (and **AAAA** if you use IPv6) record pointing
  at the server. Postiz needs its frontend and backend on **one** hostname: with split domains every channel connect
  fails with "Invalid state" ([self-host gotchas](https://docs.postiz.com/self-host/troubleshooting)).
- HTTPS. Postiz's login cookies are `Secure`; over plain http the login silently fails, and TikTok refuses http
  redirect URIs.

## Install

```bash
git clone https://github.com/vivek-gelp/crossdrive.git && cd crossdrive/deploy/postiz
sudo ./install.sh --hostname social.example.com --proxy existing-caddy   # or --proxy host, or --proxy bundled
```

- `--check` runs every check and writes `.env` without starting anything.
- `--create-swap 2G` creates `/swapfile` (only if none exists) and adds it to `/etc/fstab`. Only when you ask.
- Run it again at any time: it keeps `.env` and its secrets, and only starts or updates this kit's containers.

`install.sh` generates `JWT_SECRET`, `ENCRYPTION_KEY` and the two database passwords into `.env` (mode 600) and never
prints them. It does not create an admin password: you register the first account in the browser.

**`ENCRYPTION_KEY` is on by default** (`ENCRYPTION_PROVIDER=local`, see Postiz's
[token encryption](https://docs.postiz.com/self-host/configuration/token-encryption)): the platforms' access tokens are
encrypted in the database. **Back the key up** (it is in `.env`; `backup.sh` copies it): without it every channel has
to be connected again.

## Reverse proxy

Postiz listens on `127.0.0.1:4007` (never on a public address) and on the Docker network `postiz-proxy` as
`postiz:5000`. Pick one way in (`PROXY_MODE` in `.env`):

**A. You already run Caddy in a container (the usual case on a server with other apps).** Do not start a second
Caddy. Let yours reach Postiz and add one site block:

1. `docker network connect postiz-proxy <your-caddy-container>`. To keep it after your Caddy is re-created, also add
   the network to your Caddy's compose file:
   ```yaml
   services:
     caddy:            # your existing service
       networks: [default, postiz-proxy]
   networks:
     postiz-proxy:
       external: true
   ```
2. Add to your Caddyfile, then reload (`docker exec <your-caddy-container> caddy reload --config /etc/caddy/Caddyfile`):
   ```caddy
   social.example.com {
   	encode zstd gzip
   	request_body {
   		max_size 100MB
   	}
   	reverse_proxy postiz:5000 {
   		flush_interval -1
   	}
   }
   ```
   `max_size 100MB` follows Postiz's nginx guide (larger media); `flush_interval -1` passes streamed answers through
   at once. Caddy gets the certificate automatically.

**B. Caddy or nginx installed on the host.** Proxy `https://social.example.com` to `http://127.0.0.1:4007`
(Caddy: `reverse_proxy 127.0.0.1:4007` in the block above; nginx: `nginx-site.conf.example`, from Postiz's
[nginx guide](https://docs.postiz.com/self-host/reverse-proxies/nginx)).

**C. A fresh server with nothing on ports 80/443:** `--proxy bundled` starts this kit's Caddy (`Caddyfile`), the only
container that publishes ports. `install.sh` refuses this mode while 80 or 443 is in use.

## Close registration

1. Open `https://social.example.com` and register **your own** account first.
2. In `.env` set `DISABLE_REGISTRATION=true`, then `docker compose up -d`. Postiz then allows no further sign-ups
   ([reference](https://docs.postiz.com/self-host/configuration/reference); it also disables OIDC sign-in).

## Organisations per company

A Postiz API key belongs to one organisation, and Crossdrive uses one label per key. Two ways to separate companies:

- **One organisation per company (preferred where possible).** Postiz documents that you can belong to several
  organisations (an organisation switcher appears) and that "the first person to register creates the organisation";
  others join by invitation ([concepts](https://docs.postiz.com/general/concepts)). The documentation does not
  describe creating a second organisation from inside the app. **Unverified way:** before you close registration,
  register one extra Postiz account per company (each sign-up creates its own organisation), invite your own user into
  each from Settings, Team, then close registration. Each organisation has its own API key: one Crossdrive label each
  (for example `acme-social`, `beta-social`).
- **One organisation, one customer per company (works on any instance).** In Postiz, group each company's channels
  under a customer ([client groups](https://docs.postiz.com/general/channels/customers)). One API key, one Crossdrive
  label; the assistant filters with `postiz_customers` and the `customer` argument.

Either way, give each Crossdrive label its company on `/connect` ("Company" on the account's card), so the assistant
sees "labels by company".

## Connect Postiz to Crossdrive

1. In Postiz: open the organisation, **Settings, Developers**, copy the API key
   ([developer settings](https://docs.postiz.com/general/settings/developers)). Rotate it there if it leaks.
2. In Crossdrive: `/connect`, service **Postiz**, label (e.g. `acme-social`), Postiz address `social.example.com`,
   the key. Crossdrive checks it (`GET /me`) and stores it encrypted; the label starts **Read only**.
3. Choose **Ask me first** on the label's card: posts the assistant prepares wait on `/outbox` for you.
4. Optional: `API_LIMIT` in `.env` (default 90 create-post requests an hour for the whole instance); a cross-post to
   many channels is one request.

Details: [docs/services/postiz.md](../../docs/services/postiz.md).

## Platforms

Every redirect URI has the same shape ([provider overview](https://docs.postiz.com/self-host/providers/overview)):

```text
https://<POSTIZ_HOSTNAME>/integrations/social/<provider>
```

After filling a platform's keys in `.env`, run `docker compose up -d`. Postiz shows every platform in **Add Channel**
whether configured or not; an unconfigured one fails to connect. To confirm a platform works: Add Channel, connect,
then schedule a test post a few minutes ahead (or with Crossdrive: `postiz_post_schedule` on a label at Ask me first,
approve, and check `postiz_posts` for state PUBLISHED with a URL).

### 1. LinkedIn (personal profile and company Page) — first and most detailed

Postiz page: [LinkedIn](https://docs.postiz.com/self-host/providers/linkedin) and
[LinkedIn Page](https://docs.postiz.com/self-host/providers/linkedin-page). Variables: `LINKEDIN_CLIENT_ID`,
`LINKEDIN_CLIENT_SECRET` (one app for both). Redirect URIs (add both):
`https://<host>/integrations/social/linkedin` and `https://<host>/integrations/social/linkedin-page`.

What Postiz asks for:

1. [LinkedIn developers](https://www.linkedin.com/developers/apps): **Create app**. It must be associated with your
   company's LinkedIn Page, and a Page super admin must **verify** the app (Settings tab of the app).
2. **Products** tab: add **Share on LinkedIn**, **Sign In with LinkedIn using OpenID Connect** and **Advertising
   API** (fill in the Advertising API access form; Postiz warns that without it tokens cannot be refreshed).
3. **Auth** tab, OAuth 2.0 scopes: all of `openid`, `profile`, `w_member_social`, `r_basicprofile`,
   `rw_organization_admin`, `w_organization_social`, `r_organization_social` must be listed. If one is missing,
   LinkedIn still signs you in and Postiz rejects the connection with `NotEnoughScopes`.
4. Auth tab: add the two redirect URIs; copy Client ID and Client Secret into `.env`.

What LinkedIn's own rules add:

- Posting as a company Page needs the organisation scopes. LinkedIn grants them through the **Advertising API** (this
  is Postiz's route) or the **Community Management API**
  ([permissions table](https://learn.microsoft.com/en-us/linkedin/marketing/increasing-access)).
- The **Community Management API** is "only available to registered legal organizations for commercial use cases",
  with a verified business e-mail, organisation website and domain, and the app verified by a super admin of the
  organisation's Page ([app review](https://learn.microsoft.com/en-us/linkedin/marketing/community-management-app-review)).
  Its **Development tier** allows **500 API calls per app and 100 per member per 24 hours**, no batch calls, and you
  are expected to build your use case and apply for the **Standard tier** within **12 months**
  ([access tiers](https://learn.microsoft.com/en-us/linkedin/marketing/increasing-access)). A rejected request cannot be
  retried with the same app.
- **Conflict:** Postiz says to add Share on LinkedIn, Advertising API and OpenID Connect to **one** app; LinkedIn
  says Community Management Development-tier access can only be requested with **a new app that has no other API
  product** ([migration guide](https://learn.microsoft.com/en-us/linkedin/marketing/community-management/community-management-api-migration-guide)).
  Two ways to test, cheapest first:
  1. **Postiz's way:** one app with the three products above. Connect your profile (`linkedin`) and your Page
     (`linkedin-page`); schedule a test post to each. If the Advertising API request is approved, this is all you
     need.
  2. **Community Management way (if the Advertising API is refused or Page posting fails):** a second, new app with
     only Community Management API requested. Once approved, check whether its Auth tab lists every scope above
     (Postiz needs `openid` and `profile` too, which come from Sign In with LinkedIn; whether LinkedIn lets you add that
     product afterwards is **unverified**). Put that app's id and secret in `.env` and connect `linkedin-page` again.
- Keep personal-profile posting modest: `w_member_social` posts as you.

Confirm: Add Channel, LinkedIn Page, pick the Page; `postiz_channels` lists it as `linkedin-page`; a test post appears
on the Page.

### 2. Facebook Pages, Instagram and Threads (one Meta developer account)

Postiz pages: [Facebook](https://docs.postiz.com/self-host/providers/facebook),
[Instagram](https://docs.postiz.com/self-host/providers/instagram), [Threads](https://docs.postiz.com/self-host/providers/threads).

- **Facebook Pages and Instagram (via a Facebook Page)** share one app: `FACEBOOK_APP_ID`, `FACEBOOK_APP_SECRET`.
  [Create app](https://developers.facebook.com/apps/creation/) in your business portfolio, filter **All**, choose
  **Other**, type **Business**, set up **Facebook Login for Business**, add the redirect URIs
  `https://<host>/integrations/social/facebook` and `https://<host>/integrations/social/instagram`.
  Permissions Postiz lists: Facebook `pages_show_list`, `business_management`, `pages_manage_posts`,
  `pages_manage_engagement`, `pages_read_engagement`, `read_insights`; Instagram `instagram_basic`,
  `instagram_content_publish`, `instagram_manage_comments`, `instagram_manage_insights` (plus the Page ones).
- **Before app review (your own accounts):** Postiz notes that for a personal install the advanced permissions "are
  not required", but posts made while the app is in **Development** mode are visible only to the app's roles (images
  are hidden from everyone else). Switch the app to **Live** (needs a privacy policy URL; Crossdrive's `/privacy` can
  serve) so others see your posts. Instagram accounts may need to be added as **Instagram Tester** under App roles and
  accept the invitation. Public apps need business verification and app review (unverified for your case: Meta's
  rules for apps used only by their own business change; check the App Dashboard).
- **Instagram without a Facebook Page** (professional account): `INSTAGRAM_APP_ID`, `INSTAGRAM_APP_SECRET`, redirect
  `https://<host>/integrations/social/instagram-standalone`.
- **Threads:** a separate Meta app with "Access the Threads API", `threads_basic` and `threads_content_publish`,
  redirect `https://<host>/integrations/social/threads`, `THREADS_APP_ID`, `THREADS_APP_SECRET`; add your Threads
  account as **Threads Tester** and accept the invite on threads.com. Without both variables Threads is not offered.

Confirm: each channel connects; a scheduled test post appears (log out of Facebook and check it is public once Live).

### 3. YouTube and Google Business Profile

Postiz pages: [YouTube](https://docs.postiz.com/self-host/providers/youtube),
[Google My Business](https://docs.postiz.com/self-host/providers/google-my-business).

- [Google Cloud credentials](https://console.cloud.google.com/apis/credentials): OAuth client ID, type **Web
  application**, redirect `https://<host>/integrations/social/youtube`; consent screen configured, yourself as **test
  user**; enable **YouTube Data API v3**, **YouTube Analytics API** and **YouTube Reporting API**.
  `YOUTUBE_CLIENT_ID`, `YOUTUBE_CLIENT_SECRET`. Brand accounts: app type External, plus Workspace admin "trusted app"
  steps on the Postiz page (allow about 5 hours to propagate).
- Google Business Profile (`gmb`): request access through Google's
  [access request form](https://developers.google.com/my-business/content/prereqs#request-access) (Postiz: "a few
  days up to a week"); enable Google My Business API, My Business Account Management API and My Business Business
  Information API; redirect `https://<host>/integrations/social/gmb`. `GOOGLE_GMB_CLIENT_ID` / `_SECRET`, or leave them
  empty to reuse the YouTube client (then add the gmb redirect URI to it). The profile must be verified.

Confirm: the channel shows your YouTube channel / business; a test post (YouTube needs a video and a title setting).

### 4. TikTok (private posts until audited)

Postiz page: [TikTok](https://docs.postiz.com/self-host/providers/tiktok). [TikTok developers](https://developers.tiktok.com/apps):
create an app, Terms and Privacy URLs on your https domain, platform **Web**, products **Login Kit** and **Content
Posting API** (enable **Direct Post**), scopes `user.info.basic`, `video.create`, `video.publish`, `video.upload`,
`user.info.profile`, redirect `https://<host>/integrations/social/tiktok`. `TIKTOK_CLIENT_ID`, `TIKTOK_CLIENT_SECRET`.

- **Until TikTok audits your app, every post is private (`SELF_ONLY`)** and at most 5 users can post in 24 hours,
  with private accounts ([TikTok Direct Post guidelines](https://developers.tiktok.com/doc/content-sharing-guidelines),
  as summarised by Postiz).
- TikTok pulls media from a public https URL: your uploads under `https://<host>/uploads/...` must be reachable, and
  the media domain listed under your TikTok app's verified sites.

Confirm: a test video appears on the account (as private before the audit).

### 5. Pinterest

Postiz page: [Pinterest](https://docs.postiz.com/self-host/providers/pinterest). Needs a Pinterest **business**
account; create the app on the [developer dashboard](https://developers.pinterest.com/apps/) and wait for approval;
redirect `https://<host>/integrations/social/pinterest`; `PINTEREST_CLIENT_ID`, `PINTEREST_CLIENT_SECRET`. Pins need
an image and a board setting (see `postiz_channel_rules`). Approval criteria and trial limits: unverified.

### 6. Bluesky, Mastodon, Telegram, Discord (no review)

- **Bluesky** ([page](https://docs.postiz.com/self-host/providers/bluesky)): nothing in `.env`; in Postiz, Add
  Channel, Bluesky, with your handle and an **app password** (Bluesky Settings, App passwords).
- **Mastodon** ([page](https://docs.postiz.com/self-host/providers/mastodon)): register a client on your instance with
  `curl -X POST -sS https://mastodon.social/api/v1/apps -F "client_name=Postiz" -F "redirect_uris=https://<host>/integrations/social/mastodon" -F "scopes=write:statuses write:media profile"`
  (replace the instance), then `MASTODON_URL`, `MASTODON_CLIENT_ID`, `MASTODON_CLIENT_SECRET`. One instance per Postiz.
- **Telegram** ([page](https://docs.postiz.com/self-host/providers/telegram)): a bot from @BotFather;
  `TELEGRAM_TOKEN`, `TELEGRAM_BOT_NAME` (without @); turn Group Privacy off; add the bot to the channel as admin. One
  bot per Postiz deployment (Telegram allows one process per bot token; do not reuse Crossdrive's Telegram bot).
- **Discord** ([page](https://docs.postiz.com/self-host/providers/discord)): an application with an icon, redirect
  `https://<host>/integrations/social/discord`, a bot token; `DISCORD_CLIENT_ID`, `DISCORD_CLIENT_SECRET`,
  `DISCORD_BOT_TOKEN_ID`. Needs Manage Server on the server.

### 7. X (Twitter) — paid

Postiz page: [X](https://docs.postiz.com/self-host/providers/x-twitter). **X is the one platform here whose API
costs money** for posting (X sells API access by plan or by use; check the current prices on
[developer.x.com](https://developer.x.com) before you start; exact prices unverified). App permissions **Read and
Write**, type **Native App** (other types fail with error 32), callback `https://<host>/integrations/social/x`; regenerate
**Consumer Keys** into `X_API_KEY`, `X_API_SECRET`.

## Backups and restore

`./backup.sh` writes `backups/<UTC time>/` with `postiz.dump`, `temporal.dump`, `temporal_visibility.dump`
(`pg_dump -Fc`), `uploads.tar.gz` and `env` (your `.env`, with `ENCRYPTION_KEY`). It keeps the newest 7 (`KEEP=14
./backup.sh` for more). **Copy the folder off the server** (it holds secrets: encrypt it or keep it somewhere
private). A nightly backup: `sudo crontab -e`, then `17 3 * * * cd /path/to/deploy/postiz && ./backup.sh >/dev/null`.

Restore on the same or a new server:

```bash
cd deploy/postiz
cp backups/<time>/env .env && chmod 600 .env          # same secrets, same ENCRYPTION_KEY
docker compose up -d postgres redis                    # first start creates empty databases
docker exec -i postiz-postgres pg_restore -U postiz -d postiz --clean --if-exists --no-owner < backups/<time>/postiz.dump
for db in temporal temporal_visibility; do
  docker exec -i postiz-postgres pg_restore -U postiz -d "$db" --clean --if-exists --no-owner --role=temporal < "backups/<time>/$db.dump"
done
docker compose up -d                                   # Temporal and Postiz
docker exec -i postiz tar -C /uploads -xzf - < backups/<time>/uploads.tar.gz
```

Check `docker compose ps` (all healthy) and that your channels still post. The restore steps were written, not tested.

## Upgrading

The versions are pinned in `.env` (current as of 2026-11-29): `POSTIZ_VERSION=v2.26.0` (latest release tag on
ghcr.io), `TEMPORAL_VERSION=1.28.1` and `TEMPORAL_UI_VERSION=2.34.0` (what Postiz's official compose uses),
`POSTGRES_VERSION=16.16-alpine` (Temporal's compose uses PostgreSQL 16; Postiz needs 14 or later),
`REDIS_VERSION=7.2.17-alpine` (official: 7.2), `CADDY_VERSION=2.11.9-alpine`, `ELASTICSEARCH_VERSION=7.17.27`.

1. Read the release notes ([Postiz releases](https://github.com/gitroomhq/postiz-app/releases)); compare the official
   [docker-compose.yaml](https://github.com/gitroomhq/postiz-docker-compose) with this kit for new services or
   variables.
2. `./upgrade.sh --postiz v2.X.Y` (or edit the versions in `.env`, then `./upgrade.sh`). It backs up first, pulls,
   recreates and waits for Postiz to be healthy.
3. Move Temporal only when Postiz's compose does, one minor version at a time. Keep PostgreSQL on 16 (a major upgrade
   needs a dump and restore).
4. Rolling back: set the previous version and run `./upgrade.sh` again; if the database was migrated, restore the
   backup taken by the upgrade.

## Memory

- Limits are in `.env` (`POSTIZ_MEM_LIMIT`, ...). A container over its limit is killed and restarted by Docker
  (`restart: unless-stopped`) instead of pushing the whole server into swap; raise a limit if `docker compose ps`
  shows restarts and `docker inspect postiz --format '{{.State.OOMKilled}}'` says true.
- `POSTIZ_NODE_OPTIONS` passes a standard Node.js option (for example `--max-old-space-size=384`) to every Node
  process in the Postiz container. It is not a Postiz setting and untested with Postiz's process manager: leave it
  empty unless you measure a benefit.
- Swap: `sudo ./install.sh --create-swap 2G` creates `/swapfile` once. Swap avoids crashes at peaks; it does not make
  a too-small server fast.
- The Elasticsearch override caps its JVM heap at 256 MB (`ES_JAVA_OPTS`, as in the official file).
