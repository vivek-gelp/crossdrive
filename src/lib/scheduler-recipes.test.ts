/** The timer recipes in deploy/scheduler/ (never run by CI): shape checks, and no secret written into them. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const dir = join(__dirname, "..", "..", "deploy", "scheduler");
const read = (f: string) => readFileSync(join(dir, f), "utf8");

interface N8nNode {
  name: string;
  type: string;
  typeVersion: number;
  parameters: Record<string, unknown>;
  retryOnFail?: boolean;
}

describe("n8n workflow", () => {
  const wf = JSON.parse(read("n8n-crossdrive-dispatch.json")) as { nodes: N8nNode[]; connections: Record<string, { main: { node: string }[][] }>; active: boolean };
  const byType = (t: string) => wf.nodes.find((n) => n.type === t)!;

  it("is a 5-minute schedule trigger feeding a POST to /api/cron/dispatch, retry off, imported inactive", () => {
    const trigger = byType("n8n-nodes-base.scheduleTrigger");
    expect(trigger.parameters).toEqual({ rule: { interval: [{ field: "minutes", minutesInterval: 5 }] } });
    const http = byType("n8n-nodes-base.httpRequest");
    expect(http.parameters.method).toBe("POST");
    expect(String(http.parameters.url)).toMatch(/^https:\/\/[A-Z-]+\/api\/cron\/dispatch$/);
    expect(http.parameters.authentication).toBe("genericCredentialType");
    expect(http.parameters.genericAuthType).toBe("httpHeaderAuth");
    expect(http.retryOnFail).toBe(false);
    expect(wf.active).toBe(false);
  });

  it("connects every node by name and keeps an alert branch for non-200 answers", () => {
    const names = new Set(wf.nodes.map((n) => n.name));
    expect(new Set(wf.nodes.map((n) => n.name)).size).toBe(wf.nodes.length);
    for (const [from, c] of Object.entries(wf.connections)) {
      expect(names.has(from), from).toBe(true);
      for (const out of c.main) for (const to of out) expect(names.has(to.node), to.node).toBe(true);
    }
    expect(byType("n8n-nodes-base.if")).toBeDefined();
    expect(byType("n8n-nodes-base.noOp")).toBeDefined();
  });

  it("never contains a secret or a bearer value", () => {
    const text = read("n8n-crossdrive-dispatch.json");
    expect(text).not.toMatch(/"Bearer [A-Za-z0-9+/=_-]{8,}"/);
    expect(text).not.toMatch(/"credentials"/);
  });
});

describe("Supabase pg_cron and crontab", () => {
  it("pg_cron reads URL and header from Vault, every 5 minutes", () => {
    const sql = read("supabase-pg-cron.sql");
    expect(sql).toMatch(/cron\.schedule\(\s*'crossdrive-dispatch',\s*'\*\/5 \* \* \* \*'/);
    expect(sql).toMatch(/net\.http_post\(/);
    expect(sql).toMatch(/vault\.decrypted_secrets where name = 'crossdrive_dispatch_auth'/);
    // The only Bearer text is the placeholder in the comment.
    for (const m of sql.match(/Bearer [^'\s]+/g) ?? []) expect(m).toMatch(/Bearer (YOUR-CRON-SECRET|NEW)/);
  });

  it("the crontab line reads the secret from a file", () => {
    const line = read("crontab.txt").split("\n").find((l) => l.startsWith("*/5"))!;
    expect(line).toContain("$(cat /etc/crossdrive-cron-secret)");
    expect(line).toContain("/api/cron/dispatch");
  });

  it("vercel.json keeps a daily safety-net call of the dispatcher", () => {
    const v = JSON.parse(readFileSync(join(__dirname, "..", "..", "vercel.json"), "utf8")) as { crons: { path: string; schedule: string }[] };
    const c = v.crons.find((x) => x.path === "/api/cron/dispatch");
    expect(c?.schedule).toMatch(/^\d+ \d+ \* \* \*$/);
  });
});
