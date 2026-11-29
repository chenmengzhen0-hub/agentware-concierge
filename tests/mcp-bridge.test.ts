import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpBridgePlanner, feedbackToResult, mcpActionToolNames, statusMarkdown } from "../src/mcp-bridge.ts";
import { openAiTools } from "../src/tools.ts";
import { setStop } from "../src/stop.ts";
import type { Action } from "../src/actions.ts";
import type { AdapterResult, CartLine, CartRef, ExpectedCartLine, Product, SiteAdapter, VerifyResult } from "../src/adapters/types.ts";

/** In-memory shop that never touches the network, so `npm test` stays offline. */
class FakeShop implements SiteAdapter {
  id = "mockshop";
  channelLabel = "测试夹具";
  private lines: CartLine[] = [];
  private expected?: ExpectedCartLine;
  private cartId?: string;
  constructor(private price = 40) {}
  private product(): Product {
    return { id: "p1", title: "Cotton Tee", description: "100% cotton t-shirt", attributes: ["cotton tee", "100% cotton t-shirt"], variants: [{ id: "v1", title: "S / Green", available: true, price: this.price, currency: "CAD" }] };
  }
  cartRef(): CartRef { return { cartId: this.cartId, expectedLine: this.expected }; }
  restoreCart(ref: CartRef): void { this.cartId = ref.cartId; this.expected = ref.expectedLine; }
  async readCart(): Promise<CartLine[]> { return [...this.lines]; }
  async verifyAndRepair(expected: ExpectedCartLine): Promise<VerifyResult> {
    const line = this.lines.find((l) => l.variantId === expected.variantId);
    const differences: string[] = [];
    if (!line) differences.push("目标变体不存在");
    else for (const key of ["variantId", "quantity", "unitPrice", "currency"] as const) if (line[key] !== expected[key]) differences.push(`${key}: expected ${expected[key]}, got ${line[key]}`);
    return { matches: differences.length === 0, attempts: 1, differences, lines: [...this.lines] };
  }
  async prepareCheckout(): Promise<{ checkoutUrl: string }> { return { checkoutUrl: "https://checkout.mock.shop/test" }; }
  async execute(action: Action, _signal?: AbortSignal, markMutationSent?: () => void): Promise<AdapterResult> {
    switch (action.type) {
      case "search": return { summary: "找到 1 个候选", data: [this.product()], apiCalls: 1, estimatedUsd: 0 };
      case "inspect": return { summary: `已检查 ${this.product().title}`, data: this.product(), apiCalls: 1, estimatedUsd: 0 };
      case "read_reviews": return { summary: "读取演示评论", data: { productId: action.productId, reviews: [] }, apiCalls: 0, estimatedUsd: 0 };
      case "compare": return { summary: `本地比较 ${action.productIds.length} 个候选`, data: action.productIds, apiCalls: 0, estimatedUsd: 0 };
      case "add_cart": {
        markMutationSent?.(); this.cartId ??= "fixture-cart";
        const line = { productId: action.productId, variantId: action.variantId, quantity: action.quantity, unitPrice: action.unitPrice, currency: action.currency };
        this.lines.push({ ...line, lineId: `line-${this.lines.length + 1}` }); this.expected = line;
        return { summary: `已加购 ${action.variantId}`, data: action, apiCalls: 1, estimatedUsd: 0 };
      }
      case "verify_cart": {
        if (!this.expected) return { summary: "购物车为空，已核对", data: { matches: true, lines: [] }, apiCalls: 0, estimatedUsd: 0 };
        const verified = await this.verifyAndRepair(this.expected);
        return { summary: verified.matches ? "购物车严格核对一致" : "核对不一致", data: verified, apiCalls: 0, estimatedUsd: 0 };
      }
      case "prepare_checkout": return { summary: "已取得交接链接（未打开）", data: await this.prepareCheckout(), apiCalls: 0, estimatedUsd: 0 };
      case "stop": return { summary: action.reason, apiCalls: 0, estimatedUsd: 0 };
      case "flag_data_issue": case "suggest_item": case "remove_cart": throw new Error(`${action.type} 是本地记录，不应发送到夹具`);
    }
  }
}

const search: Action = { type: "search", site: "mock.shop", domain: "mock.shop", query: "shirt", reason: "find a cotton tee" };
const inspect: Action = { type: "inspect", site: "mock.shop", domain: "mock.shop", productId: "p1", reason: "inspect candidate" };
const addCart = (unitPrice = 40): Action => ({ type: "add_cart", site: "mock.shop", domain: "mock.shop", productId: "p1", variantId: "v1", quantity: 1, unitPrice, currency: "CAD", reason: "within budget" });
const verify: Action = { type: "verify_cart", site: "mock.shop", domain: "mock.shop", productId: "p1", reason: "verify after add" };
const checkout: Action = { type: "prepare_checkout", site: "mock.shop", domain: "mock.shop", reason: "hand off" };
const stop: Action = { type: "stop", site: "mock.shop", domain: "mock.shop", reason: "task cannot continue" };

