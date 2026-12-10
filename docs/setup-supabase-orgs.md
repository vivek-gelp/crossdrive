# Supabase organisations as connected accounts (BETA)

Crossdrive can connect Supabase **organisations** next to your Google, Microsoft and Dropbox accounts, each under its
own label, and reach them through the `supabase_*` tools. One label is bound to exactly one organisation, so a paid
and a free organisation (or a client's) sit side by side as, for example, `db-main` and `db-hobby`, and every tool
call names the label it acts on.

This is unrelated to [setup-supabase.md](setup-supabase.md), which configures a Supabase project as Crossdrive's own
storage backend (`CROSSDRIVE_SUPABASE_URL`, `CROSSDRIVE_SUPABASE_SERVICE_KEY`). You can use either, both or neither.

## What BETA means

- **Not yet tested against a live Supabase account.** The integration follows Supabase's documented Management API
  (`https://api.supabase.com`, OpenAPI at `https://api.supabase.com/api/v1-json`) and OAuth guide
  (<https://supabase.com/docs/guides/integrations/build-a-supabase-oauth-integration>). It is tested against an
  in-memory fake of that API only. Several of the endpoints it uses are marked beta or experimental by Supabase.
- Tool names and result shapes may still change.
- Things the docs do not state and Crossdrive therefore handles defensively: whether refresh tokens rotate (Crossdrive
  assumes they may and saves every new one), and how many organisations one authorisation covers (Crossdrive binds
  each label to one organisation and checks every project against it). Observed on a live deployment: a new OAuth
  authorisation by the same Supabase user ends the previous one, which is why access tokens exist.

## Two ways to sign in: access token or OAuth

| | Personal access token | OAuth app |
|---|---|---|
| Several organisations | Yes: one token reaches every organisation of your Supabase user; paste it once | **One at a time.** Supabase keeps one authorisation per user and OAuth app, so connecting a second organisation ends the first label's sign-in ("No such refresh token found") |
| Server setup | None | `CROSSDRIVE_SUPABASE_OAUTH_CLIENT_ID` / `_SECRET` and a callback URL |
| Supabase-side scopes | None: the token can do whatever your user can | Chosen on the OAuth app |
| Expiry | The one you pick when creating it | Refreshed automatically |
| Disconnect | Delete the token in Supabase yourself (there is no revoke call) | Revoked by Crossdrive |

Either way each label is bound to exactly one organisation, every project is checked against it before any call, and
the label's level (below) limits what the AI client may do. Use an access token when you have more than one
organisation under the same Supabase user.

### Connect with a personal access token

1. In the Supabase dashboard open the account menu, **Account preferences → Access tokens → Generate new token**.
   Name it `Crossdrive` and pick an expiry. Copy the `sbp_…` value (it is shown once).
2. On `/connect`, open **Supabase → Connect…**, type a label and the organisation's slug (the part after `/org/` in the
   dashboard URL), paste the token and click **Connect with access token**. Without a slug the label binds to the only
   organisation the token reaches; when it reaches several, the error lists them as `Name = slug`.
3. For the next organisation pick **Use the token of → <first label>** instead of pasting it again.
4. A label connected with OAuth switches with **Use an access token…** on its card: the label, organisation and level
   stay, and the old OAuth authorisation is revoked. This is the fix for labels showing "No such refresh token found".

The token is stored encrypted with the other account records, never shown again, and never written to the audit
log. Disconnecting a label reports `revoked: "shared"` while another label still uses the same token, and `false` for
the last one: then delete the token in Supabase. The form posts to `/connect/supabase/token` (admin session and CSRF
token required).

## 1. Create a Supabase OAuth app (only for the OAuth way)

1. In the Supabase dashboard open the organisation that should own the app, then **Organization settings → OAuth
   Apps → Add application**.
2. **Authorization callback URL**: `https://<your-deployment>/connect/supabase/callback`. For local development add
   `http://localhost:3000/connect/supabase/callback` too. `/setup` lists the exact URI once the client id is set.
3. **Scopes**: grant only what you will use. Supabase enforces these on top of Crossdrive's own levels:

   | Scope | Needed for |
   |---|---|
   | Organizations: read | binding the label at connect time, `supabase_projects` |
   | Projects: read | `supabase_projects`, `supabase_project` (details and health), the organisation check on every project call |
   | Database: read | `supabase_query`, `supabase_tables`, `supabase_extensions`, `supabase_migrations`, `supabase_advisors`, `supabase_types` |
   | Analytics: read | `supabase_logs` |
   | Secrets: read | `supabase_api_info` (publishable keys only are returned) |
   | Database: write | `supabase_execute_sql`, `supabase_apply_migration` (level `write`) |
   | Projects: write | `supabase_create_project`, `supabase_pause_project`, `supabase_restore_project` (level `manage`) |

   If you never want Crossdrive to change anything, leave the two write scopes off: then even level `write` fails at
   Supabase.
4. Copy the **Client ID** into `CROSSDRIVE_SUPABASE_OAUTH_CLIENT_ID` and the **Client secret** into
   `CROSSDRIVE_SUPABASE_OAUTH_CLIENT_SECRET` (legacy `VAULT_` names work too), then **redeploy**. Keep the secret
   server-side.

Not verified: whether an OAuth app created in one organisation can be authorised for your other organisations without
publishing it. If the authorise screen does not offer an organisation, check the app's publishing settings in the
Supabase dashboard.

## 2. Connect each organisation with OAuth

OAuth holds one organisation per Supabase user at a time (see above); for several, use an access token.

1. Sign in at `/connect`. With the client id set, the page shows **Add a Supabase organisation**.
2. Type a label (`^[a-z][a-z0-9-]{0,23}$`) and, optionally, the organisation's slug (the part after `/org/` in the
   dashboard URL). The slug pre-selects the organisation on Supabase's screen and pins the label to it.
