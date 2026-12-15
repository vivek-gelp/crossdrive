/**
 * The service kit's declarations. A service (GitHub, Slack, ...) is one `ServiceDef`: what it is, how it is
 * connected, which hosts it may talk to, how to check a credential, and its tools. Every safety rule (label and
 * provider checks, the account's level read fresh, dryRun, audit, untrusted-content wrapping, truncation, the
 * guarded fetch) is applied by the registrar (registrar.ts), never by the service module.
 *
 * Service modules import only this file and http.ts, so the registry (index.ts) can be imported from anywhere
 * without an import cycle.
 */
import type { z } from "zod";
import type { ServiceApi } from "./http";
import type { ServiceRpc } from "./rpc";
import type { MediaKit } from "./args";

export type ServiceCategory = "Files & mail" | "Code" | "Work tools" | "Social & messaging" | "Money" | "Data";
export const SERVICE_CATEGORIES: readonly ServiceCategory[] = ["Files & mail", "Work tools", "Social & messaging", "Code", "Money", "Data"];

export type ToolLevel = "read" | "write";

/**
 * The level of a kit account, widening left to right: "read" (the default) runs read tools only; "approve" accepts write
 * tools, runs their plan() and queues them in the outbox (outbox.ts) until the owner approves on /outbox; "write" runs
 * them directly.
 */
export type ServiceLevel = "read" | "approve" | "write";
export const SERVICE_LEVELS: readonly ServiceLevel[] = ["read", "approve", "write"];

/** What a stored account holds for a service, as handed to `verify`, `headers` and the tools. */
export interface ServiceCreds {
  /** Secret fields (tokens, API keys). Never logged, audited, echoed or put in an error. */
  secrets: Record<string, string>;
  /** Non-secret fields (site URL, e-mail) and values an oauth service stored at connect time (tenant id). */
  config: Record<string, string>;
  /** OAuth services: a current access token (the kit refreshes it). */
  accessToken?: string;
}

/** One field of a token service's connect form. */
export interface TokenField {
  /** Form field name and key in secrets/config: lower camelCase, never "label", "csrf" or "reconnect". */
  name: string;
  label: string;
  /** Secret fields are stored with the account's encrypted secrets and rendered as password inputs. */
  secret: boolean;
  placeholder?: string;
  /** Whole-value check, applied after trimming. */
  pattern?: RegExp;
  /** Plain words shown when the value does not match `pattern`. */
  patternHint?: string;
  /** One line under the field. */
  help?: string;
  optional?: boolean;
  /** Input type for non-secret fields (default text). */
  inputType?: "text" | "email" | "url";
}

/** Plain-words guidance shown on /connect and in docs. */
export interface ConnectGuide {
  /** Where the admin creates the token or registers the app. */
  createUrl: string;
  /** Short numbered steps. */
  steps: string[];
  /** Minimal permissions for the read level. */
  readPermissions: string[];
  /** What to add for the write level. */
  writePermissions: string[];
}

/** The admin pastes credentials on /connect. No server environment variables: always ready to connect. */
export interface TokenAuth extends ConnectGuide {
  kind: "token";
  fields: TokenField[];
  /** Request headers that authenticate a call (e.g. `{ Authorization: "Bearer ..." }`). Return {} when pathSecret carries it. */
  headers(creds: ServiceCreds): Record<string, string>;
  /**
   * APIs that take the credential in the URL path (Telegram: `https://api.telegram.org/bot<token>/getMe`): the path
   * segment(s) to insert between apiBase and every relative path, e.g. `(c) => `bot${c.secrets.token}``. The value must
   * consist of secret fields only; it is redacted from every error, and readOnlyPosts match the pathname without it.
   * Tools never see it: they call `ctx.api.get("getMe")`.
   */
  pathSecret?(creds: ServiceCreds): string;
  /**
   * Short-lived credentials made from the pasted secrets (Bluesky: an app password becomes a session token). The kit calls
   * it lazily before the first request and again once `ttlSec` has passed, with a client that sends no auth headers and
   * may only GET, HEAD and POST to the service's `readOnlyPosts` (list the session endpoint there). The headers it returns
   * go on every request; the result is cached in memory per set of credentials, and `redact` values are scrubbed from errors.
   */
  session?(api: ServiceApi, creds: ServiceCreds): Promise<{ headers: Record<string, string>; ttlSec: number; redact?: string[] }>;
}

