/**
 * ServiceDef.sendLimit: a hard cap on publishing writes per account, independent of the level. Each run claims one
 * marker `sendlimit/<service>/<label>/<slot>` (slot = time / minIntervalSec) with createIfAbsent, so two calls in the
 * same slot cannot both send; the markers of the last hour are the count. Markers older than an hour are removed:
 * they are Crossdrive's own bookkeeping rows (timestamps only, no content). Two calls racing across a slot boundary
 * claim neighbouring slots; each, after creating its own marker, looks at both neighbours and backs off (removing its
 * marker) when one holds a send less than the interval away, so at most one of them sends (possibly neither, never
 * both). The hourly cap can still be exceeded by calls that race at the very same moment, by at most one per racer.
 */
import { getStore } from "../store";
import type { ServiceDef } from "./types";

export const SEND_LIMIT_PREFIX = "sendlimit/";
const HOUR_MS = 3_600_000;

function prefix(def: ServiceDef, label: string): string {
  return `${SEND_LIMIT_PREFIX}${def.id}/${label}/`;
}

async function recent(def: ServiceDef, label: string, now: Date): Promise<{ path: string; at: number }[]> {
  const paths = await getStore().listPaths(prefix(def, label));
  const lim = def.sendLimit!;
  return paths
    .map((path) => ({ path, at: Number(path.slice(prefix(def, label).length)) * lim.minIntervalSec * 1000 }))
    .filter((r) => Number.isFinite(r.at) && r.at > now.getTime() - HOUR_MS - lim.minIntervalSec * 1000)
    .sort((a, b) => a.at - b.at);
}

function wait(sec: number): string {
  return sec >= 60 ? `${Math.ceil(sec / 60)} minutes` : `${Math.max(1, Math.ceil(sec))} seconds`;
}

/** Throws when the account has used its send limit. No-op for services without sendLimit. */
export async function assertSendAllowed(def: ServiceDef, label: string, now = new Date()): Promise<void> {
  const lim = def.sendLimit;
  if (!lim) return;
  const runs = await recent(def, label, now);
  const inHour = runs.filter((r) => r.at > now.getTime() - HOUR_MS);
  const last = runs[runs.length - 1];
  const intervalMs = lim.minIntervalSec * 1000;
  const lastAt = last ? Date.parse((await getStore().read(last.path)) ?? "") || last.at + intervalMs : undefined;
  if (lastAt !== undefined && now.getTime() - lastAt < intervalMs) {
    throw new Error(`${def.name}: at most one message per ${lim.minIntervalSec} seconds for ${label}; wait ${wait(lim.minIntervalSec)} and try again. Nothing was sent.`);
  }
  if (inHour.length >= lim.perHour) {
    const next = (inHour[0]!.at + HOUR_MS - now.getTime()) / 1000;
    throw new Error(`${def.name}: ${label} has reached its limit of ${lim.perHour} messages per hour (a fixed Crossdrive limit that protects the account); try again in ${wait(next)}. Nothing was sent.`);
  }
}

/** Check again and claim this run's slot; throws when another run took it. Old markers are pruned. */
export async function claimSend(def: ServiceDef, label: string, now = new Date()): Promise<void> {
  const lim = def.sendLimit;
  if (!lim) return;
  await assertSendAllowed(def, label, now);
  const store = getStore();
  const slot = Math.floor(now.getTime() / (lim.minIntervalSec * 1000));
  const path = `${prefix(def, label)}${slot}`;
  const created = store.createIfAbsent ? await store.createIfAbsent(path, now.toISOString()) : (await store.read(path)) ? false : (await store.write(path, now.toISOString()), true);
  const busy = `${def.name}: another message for ${label} was sent a moment ago; wait ${wait(lim.minIntervalSec)} and try again. Nothing was sent.`;
  if (!created) throw new Error(busy);
  for (const n of [slot - 1, slot + 1]) {
    const at = Date.parse((await store.read(`${prefix(def, label)}${n}`)) ?? "");
    if (Number.isFinite(at) && Math.abs(now.getTime() - at) < lim.minIntervalSec * 1000) {
      if (store.remove) await store.remove(path).catch(() => undefined);
      throw new Error(busy);
    }
  }
  if (store.remove) {
    const cutoff = now.getTime() - 2 * HOUR_MS;
    for (const p of await store.listPaths(prefix(def, label))) {
      const at = Number(p.slice(prefix(def, label).length)) * lim.minIntervalSec * 1000;
      if (Number.isFinite(at) && at < cutoff) await store.remove(p).catch(() => undefined);
    }
  }
}
