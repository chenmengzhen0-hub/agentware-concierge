// stdio carries the MCP JSON-RPC protocol on stdout. A stray console.log would corrupt the wire,
// so every log in this process (including the Runner's step lines) is redirected to stderr.
console.log = console.error;

import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import * as z from "zod/v4";
import { configuredRunsRoot } from "./stop.ts";
import { MockShopAdapter } from "./adapters/mockshop.ts";
import { ShopMcpRouter } from "./adapters/shopmcp.ts";
import { REAL_STORE_PROFILE } from "./profiles.ts";
import { actionFromArgs, feedbackToResult, McpBridgePlanner, mcpActionToolNames, mcpAnnotations, mcpInputSchema, mcpToolName, descriptionsFor, statusMarkdown } from "./mcp-bridge.ts";
import type { ActionType } from "./actions.ts";

const runsRoot = configuredRunsRoot();

// Default mock.shop. CONCIERGE_SITE mirrors cli.ts's mock/real split: any value other than
// "mock.shop" (or unset) selects the real stores via Shop MCP.
const real = Boolean(process.env.CONCIERGE_SITE && process.env.CONCIERGE_SITE !== "mock.shop");
const makeAdapter = () => (real ? new ShopMcpRouter() : new MockShopAdapter());
const bridge = new McpBridgePlanner({
  runsRoot,
  mode: real ? "real" : "mock",
  adapter: makeAdapter,
  profile: real ? REAL_STORE_PROFILE : undefined,
});

function createServer(): McpServer {
  const server = new McpServer({ name: "agentware-concierge", version: "0.1.0" });

  for (const action of mcpActionToolNames()) {
    server.registerTool(
      mcpToolName(action),
      {
        title: `Concierge ${action}`,
        description: descriptionsFor(action),
        inputSchema: mcpInputSchema(action),
        annotations: mcpAnnotations(action),
      },
      async (args: Record<string, unknown>) => {
        const feedback = await bridge.submit(actionFromArgs(action, args));
        const result = feedbackToResult(feedback);
        return { content: [{ type: "text" as const, text: result.text }], isError: result.isError };
      },
    );
  }

  // Read-only snapshot that never goes through Runner.next().
  server.registerTool(
    "concierge_status",
    {
      title: "Concierge status",
      description: "Read the current run's status, cart snapshot and recorded data issues. Checkout links are only available in the local console.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      return { content: [{ type: "text" as const, text: statusMarkdown(bridge.status()) }], isError: false };
    },
  );

  return server;
}

serveStdio(createServer);
console.error("concierge MCP on stdio");
