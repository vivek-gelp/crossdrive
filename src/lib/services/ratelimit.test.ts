import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getStore, setStore } from "../store";
import { memoryStore } from "../testing/fakeDrive";
import { assertSendAllowed, claimSend } from "./ratelimit";
import type { ServiceDef } from "./types";

const def = { id: "svc", name: "Svc", sendLimit: { perHour: 20, minIntervalSec: 3 } } as unknown as ServiceDef;
const SLOT = 3000;
const base = Math.floor(Date.parse("2026-11-29T10:00:00Z") / SLOT) * SLOT;

beforeEach(() => setStore(memoryStore()));
afterEach(() => setStore(undefined));

describe("sendLimit", () => {
  it("two simultaneous sends on either side of a slot boundary: never both (a refused one leaves no marker)", async () => {
    for (const [x, y] of [[-100, 100], [100, -100], [-1, 1]] as const) {
      setStore(memoryStore());
      const results = await Promise.allSettled([claimSend(def, "a", new Date(base + SLOT + x)), claimSend(def, "a", new Date(base + SLOT + y))]);
      const ok = results.filter((r) => r.status === "fulfilled").length;
      expect(ok).toBeLessThanOrEqual(1);
      expect(await getStore().listPaths("sendlimit/svc/a/")).toHaveLength(ok);
    }
  });

  it("a send just after one in the previous slot is refused even though it is in a new slot", async () => {
    await claimSend(def, "a", new Date(base + SLOT - 100));
    // Bypass the first check as a racing call would (it listed before the first marker existed).
    await expect(claimSend(def, "a", new Date(base + SLOT + 100))).rejects.toThrow(/at most one message|a moment ago/);
  });

  it("two simultaneous sends in the same slot: exactly one is allowed", async () => {
    const results = await Promise.allSettled([claimSend(def, "a", new Date(base + 100)), claimSend(def, "a", new Date(base + 200))]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  });

  it("sends one interval apart are both allowed, across a boundary too; other accounts are independent", async () => {
    await claimSend(def, "a", new Date(base + SLOT - 100));
    await expect(claimSend(def, "a", new Date(base + SLOT + 100))).rejects.toThrow(/at most one message per 3 seconds/);
    await claimSend(def, "a", new Date(base + 2 * SLOT - 50));
    await claimSend(def, "b", new Date(base + 2 * SLOT - 40));
  });

  it("caps the hour and frees it again an hour later", async () => {
    for (let i = 0; i < 20; i++) await claimSend(def, "a", new Date(base + i * 4 * SLOT));
    await expect(assertSendAllowed(def, "a", new Date(base + 80 * SLOT))).rejects.toThrow(/limit of 20 messages per hour/);
    await assertSendAllowed(def, "a", new Date(base + 3_600_000 + SLOT));
  });
});
