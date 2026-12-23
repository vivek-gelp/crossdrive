/**
 * Logic behind the supabase_* tools (BETA): the per-label level gate, the organisation binding, the read-only SQL
 * gate, statement fingerprints for the audit log, and the operations themselves. Tool handlers in supabase-tools.ts
 * stay thin.
 *
 * Levels (Account.mode on a Supabase label, read fresh from the store before every provider call):
 *   read   - listings, details, read-only SQL, logs, advisors, publishable keys, types (default for a new connection)
 *   write  - adds arbitrary SQL and migrations
 *   manage - adds project creation (confirmCost), pause and restore
 * No operation deletes a project, branch, organisation or backup.
 */
import { createHash, randomBytes } from "node:crypto";
import { appendAudit, type AuditEntry } from "../audit";
import { accountMode, getAccount, type Account } from "../store";
import { UNTRUSTED_DATA_NOTICE } from "../untrusted";
import { assertSupabaseAccount } from "./guards";
import { PROJECT_REF_RE, SupabaseApi, type SbApiKey, type SbOrganization, type SbProject } from "./supabase-api";
import { forgetSupabaseAccessToken, supabaseAccessToken, supabasePat } from "./supabase-auth";

export type SupabaseLevel = "read" | "write" | "manage";
const RANK: Record<SupabaseLevel, number> = { read: 0, write: 1, manage: 2 };

export function supabaseLevel(a: Pick<Account, "mode" | "provider">): SupabaseLevel {
  const m = accountMode({ ...a, provider: "supabase" });
  return m === "approve" ? "read" : m;
}

export interface SupabaseCtx {
  account: Account;
  org: { slug: string; name: string };
  api: SupabaseApi;
}

let apiFactory: ((account: Account) => SupabaseApi) | undefined;

/** Test seam: build the API client differently (the default uses the label's OAuth token). */
export function setSupabaseApiFactory(f: ((account: Account) => SupabaseApi) | undefined) {
  apiFactory = f;
}

/**
 * Context for one supabase_* call. The record is read fresh from the store (never the per-instance cache), so a level
 * change or a disconnect on /connect applies at once; the level is checked before any Management API call.
 */
export async function supabaseCtx(label: string, need: SupabaseLevel, tool: string): Promise<SupabaseCtx> {
  const account = await getAccount(label, { fresh: true });
  assertSupabaseAccount(account);
  const level = supabaseLevel(account);
  if (RANK[level] < RANK[need]) {
    throw new Error(`${tool} needs level "${need}" but ${label} is at level "${level}"; nothing was done. The owner can change the level on /connect.`);
  }
  const org = account.supabaseOrg;
  if (!org?.slug) throw new Error(`${label} has no Supabase organisation recorded; reconnect it on /connect.`);
  return { account, org, api: apiFactory ? apiFactory(account) : new SupabaseApi(() => supabaseAccessToken(account), supabasePat(account) ? undefined : () => forgetSupabaseAccessToken(account.label)) };
}

/** The project, after checking it belongs to the label's organisation. Throws (and nothing else runs) otherwise. */
export async function projectInOrg(c: SupabaseCtx, ref: string): Promise<SbProject> {
  if (!PROJECT_REF_RE.test(ref)) throw new Error(`"${ref}" is not a project ref (20 lower-case letters)`);
  const p = await c.api.getProject(ref);
  if (!p || p.organization_slug !== c.org.slug) {
    throw new Error(
      `Project ${ref} is not in organisation ${c.org.slug}, the only organisation ${c.account.label} is bound to; nothing was done. Use the label connected to that project's organisation.`,
    );
  }
  return p;
}

// ---- SQL text helpers --------------------------------------------------------------

/**
 * The statement with comments, string literals, dollar-quoted bodies and quoted identifiers blanked out, so keyword
 * checks only see SQL syntax. Unterminated quotes or comments are an error (they hide the rest of the statement).
 */
