/** Retry policy of the guarded service client: what is retried, and what fails at once with the service's answer. */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setProviderFetch, setProviderSleep } from "../providers/env";
import { ServiceApi } from "./http";

let sleeps: number[];
let answers: Response[];
let sent: number;

const api = (longRateLimit?: (res: Response) => boolean) =>
  new ServiceApi({ service: { id: "demo", name: "Demo" }, baseUrl: "https://api.demo.example", hosts: ["api.demo.example"], headers: () => ({}), secrets: [], readOnly: true, allowDelete: false, longRateLimit });

beforeEach(() => {
  sleeps = [];
  sent = 0;
  setProviderSleep(async (ms) => void sleeps.push(ms));
  setProviderFetch((async () => {
    sent++;
    return answers.shift() ?? Response.json({ ok: true });
  }) as typeof fetch);
});

afterEach(() => {
  setProviderFetch(undefined);
  setProviderSleep(undefined);
});

describe("service retry policy", () => {
  it("retries 429 and 503 honouring a short Retry-After", async () => {
    answers = [new Response("", { status: 429, headers: { "retry-after": "2" } }), new Response("", { status: 503 })];
    expect((await api().fetch("/x")).status).toBe(200);
    expect(sent).toBe(3);
    expect(sleeps[0]).toBe(2000);
  });

  it("treats 529 (overloaded) like 503", async () => {
    answers = [new Response("", { status: 529 })];
    expect((await api().fetch("/x")).status).toBe(200);
    expect(sent).toBe(2);
  });

  it("does not wait when Retry-After asks for more than 20 seconds: the answer comes back at once", async () => {
    answers = [new Response("", { status: 429, headers: { "retry-after": "40" } })];
    expect((await api().fetch("/x")).status).toBe(429);
    expect(sent).toBe(1);
    expect(sleeps).toEqual([]);
  });

  it("does not retry a throttling answer the service marks as a long limit", async () => {
    answers = [new Response("", { status: 429, headers: { "retry-after": "1", "x-limit": "day" } })];
    expect((await api((r) => r.headers.get("x-limit") === "day").fetch("/x")).status).toBe(429);
    expect(sent).toBe(1);
    expect(sleeps).toEqual([]);
  });
});