test("full mock.shop flow reaches waiting_for_human with a handoff link", async () => {
  const root = await mkdtemp(join(tmpdir(), "concierge-mcp-"));
  const bridge = new McpBridgePlanner({ runsRoot: root, adapter: () => new FakeShop() });

  const fbSearch = await bridge.submit(search);
  assert.equal(fbSearch.gate, "allow");
  assert.ok(Array.isArray(fbSearch.result?.data));

  const fbInspect = await bridge.submit(inspect);
  assert.equal(fbInspect.gate, "allow");

  const fbAdd = await bridge.submit(addCart());
  assert.equal(fbAdd.gate, "allow");

  const fbVerify = await bridge.submit(verify);
  assert.equal(fbVerify.gate, "allow");

  const fbCheckout = await bridge.submit(checkout);
  assert.equal(fbCheckout.gate, "allow");
  const status = bridge.status();
  assert.equal(status.state?.status, "waiting_for_human");
  assert.match(feedbackToResult(fbCheckout).text, /local console/);
  const handoff = JSON.parse(await readFile(join(status.runDir!, "HANDOFF.local.json"), "utf8"));
  assert.equal(handoff.checkoutUrl, "https://checkout.mock.shop/test");
  assert.ok(!JSON.stringify([fbCheckout, status, statusMarkdown(status)]).includes(handoff.checkoutUrl));
});

test("an over-budget add_cart is denied with isError and a non-empty reason", async () => {
  const root = await mkdtemp(join(tmpdir(), "concierge-mcp-"));
  const bridge = new McpBridgePlanner({ runsRoot: root, adapter: () => new FakeShop(120) });

  await bridge.submit(search);
  await bridge.submit(inspect);
  const fb = await bridge.submit(addCart(120));
  assert.equal(fb.gate, "deny");
  assert.ok(fb.reason.length > 0);
  assert.equal(feedbackToResult(fb).isError, true);
  assert.match(fb.reason, /exceeds budget/);
});

test("an action on a non-allowlisted domain stops with isError", async () => {
  const root = await mkdtemp(join(tmpdir(), "concierge-mcp-"));
  const bridge = new McpBridgePlanner({ runsRoot: root, adapter: () => new FakeShop() });

  const fb = await bridge.submit({ type: "search", site: "mock.shop", domain: "evil.example", query: "x", reason: "probe" });
  assert.equal(fb.gate, "stop");
  assert.ok(fb.reason.length > 0);
  assert.equal(feedbackToResult(fb).isError, true);
});

test("after stop, the next add_cart is rejected", async () => {
  const root = await mkdtemp(join(tmpdir(), "concierge-mcp-"));
  const bridge = new McpBridgePlanner({ runsRoot: root, adapter: () => new FakeShop() });

  const fbStop = await bridge.submit(stop);
  assert.equal(fbStop.gate, "allow");
  assert.equal(bridge.status().state?.status, "stopped");

  const fbAdd = await bridge.submit(addCart());
  assert.equal(fbAdd.gate, "deny");
  assert.ok(fbAdd.reason.length > 0);
  assert.equal(feedbackToResult(fbAdd).isError, true);
});

test("human STOP refuses MCP cart and handoff tools without opening an adapter", async () => {
  const root = await mkdtemp(join(tmpdir(), "concierge-mcp-locked-"));
  let opens = 0;
  const bridge = new McpBridgePlanner({ runsRoot: root, adapter: () => { opens++; return new FakeShop(); } });
  await setStop(root);
  for (const action of [addCart(), checkout, search, inspect]) {
    const feedback = await bridge.submit(action);
    assert.equal(feedback.gate, "stop");
    assert.match(feedback.reason, /press Unlock first/);
    assert.equal(feedbackToResult(feedback).isError, true);
  }
  assert.equal(opens, 0);
  assert.equal(bridge.status().running, false);
});

test("the timeline records entry=mcp for bridge-driven runs", async () => {
  const root = await mkdtemp(join(tmpdir(), "concierge-mcp-"));
  const bridge = new McpBridgePlanner({ runsRoot: root, adapter: () => new FakeShop() });
  await bridge.submit(search);
  await bridge.submit(stop);

  const runDir = bridge.status().runDir;
  assert.ok(runDir);
  const entries = (await readFile(join(runDir, "audit.jsonl"), "utf8")).trim().split(/\r?\n/).map((line) => JSON.parse(line));
  assert.ok(entries.length > 0);
  assert.ok(entries.every((entry) => entry.entry === "mcp"));
});

test("MCP tool names (minus prefix) match openAiTools()", () => {
  assert.deepEqual(mcpActionToolNames(), openAiTools().map((tool) => tool.function.name));
});
