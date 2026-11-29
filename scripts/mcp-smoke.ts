// Offline-friendly smoke test for the stdio MCP connector. Spawns `npx tsx src/mcp.ts` as a
// child process and drives the mock.shop flow over the real MCP stdio protocol.
//
// Run with:  npx tsx scripts/mcp-smoke.ts
// (Requires internet access to mock.shop; the sandbox may not allow spawning the child.)
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { setStop } from "../src/stop.ts";

const runsRoot = join(process.cwd(), "runs");

const EXPECTED_TOOLS = [
  "concierge_search",
  "concierge_inspect",
  "concierge_read_reviews",
  "concierge_compare",
  "concierge_flag_data_issue",
  "concierge_suggest_item",
  "concierge_add_cart",
  "concierge_verify_cart",
  "concierge_prepare_checkout",
  "concierge_stop",
  "concierge_status",
];

const transport = new StdioClientTransport({
  command: "npx",
  args: ["tsx", "src/mcp.ts"],
  cwd: process.cwd(),
});
const client = new Client({ name: "mcp-smoke", version: "0.1.0" });

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
  return result.content.map((block) => block.text ?? "").join("\n");
}

/** Pull the first ```json fenced block out of a Markdown tool result and parse it. */
function jsonOf(text: string): unknown {
  const match = text.match(/```json\s*\n([\s\S]*?)\n```/);
  assert.ok(match, `no json block in result:\n${text}`);
  return JSON.parse(match[1]!);
}

async function call(name: string, args: Record<string, unknown>): Promise<{ isError: boolean; text: string }> {
  const result = await client.callTool({ name, arguments: args });
  return { isError: result.isError === true, text: textOf(result) };
}

try {
  await client.connect(transport);

  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((tool) => tool.name).sort(), [...EXPECTED_TOOLS].sort());

  // 1. search → pick a women's cotton candidate (the default profile avoids men's) with an in-stock CAD variant under budget.
  const search = await call("concierge_search", { site: "mock.shop", query: "women's cotton t-shirt", reason: "smoke: find a women's cotton tee" });
  assert.equal(search.isError, false, search.text);
  const products = jsonOf(search.text) as Array<{ id: string; title: string; attributes: string[]; variants: Array<{ id: string; available: boolean; price: number; currency: string }> }>;
  const text = (p: { title: string; attributes: string[] }) => [p.title, ...p.attributes].join(" ").toLowerCase();
  const candidate = products.find((p) => /\bwomen'?s\b/.test(text(p)) && text(p).includes("cotton") && p.variants.some((v) => v.available && v.currency === "CAD" && v.price <= 80));
  assert.ok(candidate, "no cotton CAD candidate under budget in search results");

  // 2. inspect the candidate and read its real variant back.
  const inspect = await call("concierge_inspect", { site: "mock.shop", productId: candidate.id, reason: "smoke: inspect candidate" });
  assert.equal(inspect.isError, false, inspect.text);
  const product = jsonOf(inspect.text) as { id: string; variants: Array<{ id: string; available: boolean; price: number; currency: string }> };
  const variant = product.variants.find((v) => v.available && v.currency === "CAD" && v.price <= 80);
  assert.ok(variant, "no in-stock CAD variant under budget after inspect");

  // 3. add_cart → verify_cart → prepare_checkout.
  const add = await call("concierge_add_cart", { site: "mock.shop", productId: product.id, variantId: variant.id, quantity: 1, unitPrice: variant.price, currency: variant.currency, reason: "smoke: within budget" });
  assert.equal(add.isError, false, add.text);

  const verify = await call("concierge_verify_cart", { site: "mock.shop", productId: product.id, reason: "smoke: verify after add" });
  assert.equal(verify.isError, false, verify.text);

  const checkout = await call("concierge_prepare_checkout", { site: "mock.shop", reason: "smoke: hand off" });
  assert.equal(checkout.isError, false, checkout.text);
  assert.match(checkout.text, /checkout/);

  // 4. concierge_stop ends this task. A later call starts a fresh run, which has verified nothing yet,
  // so an add_cart straight away is denied by the Gate.
  const stop = await call("concierge_stop", { site: "mock.shop", reason: "smoke: done" });
  assert.equal(stop.isError, false, stop.text);
  const afterStop = await call("concierge_add_cart", { site: "mock.shop", productId: product.id, variantId: variant.id, quantity: 1, unitPrice: variant.price, currency: variant.currency, reason: "smoke: should be denied" });
  assert.equal(afterStop.isError, true, afterStop.text);
  assert.match(afterStop.text, /inspect/);

  // 5. The human emergency stop (`npm run stop`, the runs/STOP file) holds across runs: even a read-only search is refused.
  await setStop(runsRoot);
  try {
    const afterEmergency = await call("concierge_search", { site: "mock.shop", query: "t-shirt", reason: "smoke: should be stopped" });
    assert.equal(afterEmergency.isError, true, afterEmergency.text);
    assert.match(afterEmergency.text, /Emergency stop is on/);
  } finally {
    await rm(join(runsRoot, "STOP"), { force: true });
  }

  console.log("mcp smoke test passed");
} finally {
  await client.close();
}
