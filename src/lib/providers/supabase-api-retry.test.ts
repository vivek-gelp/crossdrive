import { afterEach, describe, expect, it } from "vitest";
import { setProviderFetch } from "./env";
import { SupabaseApi } from "./supabase-api";

afterEach(() => setProviderFetch(undefined));

function stub(statuses: number[]) {
  const seen: string[] = [];
  setProviderFetch((async (_url: string | URL | Request, init?: RequestInit) => {
    seen.push(String((init?.headers as Record<string, string>).Authorization));
    const status = statuses.shift() ?? 200;
    return new Response(status === 200 ? JSON.stringify([{ slug: "org", name: "Org" }]) : JSON.stringify({ message: "Invalid access token" }), { status });
  }) as typeof fetch);
  return seen;
}

describe("SupabaseApi on a 401", () => {
  it("forgets the cached token and retries once with a fresh one when it may refresh", async () => {
    const seen = stub([401, 200]);
    const tokens = ["old", "new"];
    let forgotten = 0;
    const api = new SupabaseApi(async () => tokens[forgotten] ?? "new", () => forgotten++);
    await expect(api.listOrganizations()).resolves.toEqual([{ slug: "org", name: "Org" }]);
    expect(forgotten).toBe(1);
    expect(seen).toEqual(["Bearer old", "Bearer new"]);
  });

  it("does not loop: a second 401 is reported", async () => {
    stub([401, 401]);
    let forgotten = 0;
    const api = new SupabaseApi(async () => "t", () => forgotten++);
    await expect(api.listOrganizations()).rejects.toThrow(/401/);
    expect(forgotten).toBe(1);
  });

  it("does not retry a personal access token", async () => {
    const seen = stub([401, 200]);
    const api = new SupabaseApi(async () => "pat");
    await expect(api.listOrganizations()).rejects.toThrow(/401/);
    expect(seen).toHaveLength(1);
  });
});