export function stripSql(sql: string): string {
  let out = "";
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const ch = sql[i]!;
    const next = sql[i + 1];
    if (ch === "-" && next === "-") {
      const end = sql.indexOf("\n", i);
      i = end < 0 ? n : end;
      out += " ";
      continue;
    }
    if (ch === "/" && next === "*") {
      let depth = 1;
      let j = i + 2;
      while (j < n && depth > 0) {
        if (sql[j] === "/" && sql[j + 1] === "*") {
          depth++;
          j += 2;
        } else if (sql[j] === "*" && sql[j + 1] === "/") {
          depth--;
          j += 2;
        } else j++;
      }
      if (depth > 0) throw new Error("unterminated /* comment */");
      i = j;
      out += " ";
      continue;
    }
    if (ch === "'" || ch === '"') {
      const backslash = ch === "'" && /[eE]/.test(sql[i - 1] ?? "") && !/\w/.test(sql[i - 2] ?? "");
      let j = i + 1;
      for (;;) {
        if (j >= n) throw new Error(`unterminated ${ch === "'" ? "string literal" : "quoted identifier"}`);
        if (backslash && sql[j] === "\\") {
          j += 2;
          continue;
        }
        if (sql[j] === ch) {
          if (sql[j + 1] === ch) {
            j += 2;
            continue;
          }
          break;
        }
        j++;
      }
      i = j + 1;
      out += ch === "'" ? " '' " : " q ";
      continue;
    }
    if (ch === "$") {
      const m = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i));
      if (m && !/\w/.test(sql[i - 1] ?? "")) {
        const tag = m[0];
        const end = sql.indexOf(tag, i + tag.length);
        if (end < 0) throw new Error("unterminated dollar-quoted string");
        i = end + tag.length;
        out += " '' ";
        continue;
      }
    }
    out += ch;
    i++;
  }
  return out;
}

/** Statements of the stripped text, trimmed, empty ones dropped. */
function statements(stripped: string): string[] {
  return stripped
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean);
}

