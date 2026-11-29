import { createMcpHandler, withMcpAuth } from "mcp-handler";
import { mcpServerInfo } from "@/lib/brand";
import { baseUrl } from "@/lib/config";
import { buildInstructions } from "@/lib/instructions";
import { SCOPE_FULL, verifyBearer } from "@/lib/oauth";
import { connectedServiceIds } from "@/lib/services/connect";
import { registerServiceTools } from "@/lib/services/registrar";
import { loadAccounts } from "@/lib/store";
import { registerAllTools, registerReadTools } from "@/lib/tools";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// Fluid compute: long operations (folder copies, URL uploads) still return a resume cursor well before this.
export const maxDuration = 300;

// name, title, version, description, websiteUrl and (on https) icons; see src/lib/brand.ts.
const serverInfo = mcpServerInfo(baseUrl());

/**
 * Handlers keyed by (scope, connected services, instructions). Service tools (src/lib/services) are registered only
 * for services with at least one connected account, so the tool list stays short. The instructions are generated per
 * request from the connected accounts and the active config, so a change on
 * /connect shows up without a redeploy; handlers are reused while they match.
 */
const handlers = new Map<string, (req: Request) => Promise<Response>>();
const MAX_CACHED_HANDLERS = 16;

async function handlerFor(full: boolean): Promise<(req: Request) => Promise<Response>> {
  const accounts = await loadAccounts().catch(() => []);
  const instructions = buildInstructions(accounts, { full });
  const services = await connectedServiceIds(accounts);
  const key = `${full ? "full" : "read"}\n${services.join(",")}\n${instructions}`;
  let h = handlers.get(key);
  if (!h) {
    if (handlers.size >= MAX_CACHED_HANDLERS) handlers.clear();
    h = createMcpHandler(
      (server) => {
        if (full) registerAllTools(server);
        else registerReadTools(server);
        registerServiceTools(server, { full, services });
      },
      { serverInfo, instructions },
    );
    handlers.set(key, h);
  }
  return h;
}

const handler = withMcpAuth(
  async (req) => (await handlerFor(req.auth?.scopes.includes(SCOPE_FULL) ?? false))(req),
  verifyBearer,
  {
    required: true,
    resourceMetadataPath: "/.well-known/oauth-protected-resource",
    resourceUrl: baseUrl(),
  },
);

export { handler as GET, handler as POST, handler as DELETE };
