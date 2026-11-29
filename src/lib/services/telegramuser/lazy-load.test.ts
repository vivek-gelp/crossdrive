/**
 * @mtcute/node (~42 MB with its WebAssembly) must load only when a Telegram personal-account tool or sign-in step
 * actually runs: never when the MCP route, /health, the registry, the /connect view model or the middleware are
 * imported, nor when every tool is registered.
 */
import type { McpServer } from "@modelcontextprotocol/server";
import { describe, expect, it, vi } from "vitest";

const loaded = vi.hoisted(() => ({ count: 0 }));

vi.mock("@mtcute/node", () => {
  loaded.count++;
  class TelegramClient {
    constructor() {
      throw new Error("mocked mtcute");
    }
  }
  return { TelegramClient, MemoryStorage: class {}, networkMiddlewares: { basic: () => [] } };
});

describe("the MTProto library is loaded lazily", () => {
  it("is not loaded by importing the server's entry points and registering every tool", async () => {
    await import("../../../../app/api/mcp/route");
    await import("../../../../app/health/route");
    await import("../../../../middleware");
    await import("../../connect-dashboard");
    const { SERVICES } = await import("../index");
    const { registerServiceTools } = await import("../registrar");
    const { registerAllTools } = await import("../../tools");
    const names: string[] = [];
    const server = { registerTool: (n: string) => void names.push(n) } as unknown as McpServer;
    registerAllTools(server);
    registerServiceTools(server, { full: true });
    expect(names.some((n) => n.startsWith("telegramuser_"))).toBe(true);
    expect(SERVICES.length).toBeGreaterThan(0);
    expect(loaded.count).toBe(0);
  });

  it("is loaded when a connection is opened", async () => {
    const { openConnection } = await import("./mtproto");
    await expect(openConnection({ secrets: { session: "s", apiHash: "h" }, config: { apiId: "12345" } })).rejects.toThrow();
    expect(loaded.count).toBe(1);
  });
});
