import { describe, expect, it, vi } from "vitest";
import type { McpServer } from "@modelcontextprotocol/server";
import { registerAllTools } from "./tools";

vi.mock("./store", async (importOriginal) => {
  const orig = await importOriginal<typeof import("./store")>();
  const { storeMock } = await import("./testing/fakeDrive");
  return { ...orig, ...storeMock([{ label: "work", email: "alex@acme.example" }]) };
});

type Def = { description: string; inputSchema?: { shape?: Record<string, { description?: string }> } };

function defs() {
  const out: Record<string, Def> = {};
  registerAllTools({ registerTool: (name: string, def: Def) => void (out[name] = def) } as unknown as McpServer);
  return out;
}

// A chat app cannot send a file's bytes to Google or pass a large file as base64. The model must learn from the
// attachment field itself that upload_begin's browser link is the way to attach a file from the user's device.
describe("mail attachments point to the browser upload link", () => {
  it.each(["mail_draft", "mail_send", "mail_draft_update"])("%s", (tool) => {
    const d = defs()[tool]!;
    const attach = d.inputSchema?.shape?.attachments?.description ?? "";
    expect(attach).toMatch(/upload_begin/);
    expect(attach).toMatch(/browserUploadUrl/);
    expect(attach).toMatch(/upload_finish/);
  });
});