3. Click **Connect Supabase**, choose the organisation on Supabase's screen and approve.
4. Repeat for every organisation, each under its own label.

The same flow can be started directly: `/connect/supabase/start?label=db-main&org=<slug>`.

After the code exchange Crossdrive lists the organisations the token can see and binds the label to the one you asked
for, or to the only one when you gave no slug. If the token covers several organisations and no slug was given, or the
slug is not among them, nothing is stored and the new authorisation is revoked. A label is never rebound to another
organisation: disconnect it and connect a new label instead. **Reconnect** on the card keeps the label's level.

## Levels

Each Supabase label has a level, enforced by the server and read fresh from storage before every Management API call.
Change it on the label's card on `/connect`; it applies to the next call on every instance.

| Level | Tools |
|---|---|
| `read` (default for a new connection) | `supabase_projects`, `supabase_project`, `supabase_tables`, `supabase_extensions`, `supabase_migrations`, `supabase_query`, `supabase_logs`, `supabase_advisors`, `supabase_api_info`, `supabase_types` |
| `write` | adds `supabase_execute_sql`, `supabase_apply_migration` |
| `manage` | adds `supabase_create_project`, `supabase_pause_project`, `supabase_restore_project` |

**SQL at level `write` can still drop tables and delete rows.** Crossdrive cannot undo SQL, which is why `write` is off
by default. No level, and no tool, deletes a project, branch, organisation or backup.

Read-only MCP tokens (`CROSSDRIVE_READONLY_TOKENS`, or a client downgraded to read-only on the consent screen) only
ever get the read-level tools, whatever the label's level.

## Tokens

- The refresh token is stored encrypted in the account record, like every other provider's. Access tokens live in
  memory only.
- When Supabase returns a new refresh token on refresh, Crossdrive saves it before using the access token. The save
  only replaces the token the refresh used (compare-and-set), so it cannot undo a level change made in between, and a
  token another instance saved meanwhile wins. If the save fails, the instance keeps the new token in memory, reports
  the failure, and retries on the next call; every refresh starts from the stored token and falls back to the
  in-memory one.
- `/connect` and the `status` tool check each Supabase label by refreshing its token. `/health` only counts Supabase
  labels (`supabaseAccounts`); it makes no token calls.
- **Disconnect** revokes the authorisation at Supabase (`POST /v1/oauth/revoke`) and deletes the stored token.

## Management API endpoints used

| Endpoint | Used by |
|---|---|
| `GET /v1/oauth/authorize`, `POST /v1/oauth/token`, `POST /v1/oauth/revoke` | connect, refresh, disconnect |
| `GET /v1/organizations`, `GET /v1/profile` | connect (binding; the authorising user's e-mail, best effort) |
| `GET /v1/organizations/{slug}`, `GET /v1/organizations/{slug}/projects` | `supabase_projects`, plan for `supabase_create_project` |
| `GET /v1/projects/{ref}` | `supabase_project` and the organisation check before every project call |
| `GET /v1/projects/{ref}/health` | `supabase_project` |
| `POST /v1/projects/{ref}/database/query/read-only` | `supabase_query`, `supabase_tables`, `supabase_extensions` |
| `POST /v1/projects/{ref}/database/query` | `supabase_execute_sql` |
| `GET`, `POST /v1/projects/{ref}/database/migrations` | `supabase_migrations`, `supabase_apply_migration` |
| `GET /v1/projects/{ref}/analytics/endpoints/logs` | `supabase_logs` |
| `GET /v1/projects/{ref}/advisors/security`, `.../advisors/performance` | `supabase_advisors` |
| `GET /v1/projects/{ref}/api-keys` | `supabase_api_info` (without `reveal`; secret keys are dropped) |
| `GET /v1/projects/{ref}/types/typescript` | `supabase_types` |
| `POST /v1/projects`, `POST /v1/projects/{ref}/pause`, `POST /v1/projects/{ref}/restore` | the `manage` tools |

## Environment variables

| Name | Required | Meaning |
|---|---|---|
| `CROSSDRIVE_SUPABASE_OAUTH_CLIENT_ID` | for Supabase organisations | OAuth app client id |
| `CROSSDRIVE_SUPABASE_OAUTH_CLIENT_SECRET` | for Supabase organisations | OAuth app client secret |

`CROSSDRIVE_BASE_URL` must be the public origin, because the callback URL is built from it.