/** What an OAuth token request gives back (kit side: oauth.ts). */
export interface OAuthTokenSet {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
  /** LinkedIn: seconds until the refresh token itself expires (it is not extended by refreshing). */
  refresh_token_expires_in?: number;
  scope?: string;
  /** Anything else the token endpoint returned (Notion: workspace_id, workspace_name, bot_id), for onConnect. */
  [extra: string]: unknown;
}

/**
 * The only network access an OAuth service's token hooks (afterExchange, refreshAccessToken) get: HTTPS GETs to the
 * host of its `tokenUrl`, with the app's client id and secret to put in the query where the service wants them. Errors
 * are redacted.
 */
export interface OAuthCall {
  clientId: string;
  clientSecret: string;
  get(url: string, query: Record<string, string>): Promise<Record<string, unknown>>;
}

/** OAuth 2.0 authorisation code flow with a registered app (Xero, QuickBooks, ...). */
export interface OAuthAuth extends ConnectGuide {
  kind: "oauth";
  authorizeUrl: string;
  tokenUrl: string;
  /** RFC 7009-style revoke endpoint taking the refresh token, when the service has one. */
  revokeUrl?: string;
  /** Body of the revoke call: "form" (default, `token` and `token_type_hint`) or "json" (`{"token": ...}`, Intuit). */
  revokeBody?: "form" | "json";
  /** Which token the revoke endpoint takes: the refresh token (default) or a current access token (Notion). */
  revokeToken?: "refresh" | "access";
  scopes: string[];
  /** Default " ". */
  scopeSeparator?: string;
  /** Send an S256 code challenge (and the verifier at exchange). */
  pkce: boolean;
  /** How the client authenticates at the token endpoint. */
  clientAuth: "basic" | "body";
  /** Body of the token calls (exchange and refresh): "form" (default, RFC 6749) or "json" (Notion). */
  tokenBody?: "form" | "json";
  /** Extra headers on the token calls (Notion requires its `Notion-Version`). */
  tokenHeaders?: Record<string, string>;
  /** Unprefixed keys of the app's client id and secret, read as CROSSDRIVE_<key> (legacy VAULT_<key> too). */
  env: { clientId: string; clientSecret: string };
  /** Extra authorise query parameters (e.g. `{ prompt: "consent" }`). */
  authorizeParams?: Record<string, string>;
  /** Default: `Authorization: Bearer <accessToken>`. */
  headers?(creds: ServiceCreds): Record<string, string>;
  /**
   * After the code exchange: values to keep in the account's config (a tenant or realm id from the callback query or
   * a connections call). Runs with an api that may only read. `target` is the owner's choice from `connectTarget`
   * (absent when none was given), carried through the signed state.
   */
  onConnect?(api: ServiceApi, ctx: { params: URLSearchParams; tokens: OAuthTokenSet & Record<string, unknown>; target?: string }): Promise<Record<string, string>>;
  /**
   * One extra, non-secret choice the owner makes before the sign-in (which LinkedIn page a label posts as), shown as a
   * field on /connect and passed to `onConnect` as `target`. A reconnect without one reuses the stored config.target.
   */
  connectTarget?: { label: string; placeholder: string; help: string; pattern: RegExp; patternHint: string };
  /**
   * Services whose apps may not get a refresh token (LinkedIn without programmatic refresh): store the access token
   * itself, encrypted with the account, until it expires; the card then counts down to the reconnect.
   */
  allowNoRefreshToken?: boolean;
  /**
   * Record config.reconnectBy at connect time (the refresh token's lifetime, or the access token's when there is no
   * refresh token), so status and /connect can say "reconnect in N days" and flag it under 10 days.
   */
  trackReconnect?: boolean;
  /**
   * A further token step right after the code exchange (Threads: the short-lived token becomes a 60-day one). Gets the
   * exchange's tokens and returns the tokens to keep. Used only at connect.
   */
  afterExchange?(tokens: OAuthTokenSet, call: OAuthCall): Promise<OAuthTokenSet>;
  /**
   * For services without refresh tokens that renew the access token itself (Threads: a long-lived token can be
   * refreshed once it is 24 hours old and before it expires). Used with allowNoRefreshToken and trackReconnect: on use,
   * once the token is `minAgeMs` old (and unexpired), `refresh` makes a new one; the kit stores it with its new expiry
   * (compare-and-set) and keeps the current token if the refresh fails while it is still valid.
   */
  refreshAccessToken?: { minAgeMs: number; refresh(accessToken: string, call: OAuthCall): Promise<OAuthTokenSet> };
}