const READ_START = new Set(["select", "with", "show", "explain", "values", "table"]);
const WRITE_WORDS = [
  "insert", "update", "delete", "merge", "upsert", "drop", "alter", "create", "truncate", "grant", "revoke", "copy", "vacuum",
  "analyze", "analyse", "reindex", "cluster", "refresh", "call", "lock", "comment", "set", "reset", "begin", "commit",
  "rollback", "savepoint", "prepare", "execute", "deallocate", "listen", "notify", "unlisten", "discard", "into", "checkpoint",
  "reassign",
];
const WRITE_RE = new RegExp(`\\b(${WRITE_WORDS.join("|")})\\b`, "i");
/** Functions with side effects (or that read server files, sleep, or reach the network) that a SELECT can call. */
const SIDE_EFFECT_FN_RE =
  /\b(pg_terminate_backend|pg_cancel_backend|set_config|nextval|setval|pg_reload_conf|pg_rotate_logfile|pg_switch_wal|pg_create_restore_point|pg_promote|pg_sleep\w*|pg_advisory\w*|pg_try_advisory\w*|lo_\w+|dblink\w*|pg_read_file|pg_read_binary_file|pg_ls_\w+|pg_stat_file|pg_file_write|http_\w+|http|pg_notify|txid_current|pg_current_xact_id)\s*\(/i;

/**
 * Second gate for supabase_query (the first is the API's read-only endpoint, which runs as supabase_read_only_user):
 * exactly one statement that starts with SELECT, WITH, SHOW, EXPLAIN, VALUES or TABLE and contains no data- or
 * schema-changing keyword (outside literals, comments and quoted identifiers) and no side-effect function. Errs on
 * the side of refusing: a column literally named e.g. "comment" must be written as a quoted identifier.
 */
export function assertReadOnlySql(sql: string): void {
  let stripped: string;
  try {
    stripped = stripSql(sql);
  } catch (e) {
    throw new Error(`supabase_query refused the statement: ${e instanceof Error ? e.message : String(e)}`);
  }
  const stmts = statements(stripped);
  const refuse = (why: string) =>
    new Error(`supabase_query runs read-only statements only; refused: ${why}. Nothing was run. Use supabase_execute_sql on a label at level "write" to change data.`);
  if (stmts.length === 0) throw refuse("the statement is empty");
  if (stmts.length > 1) throw refuse("more than one statement (send one SELECT at a time)");
  const s = stmts[0]!;
  const first = (/^[a-z]+/i.exec(s)?.[0] ?? "").toLowerCase();
  if (!READ_START.has(first)) throw refuse(`it starts with ${first ? first.toUpperCase() : "something other than a keyword"}, not SELECT, WITH, SHOW, EXPLAIN, VALUES or TABLE`);
  const w = WRITE_RE.exec(s);
  if (w) throw refuse(`it contains ${w[1]!.toUpperCase()} (quote an identifier with that name, like "${w[1]!.toLowerCase()}")`);
  const f = SIDE_EFFECT_FN_RE.exec(s);
  if (f) throw refuse(`it calls ${f[1]}(), which has side effects or reaches outside the database`);
}

const KIND_WORDS = new Set([
  "table", "index", "view", "function", "procedure", "schema", "extension", "policy", "trigger", "type", "role", "sequence",
  "materialized", "or", "unique", "publication", "domain", "database", "column", "constraint", "default", "privileges",
]);

export interface SqlFingerprint {
  sha256: string;
  length: number;
  statements: number;
  /** Leading keyword(s) of each statement, e.g. ["CREATE TABLE", "INSERT"]; never names or values. */
  keywords: string[];
}

/** What the audit log records about a statement instead of its text. */
export function sqlFingerprint(sql: string): SqlFingerprint {
  let stmts: string[];
  try {
    stmts = statements(stripSql(sql));
  } catch {
    stmts = [sql.trim()];
  }
  const keywords = stmts.slice(0, 20).map((s) => {
    const words = s.split(/\s+/).map((x) => (/^[a-z]+/i.exec(x)?.[0] ?? "").toLowerCase());
    const head = words[0] ?? "";
    if (!/^[a-z]+$/.test(head)) return "?";
    const second = words[1] ?? "";
    return (["create", "drop", "alter", "grant", "revoke", "comment"].includes(head) && KIND_WORDS.has(second) ? `${head} ${second}` : head).toUpperCase();
  });
  return { sha256: createHash("sha256").update(sql).digest("hex"), length: sql.length, statements: stmts.length, keywords };
}

// ---- result shaping -------------------------------------------------------------------

/** Database rows, log lines and catalog names are untrusted content: always returned under the notice. */
export function asData<T extends Record<string, unknown>>(fields: T): T & { notice: string } {
  return { notice: UNTRUSTED_DATA_NOTICE, ...fields };
}

function rowsOf(result: unknown): unknown[] {
  if (Array.isArray(result)) return result;
  if (result && typeof result === "object" && Array.isArray((result as { result?: unknown }).result)) return (result as { result: unknown[] }).result;
  return result === null || result === undefined ? [] : [result];
}

function jwtRole(token: string): string | undefined {
  const parts = token.split(".");
  if (parts.length !== 3) return undefined;
  try {
    const payload = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")) as { role?: unknown };
    return typeof payload.role === "string" ? payload.role : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Only keys meant for browsers: new publishable keys and the legacy anon key. Secret keys, the legacy service_role key
 * and anything that looks like one (sb_secret_ prefix, a JWT whose role is not anon) are dropped.
 */
export function publishableKeys(keys: SbApiKey[]): { name: string; type: string; api_key: string; description?: string }[] {
  return (keys ?? [])
    .filter((k) => k.type === "publishable" || (k.type === "legacy" && k.name === "anon"))
    .filter((k) => typeof k.api_key === "string" && k.api_key.length > 0)
    .filter((k) => !k.api_key!.startsWith("sb_secret_"))
    .filter((k) => k.type !== "legacy" || jwtRole(k.api_key!) === "anon")
    .map((k) => ({ name: k.name, type: k.type!, api_key: k.api_key!, ...(k.description ? { description: k.description } : {}) }));
}

// ---- audit --------------------------------------------------------------------------------

async function audit(c: SupabaseCtx, actor: string, e: Omit<AuditEntry, "ts" | "id" | "account" | "actor">) {
  return appendAudit({ account: c.account.label, actor, ...e, note: `org=${c.org.slug}${e.note ? `; ${e.note}` : ""}` });
}

// ---- read operations -------------------------------------------------------------------

export async function listProjects(c: SupabaseCtx) {
  const [org, projects] = await Promise.all([c.api.getOrganization(c.org.slug).catch(() => undefined as SbOrganization | undefined), c.api.listOrgProjects(c.org.slug)]);
  return {
    account: c.account.label,
    organization: { slug: c.org.slug, name: org?.name ?? c.org.name, ...(org?.plan ? { plan: org.plan } : {}) },
    projects: projects.map((p) => ({ ref: p.ref, name: p.name, region: p.region, status: p.status, ...(p.is_branch ? { isBranch: true } : {}), createdAt: p.inserted_at })),
  };
}

export const HEALTH_SERVICES = ["auth", "db", "pooler", "realtime", "rest", "storage"] as const;

export async function projectDetails(c: SupabaseCtx, ref: string) {
  const p = await projectInOrg(c, ref);
  let health: unknown;
  let healthError: string | undefined;
  try {
    health = (await c.api.health(ref, [...HEALTH_SERVICES])) ?? [];
  } catch (e) {
    healthError = e instanceof Error ? e.message : String(e);
  }
  return {
    account: c.account.label,
    organization: c.org.slug,
    project: { ref: p.ref, name: p.name, region: p.region, status: p.status, createdAt: p.created_at, database: p.database },
    ...(health !== undefined ? { health } : {}),
    ...(healthError ? { healthError } : {}),
  };
}

/** Read-only SQL: both gates (ours, then the API's read-only endpoint). */
export async function readQuery(c: SupabaseCtx, ref: string, sql: string) {
  assertReadOnlySql(sql);
  await projectInOrg(c, ref);
  const rows = rowsOf(await c.api.readOnlyQuery(ref, sql));
  return asData({ account: c.account.label, project: ref, rowCount: rows.length, rows });
}

const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_$]{0,62}$/;

export function schemaList(schemas: string[]): string {
  for (const s of schemas) if (!IDENT_RE.test(s)) throw new Error(`"${s}" is not a schema name`);
  return schemas.map((s) => `'${s}'`).join(", ");
}

export function tablesSql(schemas: string[]): string {
  return (
    "select c.table_schema as schema, c.table_name as table, " +
    "json_agg(json_build_object('name', c.column_name, 'type', c.data_type, 'nullable', c.is_nullable = 'YES', 'default', c.column_default) order by c.ordinal_position) as columns " +
    "from information_schema.columns c join information_schema.tables t on t.table_schema = c.table_schema and t.table_name = c.table_name and t.table_type = 'BASE TABLE' " +
    `where c.table_schema in (${schemaList(schemas)}) group by c.table_schema, c.table_name order by 1, 2`
  );
}

export const EXTENSIONS_SQL =
  "select e.extname as name, e.extversion as version, n.nspname as schema from pg_catalog.pg_extension e join pg_catalog.pg_namespace n on n.oid = e.extnamespace order by 1";

export async function listTables(c: SupabaseCtx, ref: string, schemas: string[]) {
  const r = await readQuery(c, ref, tablesSql(schemas));
  return asData({ account: c.account.label, project: ref, schemas, tables: r.rows });
}

export async function listExtensions(c: SupabaseCtx, ref: string) {
  const r = await readQuery(c, ref, EXTENSIONS_SQL);
  return asData({ account: c.account.label, project: ref, extensions: r.rows });
}

export async function listMigrations(c: SupabaseCtx, ref: string) {
  await projectInOrg(c, ref);
  return asData({ account: c.account.label, project: ref, migrations: (await c.api.listMigrations(ref)) ?? [] });
}

/** Log sources of the Logs Explorer, by the service name the tool accepts. */
export const LOG_SOURCES = {
  api: "edge_logs",
  postgres: "postgres_logs",
  auth: "auth_logs",
  storage: "storage_logs",
  realtime: "realtime_logs",
  "edge-function": "function_edge_logs",
  "edge-function-console": "function_logs",
  postgrest: "postgrest_logs",
  pooler: "supavisor_logs",
} as const;
export type LogService = keyof typeof LOG_SOURCES;

export function logsSql(service: LogService, limit: number): string {
  return `select id, timestamp, event_message from ${LOG_SOURCES[service]} order by timestamp desc limit ${Math.max(1, Math.min(1000, Math.floor(limit)))}`;
}

export async function fetchLogs(c: SupabaseCtx, ref: string, service: LogService, minutes: number, limit: number, now = new Date()) {
  await projectInOrg(c, ref);
  const start = new Date(now.getTime() - minutes * 60_000).toISOString();
  const r = await c.api.logs(ref, logsSql(service, limit), start, now.toISOString());
  if (r?.error) throw new Error(`Supabase logs query failed: ${typeof r.error === "string" ? r.error : JSON.stringify(r.error).slice(0, 300)}`);
  const lines = r?.result ?? [];
  return asData({ account: c.account.label, project: ref, service, from: start, to: now.toISOString(), count: lines.length, lines });
}

export async function advisors(c: SupabaseCtx, ref: string, kind: "security" | "performance") {
  await projectInOrg(c, ref);
  const r = await c.api.advisors(ref, kind);
  return asData({ account: c.account.label, project: ref, kind, lints: r?.lints ?? [] });
}

export async function apiInfo(c: SupabaseCtx, ref: string) {
  await projectInOrg(c, ref);
  const keys = publishableKeys(await c.api.apiKeys(ref));
  return {
    account: c.account.label,
    project: ref,
    url: `https://${ref}.supabase.co`,
    publishableKeys: keys,
    note: "Only browser-safe keys are returned (publishable keys and the legacy anon key). Secret and service-role keys, JWT secrets and database passwords are never returned by Crossdrive.",
  };
}

export async function typescriptTypes(c: SupabaseCtx, ref: string, schemas: string[]) {
  schemaList(schemas);
  await projectInOrg(c, ref);
  const r = await c.api.typescriptTypes(ref, schemas);
  return asData({ account: c.account.label, project: ref, schemas, types: r?.types ?? "" });
}

// ---- write operations ------------------------------------------------------------------

export async function executeSql(c: SupabaseCtx, ref: string, sql: string, dryRun: boolean, actor: string) {
  await projectInOrg(c, ref);
  const fp = sqlFingerprint(sql);
  if (dryRun) return { dryRun: true, account: c.account.label, project: ref, wouldRun: sql, statement: fp, note: "Nothing was run." };
  const rows = rowsOf(await c.api.query(ref, sql));
  const entry = await audit(c, actor, { tool: "supabase_execute_sql", project: ref, sql: fp });
  return asData({ account: c.account.label, project: ref, statement: fp, rowCount: rows.length, rows, auditId: entry.id });
}

export const MIGRATION_NAME_RE = /^[a-z0-9_]{1,100}$/;

export async function applyMigration(c: SupabaseCtx, ref: string, name: string, sql: string, dryRun: boolean, actor: string) {
  if (!MIGRATION_NAME_RE.test(name)) throw new Error("name must be snake_case: lower-case letters, digits and underscores (max 100)");
  await projectInOrg(c, ref);
  const fp = sqlFingerprint(sql);
  const existing = (await c.api.listMigrations(ref)) ?? [];
  const already = existing.filter((m) => m.name === name).map((m) => m.version);
  if (dryRun) {
    return {
      dryRun: true,
      account: c.account.label,
      project: ref,
      migration: name,
      wouldRun: sql,
      statement: fp,
      ...(already.length ? { warning: `A migration named ${name} was already applied (version ${already.join(", ")}).` } : {}),
      note: "Nothing was run.",
    };
  }
  const result = await c.api.applyMigration(ref, name, sql, `crossdrive-${createHash("sha256").update(`${ref}\n${name}\n${sql}`).digest("hex").slice(0, 32)}`);
  const entry = await audit(c, actor, { tool: "supabase_apply_migration", project: ref, name, sql: fp });
  return { account: c.account.label, project: ref, migration: name, statement: fp, applied: true, result: result ?? undefined, auditId: entry.id };
}

// ---- manage operations -------------------------------------------------------------------

export const REGIONS = [
  "us-east-1", "us-east-2", "us-west-1", "us-west-2", "ap-east-1", "ap-southeast-1", "ap-northeast-1", "ap-northeast-2",
  "ap-southeast-2", "eu-west-1", "eu-west-2", "eu-west-3", "eu-north-1", "eu-central-1", "eu-central-2", "ca-central-1",
  "ap-south-1", "sa-east-1",
] as const;

function billingNote(plan: string | undefined): string {
  if (!plan) return "The organisation's plan could not be read: assume the new project is billed.";
  if (plan === "free") return "The organisation is on the free plan: the project itself is not billed, but the plan allows only a few active projects.";
  return `The organisation is on the ${plan} plan: a new project adds compute charges to its bill.`;
}

export async function createProject(c: SupabaseCtx, a: { name: string; region: string; dryRun: boolean; confirmCost?: boolean }, actor: string) {
  const org = await c.api.getOrganization(c.org.slug);
  const plan = org?.plan;
  const plannedFor = { account: c.account.label, organization: c.org.slug, name: a.name, region: a.region };
  if (a.dryRun) {
    return { dryRun: true, wouldCreate: plannedFor, organizationPlan: plan ?? "unknown", billing: billingNote(plan), next: "To create it, call again with dryRun=false and confirmCost=true.", note: "Nothing was created." };
  }
  if (a.confirmCost !== true) {
    throw new Error(`Nothing was created: supabase_create_project needs confirmCost=true. ${billingNote(plan)} Run it with dryRun=true first to see the plan.`);
  }
  // A strong random password the server never stores or returns; the owner resets it in the dashboard when needed.
  const dbPass = randomBytes(24).toString("base64url");
  const p = await c.api.createProject({ name: a.name, organization_slug: c.org.slug, db_pass: dbPass, region_selection: { type: "specific", code: a.region } });
  const entry = await audit(c, actor, { tool: "supabase_create_project", project: p?.ref, name: a.name, region: a.region, note: `plan=${plan ?? "unknown"}` });
  return {
    created: true,
    ...plannedFor,
    project: { ref: p?.ref, name: p?.name, region: p?.region, status: p?.status },
    organizationPlan: plan ?? "unknown",
    note: "A random database password was set and is not stored or shown; reset it in the Supabase dashboard (Project Settings, Database) when you need it.",
    auditId: entry.id,
  };
}

export async function pauseOrRestore(c: SupabaseCtx, ref: string, action: "pause" | "restore", dryRun: boolean, actor: string) {
  const p = await projectInOrg(c, ref);
  const info = { account: c.account.label, project: ref, name: p.name, region: p.region, status: p.status };
  if (dryRun) return { dryRun: true, would: action, ...info, note: "Nothing was changed." };
  if (action === "pause") await c.api.pauseProject(ref);
  else await c.api.restoreProject(ref);
  const entry = await audit(c, actor, { tool: action === "pause" ? "supabase_pause_project" : "supabase_restore_project", project: ref, name: p.name, region: p.region });
  return { done: true, action, ...info, note: action === "pause" ? "Pausing takes a few minutes; supabase_restore_project brings it back." : "Restoring takes a few minutes; check with supabase_project.", auditId: entry.id };
}
