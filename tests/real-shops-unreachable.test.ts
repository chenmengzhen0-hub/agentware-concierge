import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Runner } from "../src/runner.ts";
import { ScriptedPlanner } from "../src/planner.ts";
import type { SiteAdapter } from "../src/adapters/types.ts";

/** A fake real-store adapter: records the domains it is asked for and fails for the "down" set. */
function fakeRealAdapter(downDomains: Set<string>) {
  const calls: string[] = [];
  const adapter: SiteAdapter = {
    id: "shop-mcp",
    channelLabel: "Official API",
    cartRef: () => ({}),
    restoreCart: () => {},
    async execute(action) {
      calls.push(action.domain);
      if (downDomains.has(action.domain)) throw new Error(`${action.domain} HTTP 429`);
      if (action.type === "search") return { summary: "Found 0 candidates", data: [], apiCalls: 0, estimatedUsd: 0 };
      if (action.type === "compare") return { summary: "Compared 0 candidates", data: [], apiCalls: 0, estimatedUsd: 0 };
      if (action.type === "stop") return { summary: action.reason, apiCalls: 0, estimatedUsd: 0 };
      throw new Error(`unexpected action ${action.type}`);
    },
    verifyAndRepair: async () => ({ matches: true, attempts: 1, differences: [], lines: [] }),
    readCart: async () => [],
    prepareCheckout: async () => ({ checkoutUrl: "https://checkout.example/cart" }),
  };
  return { adapter, calls };
}

test("one unreachable real shop is skipped and never called again", async () => {
  const root = await mkdtemp(join(tmpdir(), "concierge-real-down-"));
  try {
    const { adapter, calls } = fakeRealAdapter(new Set(["wearetala.myshopify.com"]));
    const planner = new ScriptedPlanner([
      { type: "search", site: "TALA", domain: "wearetala.myshopify.com", query: "socks", reason: "search TALA" },
      { type: "search", site: "AYBL", domain: "abulfit.myshopify.com", query: "socks", reason: "search AYBL" },
      { type: "search", site: "TALA", domain: "wearetala.myshopify.com", query: "socks", reason: "retry TALA" },
      { type: "stop", site: "AYBL", domain: "abulfit.myshopify.com", reason: "done" },
    ]);
    const runner = new Runner({ planner, adapter, runsRoot: root, mode: "real" });
    const state = await runner.run();
    assert.equal(state.status, "stopped");
    // TALA failed once and the retry was refused by the Gate (never reached the adapter again); AYBL answered.
    assert.equal(calls.filter((domain) => domain === "wearetala.myshopify.com").length, 1);
    assert.ok(calls.includes("abulfit.myshopify.com"));
    const audit = (await readFile(join(runner.runDir, "audit.jsonl"), "utf8")).trim().split(/\r?\n/).map((line) => JSON.parse(line));
    assert.ok(audit.some((entry) => entry.gate === "deny" && /TALA isn't reachable right now \(wearetala\.myshopify\.com HTTP 429\), so this time I only looked at AYBL\./.test(entry.reason)));
    assert.ok(!audit.some((entry) => entry.reason && /silently|mock\.shop is only available/.test(entry.reason)));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("both real shops unreachable stops with the Demo-shop sentence and never touches mock", async () => {
  const root = await mkdtemp(join(tmpdir(), "concierge-real-both-down-"));
  try {
    const { adapter, calls } = fakeRealAdapter(new Set(["wearetala.myshopify.com", "abulfit.myshopify.com"]));
    const planner = new ScriptedPlanner([
      { type: "search", site: "TALA", domain: "wearetala.myshopify.com", query: "socks", reason: "search TALA" },
      { type: "search", site: "AYBL", domain: "abulfit.myshopify.com", query: "socks", reason: "search AYBL" },
    ]);
    const runner = new Runner({ planner, adapter, runsRoot: root, mode: "real" });
    const state = await runner.run();
    assert.equal(state.status, "stopped");
    assert.equal(state.demoFallback, true);
    const report = await readFile(join(runner.runDir, "stop-report.md"), "utf8");
    assert.match(report, /Neither TALA nor AYBL is reachable right now/);
    assert.match(report, /You can try the Demo shop/);
    // No silent switch: mock.shop was never asked for.
    assert.ok(!calls.includes("mock.shop"));
    assert.deepEqual(calls, ["wearetala.myshopify.com", "abulfit.myshopify.com"]);
  } finally { await rm(root, { recursive: true, force: true }); }
});