/**
 * A sign-in that takes several steps on the service's own admin pages (Telegram user accounts: phone, login code,
 * two-step password). The card links to `startPath` with `?label=`; those pages store the account through the kit
 * (connect.ts `storeConnectedService`). Off by default: the card shows Needs setup until `CROSSDRIVE_<enableEnv>` is
 * exactly "1".
 */
export interface StepsAuth extends ConnectGuide {
  kind: "steps";
  /** Admin page that runs the sign-in, e.g. "/connect/telegramuser". */
  startPath: string;
  /** Unprefixed flag key, read as CROSSDRIVE_<key> (legacy VAULT_<key>); the service is offered only when it is "1". */
  enableEnv: string;
}

export type ServiceAuth = TokenAuth | OAuthAuth | StepsAuth;

/** What ServiceDef.adminDetails shows on the card: a heading, plain words and name/value rows (values as code). */
export interface AdminDetails {
  title: string;
  note?: string;
  items: { name: string; value: string }[];
}

/** One connection of a non-HTTP service (see RpcTransport). Operation names and params are the service's own. */
export interface RpcConnection {
  call(method: string, params: Record<string, unknown>): Promise<unknown>;
  close(): Promise<void>;
}

/**
 * For services that do not speak HTTP (Telegram user accounts over MTProto). The kit opens one connection per tool
 * call (lazily, on the first operation), hands tools a guarded `ctx.rpc` (rpc.ts) and closes it when the call ends.
 * Every operation is declared here by name: read tools, plan() and verify() can call `read` operations only; a write
 * tool's run() also `write` ones; `revoke` operations only the kit's disconnect path. The service still declares
 * `apiHosts: []`, so its HTTP client refuses every request.
 */
export interface RpcTransport {
  /** Protocol name for messages, e.g. "MTProto". */
  name: string;
  read: readonly string[];
  write: readonly string[];
  revoke?: readonly string[];
  /** The real connection (the guarded module in the service's folder). Tests replace it with setRpcOpener(). */
  open(creds: ServiceCreds): Promise<RpcConnection>;
}

/**
 * An endpoint that READS over POST (Notion search and database query, HubSpot CRM search, a GraphQL endpoint for
 * queries). The read-only client (read tools, plan(), verify) refuses every POST except to an allowed API host AND a
 * path listed here. List ONLY endpoints that never change data: a listed path is callable by every read tool, on
 * read-level accounts and in dry runs.
 */
export interface ReadOnlyPost {
  /**
   * Matched against the full URL pathname (including any base path, e.g. "/v1/search" when apiBase is
   * "https://api.notion.com/v1"). A string must equal the pathname exactly (no prefix matching); a RegExp is tested
   * against it, so anchor it (`/^\/v1\/databases\/[0-9a-f-]+\/query$/`) and give it no g or y flag.
   */
  path: string | RegExp;
  /**
   * A GraphQL endpoint: the body must be one JSON object whose `query` holds only query operations (named or the
   * `{ ... }` shorthand) and fragments. Any mutation, subscription or unparseable document is refused. Needs a
   * string path.
   */
  graphql?: boolean;
}

/** What `verify` reports: shown on /connect and in status. */
export interface ServiceIdentity {
  /** Login, e-mail or bot name the credential acts as. */
  identity: string;
  /** Workspace, organisation or site, when there is one. */
  detail?: string;
  /** Scopes or permissions the service reported for the credential, when it does. */
  scopes?: string[];
  /**
   * Non-secret config discovered while verifying (the one Page a token sees), stored with the account at connect time.
   * Keys the owner entered win; keys may not be secret field names; values are short strings. Ignored by status checks.
   */
  config?: Record<string, string>;
}

/** What a write tool would do, for dryRun and the audit summary. */
export type Plan = string | { summary: string; details?: Record<string, unknown> };

/** Fields a write tool adds to its audit entry. Ids, titles and targets only: never bodies, content or credentials. */
export interface AuditFields {
  /** What was acted on: `owner/repo#12`, `owner/repo@branch:path`, a page id. */
  target: string;
  /** One line; defaults to the plan's summary. Capped at 300 characters. */
  summary?: string;
}

