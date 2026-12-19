/**
 * The service registry: one line per service. Adding a service = a folder under src/lib/services/<id>/, one line
 * below, and docs/services/<id>.md. Nothing else: tools, /connect, status, disconnect, instructions and the
 * conformance test (conformance.test.ts) all read this list.
 */
import { github } from "./github/service";
import { slack } from "./slack/service";
import { notion } from "./notion/service";
import { linear } from "./linear/service";
import { atlassian } from "./atlassian/service";
import { hubspot } from "./hubspot/service";
import { stripe } from "./stripe/service";
import { xero } from "./xero/service";
import { quickbooks } from "./quickbooks/service";
import { telegram } from "./telegram/service";
import { telegramuser } from "./telegramuser/service";
import { whatsapp } from "./whatsapp/service";
import { facebook } from "./facebook/service";
import { instagram } from "./instagram/service";
import { youtube } from "./youtube/service";
import { postiz } from "./postiz/service";
import { linkedin } from "./linkedin/service";
import { bluesky } from "./bluesky/service";
import { mastodon } from "./mastodon/service";
import { threads } from "./threads/service";
import { matchReadOnlyPost } from "./readonly-post";
import type { ServiceDef } from "./types";

export const SERVICES = [
  github,
  slack,
  notion,
  linear,
  atlassian,
  hubspot,
  stripe,
  xero,
  quickbooks,
  telegram,
  telegramuser,
  whatsapp,
  facebook,
  instagram,
  youtube,
  postiz,
  linkedin,
  bluesky,
  mastodon,
  threads,
  // Add one line per service above this comment, e.g. `slack,` (imported from "./slack/service").
] as const satisfies readonly ServiceDef[];

/** Ids of the registered services; Account.provider accepts them next to the core providers. */
export type ServiceProviderId = (typeof SERVICES)[number]["id"];

const CORE = new Set(["google", "microsoft", "dropbox", "supabase", "hostinger"]);
/** Tool names that would read as a permanent delete. */
export const FORBIDDEN_TOOL_WORDS = /(^|_)(delete|destroy|purge|erase|wipe|drop)(_|$)/;

/** Throws when a ServiceDef breaks a kit rule that can be checked without running it. */
export function assertServiceShape(def: ServiceDef): void {
  if (!/^[a-z][a-z0-9]{1,19}$/.test(def.id) || CORE.has(def.id)) throw new Error(`service id "${def.id}" must be lower-case letters/digits and not a core provider`);
  const optionIds = new Set<string>();
  for (const o of def.options ?? []) {
    if (!/^[a-z][a-z0-9-]{1,31}$/.test(o.id)) throw new Error(`${def.id}: option id "${o.id}" must be lower-case letters, digits and hyphens`);
    if (optionIds.has(o.id)) throw new Error(`${def.id}: duplicate option ${o.id}`);
    if (!o.title.trim() || !o.description.trim()) throw new Error(`${def.id}: option ${o.id} needs a title and a description`);
    optionIds.add(o.id);
  }
  const names = new Set<string>();
  for (const t of def.tools) {
    if (!t.name.startsWith(`${def.id}_`)) throw new Error(`${def.id}: tool ${t.name} must start with ${def.id}_`);
    if (!/^[a-z][a-z0-9_]{1,63}$/.test(t.name)) throw new Error(`${def.id}: tool name ${t.name} must be lower-case snake_case`);
    if (FORBIDDEN_TOOL_WORDS.test(t.name.slice(def.id.length + 1))) throw new Error(`${def.id}: tool name ${t.name} reads as a permanent delete`);
    if (names.has(t.name)) throw new Error(`${def.id}: duplicate tool ${t.name}`);
    names.add(t.name);
    for (const k of ["account", "dryRun"]) if (k in t.input) throw new Error(`${def.id}: ${t.name} must not declare "${k}" (the kit adds it)`);
    if (t.level === "write") {
      if (typeof t.plan !== "function" || typeof t.audit !== "function") throw new Error(`${def.id}: write tool ${t.name} needs plan() and audit()`);
      if (t.deletes && !t.deletes.restore.trim()) throw new Error(`${def.id}: ${t.name} declares deletes without naming the restore path`);
      if (t.option !== undefined && !optionIds.has(t.option)) throw new Error(`${def.id}: ${t.name} needs option "${t.option}", which the service does not declare`);
    }
  }
  for (const e of def.readOnlyPosts ?? []) {
    if (typeof e.path === "string") {
      if (!/^\/[^\s?#]*$/.test(e.path)) throw new Error(`${def.id}: readOnlyPosts path "${e.path}" must be a URL pathname starting with /`);
    } else {
      if (e.path.global || e.path.sticky) throw new Error(`${def.id}: readOnlyPosts RegExp ${e.path} must not use the g or y flag`);
      if (!e.path.source.startsWith("^") || !e.path.source.endsWith("$")) throw new Error(`${def.id}: readOnlyPosts RegExp ${e.path} must be anchored with ^ and $`);
      if (e.graphql) throw new Error(`${def.id}: a graphql readOnlyPosts entry needs an exact string path`);
    }
  }
  if (def.transport) {
    const t = def.transport;
    const hosts = typeof def.apiHosts === "function" ? def.apiHosts({}) : def.apiHosts;
    if (hosts.length) throw new Error(`${def.id}: a transport service must declare apiHosts: [] (it makes no HTTP calls)`);
    const all = [...t.read, ...t.write, ...(t.revoke ?? [])];
    if (new Set(all).size !== all.length) throw new Error(`${def.id}: a transport operation is declared twice`);
  }
  if (def.sendLimit && !(def.sendLimit.perHour >= 1 && def.sendLimit.minIntervalSec >= 1)) throw new Error(`${def.id}: sendLimit needs perHour >= 1 and minIntervalSec >= 1`);
  if (def.auth.kind === "steps" && (!def.auth.startPath.startsWith(`/connect/${def.id}`) || !/^[A-Z][A-Z0-9_]{1,40}$/.test(def.auth.enableEnv))) {
    throw new Error(`${def.id}: a steps sign-in lives under /connect/${def.id} and names an upper-case enableEnv key`);
  }
  if (def.auth.kind === "token") {
    for (const f of def.auth.fields) if (!/^[a-z][a-zA-Z0-9]{0,31}$/.test(f.name) || ["label", "csrf", "reconnect", "action", "connectedWith"].includes(f.name)) throw new Error(`${def.id}: bad field name ${f.name}`);
    if (!def.auth.fields.some((f) => f.secret)) throw new Error(`${def.id}: a token service needs at least one secret field`);
  }
  if (def.signIn && (def.auth.kind !== "token" || def.signIn.kind !== "oauth")) throw new Error(`${def.id}: signIn (an oauth sign-in) is only a second way to connect a token service`);
}

/** For fakes: whether a request is a declared read-only POST of `def` (fakes leave these out of writes()). */
export function isDeclaredReadOnlyPost(def: ServiceDef, method: string, url: string | URL): boolean {
  return method.toUpperCase() === "POST" && matchReadOnlyPost(def.readOnlyPosts, new URL(url).pathname) !== undefined;
}

export function serviceById(id: string | undefined): ServiceDef | undefined {
  return (SERVICES as readonly ServiceDef[]).find((s) => s.id === id);
}

export function isServiceId(id: string | undefined): id is ServiceProviderId {
  return serviceById(id) !== undefined;
}

/** Display name for any provider id: the core names, else the service's name. */
export function serviceName(id: string): string {
  return serviceById(id)?.name ?? id;
}