/** Handed to every tool. */
export interface ServiceCtx {
  label: string;
  /** Non-secret settings and the identity recorded at connect time. */
  config: Record<string, string>;
  identity?: string;
  /**
   * Guarded client for the service's API hosts. In read tools and in plan() it refuses every method but GET and HEAD,
   * and POSTs to the service's declared `readOnlyPosts`.
   */
  api: ServiceApi;
  /** Transport services only (ServiceDef.transport): the guarded connection, read-only in read tools and plan(). */
  rpc?: ServiceRpc;
  /**
   * Write tools only: media given by URL or as a Google Drive file (args.ts mediaArg, media.ts). In plan() it can only
   * describe(); publicUrl() and open() work in run() only, so nothing is copied or made public before the real send.
   */
  media?: MediaKit;
  /**
   * The ServiceDef.options the owner turned on for this account on /connect (ids). A tool that gates only some of its
   * arguments on an option checks it here (in plan(), so dry runs and queueing refuse too); whole tools use `option`.
   */
  options?: readonly string[];
}

/**
 * An extra capability of a service that the owner turns on per account on /connect, beyond its level (merging pull
 * requests, running workflows). Off by default, and no MCP tool can turn one on. A write tool that declares `option`
 * is refused before any request while the option is off; the level (read, approve, write) still applies on top.
 */
export interface ServiceOption {
  /** Lower-case letters, digits and hyphens; stored on the account. */
  id: string;
  /** Short name for the checkbox, e.g. "Merge pull requests". */
  title: string;
  /** One or two plain sentences: what turning it on allows, and what still stops it. */
  description: string;
  /** Extra credential permissions it needs (shown on /connect and in the docs). */
  permissions?: string[];
}

type Args<S extends z.ZodRawShape> = z.infer<z.ZodObject<S>>;

interface ToolBase<S extends z.ZodRawShape> {
  /** Must start with `<service id>_` and be unique across the server. */
  name: string;
  title: string;
  description: string;
  /** Tool-specific arguments. The kit adds `account` (and `dryRun` on write tools); do not declare them. */
  input: S;
  /** Advice shown when a result is cut at ~60,000 characters. */
  pagingHint?: string;
  idempotent?: boolean;
}

export interface ReadToolDef<S extends z.ZodRawShape = z.ZodRawShape, R = unknown> extends ToolBase<S> {
  level: "read";
  run(ctx: ServiceCtx, args: Args<S>): Promise<R>;
}

export interface WriteToolDef<S extends z.ZodRawShape = z.ZodRawShape, R = unknown> extends ToolBase<S> {
  level: "write";
  /** Honest annotation: true when the change overwrites or removes something (closing an issue is reversible: false). */
  destructive?: boolean;
  /**
   * Only for a provider-side archive or trash that can be undone: allows HTTP DELETE for this tool. `restore` names
   * the provider's restore path in words (e.g. "Notion: Trash, Restore page"). Nothing may delete permanently.
   */
  deletes?: { semantic: "archive" | "trash"; restore: string };
  /**
   * True when the tool sends or publishes something other people will see (a message, a post, a pin). On a
   * write-level account it still runs directly; the kit then tells the AI client and the owner that "approve" is the
   * recommended level. Every write tool, publishing or not, is queued on an approve-level account.
   */
  publishes?: boolean;
  /**
   * The tool already schedules with the service's own argument (Facebook `schedule`, YouTube `publishAt`, Slack's
   * scheduled messages, Postiz). The kit then does not add its `sendAt` argument (scheduled sending, schedule.ts) to
   * this publishing tool; say in the description which argument schedules.
   */
  nativeSchedule?: boolean;
  /**
   * The id of a ServiceDef.options entry this tool needs. The kit refuses the tool (dry run and queueing included, and
   * again at approval) while the owner has not turned the option on for the account.
   */
  option?: string;
  /** Resolve and check everything with a read-only api; describe what would happen. Runs for dryRun, at queueing, at approval and before every run. */
  plan(ctx: ServiceCtx, args: Args<S>): Promise<Plan>;
  run(ctx: ServiceCtx, args: Args<S>): Promise<R>;
  audit(args: Args<S>, result: R): AuditFields;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyToolDef = ReadToolDef<any, any> | WriteToolDef<any, any>;

export function readTool<S extends z.ZodRawShape, R>(d: Omit<ReadToolDef<S, R>, "level">): ReadToolDef<S, R> {
  return { ...d, level: "read" };
}

export function writeTool<S extends z.ZodRawShape, R>(d: Omit<WriteToolDef<S, R>, "level">): WriteToolDef<S, R> {
  return { ...d, level: "write" };
}

export interface ServiceDef<Id extends string = string> {
  /** Also the Account.provider value and the tool-name prefix: lower-case letters and digits. */
  id: Id;
  name: string;
  category: ServiceCategory;
  /** One line: what connecting it gives the AI client. */
  blurb: string;
  beta: boolean;
  auth: ServiceAuth;
  /**
   * A second way to connect a token service: the service's own sign-in screen (Notion: a public connection). The card
   * offers both; each account remembers how it was connected (a sign-in keeps a refresh token) and is refreshed,
   * checked and revoked that way. Its client id and secret are optional: without them only the token form shows.
   */
  signIn?: OAuthAuth;
  /**
   * Config key naming the one workspace a label is tied to (Notion: "workspaceId", reported by verify or onConnect).
   * With it, a reconnect that reaches a different workspace is refused, and one that changes how the label reaches it
   * (sign-in or token, `config.credentialKind`, the identity) or cannot confirm the workspace puts the label back to
   * read only, because the new credential may see or do more than the old one.
   */
  workspaceKey?: string;
  /** Base URL relative API paths resolve against (https). */
  apiBase: string | ((config: Record<string, string>) => string);
  /** Every host the guarded fetch may reach (https only). */
  apiHosts: readonly string[] | ((config: Record<string, string>) => string[]);
  /** Endpoints that read over POST, permitted in the read-only client; see ReadOnlyPost. Omit when every read is a GET. */
  readOnlyPosts?: readonly ReadOnlyPost[];
  /** Sent on every request (API version, Accept). The kit adds a generic User-Agent. */
  defaultHeaders?: Record<string, string>;
  /**
   * True for a throttling answer that will not clear within one request (a daily limit). The kit then returns it at
   * once instead of retrying. Retry-After over 20 s is treated the same way for every service.
   */
  longRateLimit?(res: Response): boolean;
  /** A cheap whoami call proving the credential works. Read-only api (and, for transport services, read-only rpc). */
  verify(api: ServiceApi, creds: ServiceCreds, rpc?: ServiceRpc): Promise<ServiceIdentity>;
  /**
   * Revoke the credential at disconnect, where the service can. Resolves true when confirmed. Transport services get
   * an rpc that may call their `revoke` operations (and `read` ones).
   */
  revoke?(api: ServiceApi, creds: ServiceCreds, rpc?: ServiceRpc): Promise<boolean>;
  /** Services that do not speak HTTP: see RpcTransport. `apiHosts` must then be []. */
  transport?: RpcTransport;
  /**
   * A hard cap on `publishes` write tools per account, whatever the level: at most `perHour` runs in any rolling hour
   * and one per `minIntervalSec`. The kit counts runs in the store and checks before plan() (dry runs and queueing
   * included) and again right before run(); a run is counted when it starts, so a failed send still counts.
   */
  sendLimit?: { perHour: number; minIntervalSec: number };
  /** A plain warning shown on the /connect card (risks the owner must know before connecting). */
  warning?: string;
  /**
   * Owner-only setup facts for a connected account's card on /connect (a webhook URL and its verify token). Never
   * returned by any tool, never in /health or `status`. Gets the label, the stored non-secret config and the names (not
   * values) of the stored secrets.
   */
  adminDetails?(account: { label: string; config: Record<string, string>; secretNames: string[] }): AdminDetails | undefined;
  /**
   * Telegram-style APIs that answer 429 with the wait in the JSON body rather than a Retry-After header: the wait in
   * seconds, read from the parsed body. The kit then honours it like Retry-After (up to 20 s; longer fails at once).
   */
  retryAfterInBody?(body: unknown): number | undefined;
  /** Plain words per level for /connect. `approve` is optional; the kit words it from `write` when absent. */
  levels: { read: string; write: string; approve?: string };
  /** The level /connect suggests when the owner widens access: "approve" for services that publish. Default "write". */
  defaultRaiseTo?: Exclude<ServiceLevel, "read">;
  /** Optional extra capabilities the owner turns on per account on /connect; see ServiceOption. */
  options?: readonly ServiceOption[];
  /** One or two sentences for the MCP instructions when an account of the service is connected. */
  instructions: string;
  /** Docs file under docs/, e.g. "services/github.md". */
  docs: string;
  tools: AnyToolDef[];
}

/** Keeps the id's literal type, so `ServiceProviderId` (index.ts) follows the registry. */
export function defineService<const Id extends string>(d: ServiceDef<Id>): ServiceDef<Id> {
  return d;
}
