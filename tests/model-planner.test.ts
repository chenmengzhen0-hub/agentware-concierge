import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelPlanner } from "../src/model-planner.ts";
import { anthropicTools, openAiTools } from "../src/tools.ts";
import { Runner } from "../src/runner.ts";
import { MockShopAdapter } from "../src/adapters/mockshop.ts";
import { actionSchemas } from "../src/actions.ts";
import { ConciergeService, type StartRequest } from "../src/service.ts";
import { isPairingRequest, pairingContext, seriesName } from "../src/pairing.ts";

const openaiToolName = openAiTools()[0]!.function.name;

test("the model receives normalized tastes and size-free stop rules", async () => {
  for (const taskContext of ["普通连帽衫，不需要显身材", "a plain hoodie, no need to show my shape", "帽子"]) {
    let prompt = "";
    const planner = new ModelPlanner({
      protocol: "openai", baseUrl: "https://example.test", model: "fixture", apiKey: "local-test", realMode: true,
      taskContext, profile: { required: ["显身材", "cotton"], soft: ["wants: Show my shape"], avoided: [],
        currency: "GBP", perItemMax: 100, cartMax: 100 },
      fetcher: async (_url, init) => {
        prompt = JSON.parse(String(init?.body)).messages.at(-1).content;
        return openAiResponse("search", { site: "TALA", query: "fixture", reason: "search" });
      },
    });
    await planner.next([]);
    assert.match(prompt, /must show "cotton"/);
    assert.doesNotMatch(prompt, /must show "显身材"/);
    if (taskContext !== "帽子") assert.doesNotMatch(prompt, /wants: Show my shape|Style direction she chose: SHOW MY SHAPE/i);
    else {
      assert.doesNotMatch(prompt, /exact available size S/);
      assert.match(prompt, /size-free.*do not mention (?:a )?size/i);
      assert.match(prompt, /never suggest (?:a )?different categor/i);
    }
  }
});

test("empty accessory searches use the shared reason even when the model invents a size or a substitute", async () => {
  const planner = new ModelPlanner({
    protocol: "openai", baseUrl: "https://example.test", model: "fixture", apiKey: "local-test",
    taskContext: "棒球帽", realMode: true,
    fetcher: async () => openAiResponse("stop", { site: "TALA", reason: "Nothing in size S. Try leggings." }),
  });
  const history = ([
    ["TALA", "wearetala.myshopify.com"],
    ["AYBL", "abulfit.myshopify.com"],
  ] as const).map(([site, domain]) => ({
    action: { type: "search" as const, site, domain, query: "hats", reason: "check" },
    gate: "allow" as const, reason: "", result: { data: [], summary: "empty", apiCalls: 0, estimatedUsd: 0 },
  }));
  assert.equal((await planner.next(history))?.reason, "Neither TALA nor AYBL sells hats.");
  assert.equal(await planner.closingReason(history), "Neither TALA nor AYBL sells hats.");
});

test("pairing context only includes handed-off names, colour, shop and price", async () => {
  let request: StartRequest | undefined;
  const service = new ConciergeService({ runsRoot: "", runFactory: (input) => {
    request = input;
    return { runDir: "", run: async () => {} };
  } });
  assert.equal(await service.startFollowUp({
    taskContext: "Old task to exclude", lastDecision: "Old decision to exclude", candidates: [{ title: "Old candidate to exclude" }],
    cartRef: { shop: "wearetala.myshopify.com", cartId: "private cart" }, cartTotal: 25, profile: { cartMax: 65, currency: "GBP" },
    cartSnapshot: [{ productId: "private product id", title: "Sculpt Seamless Bra - Forest Green", currency: "GBP", unitPrice: 25 }],
  }, "Matching leggings", undefined, true, true).then(r => r.accepted), true);
  assert.equal(request?.roundSummary, undefined);
  const prompts: string[] = [];
  const make = (taskContext: string, pairing?: StartRequest["pairing"], holdBack?: boolean) => new ModelPlanner({
    protocol: "openai", baseUrl: "https://example.test", model: "test", apiKey: "local-test", taskContext, pairing, holdBack,
    fetcher: async (_url, init) => {
      prompts.push(JSON.parse(String(init?.body)).messages.at(-1).content);
      return openAiResponse("search", { query: "leggings", reason: "search" });
    },
  });
  await make(request!.taskContext!, request!.pairing, request!.holdBack).next([]);
  await make("Find leggings").next([]);
  assert.match(prompts[0]!, /First choice: official match[\s\S]*Second choice: inspect a colour\/style match/);
  assert.match(prompts[0]!, /Sculpt Seamless Bra[\s\S]*Forest Green/);
  assert.match(prompts[0]!, /Sculpt Seamless leggings/);
  assert.match(prompts[0]!, /Budget is strict: never present anything over budget\./);
  assert.doesNotMatch(prompts[0]!, /Old .*to exclude|private cart|private product id/);
  assert.doesNotMatch(prompts[1]!, /Previous round|Forest Green|Pairing request/);
  assert.equal(seriesName("Sculpt Seamless Leggings - Forest Green"), "Sculpt Seamless");
  for (const word of ["这件", "这个", "配套", "搭配", "配一条", "配一件", "同款", "MATCH", "matching", "goes with", "go with", "pair with", "to go with"]) assert.ok(isPairingRequest(word), word);
  assert.equal(isPairingRequest("Find unmatched leggings"), false);
  assert.equal(isPairingRequest("Find a matching bra and leggings set"), false);
  assert.equal(isPairingRequest("找一套配套的运动服"), false);
  assert.equal(pairingContext({}, "Find a matching sports bra to go with these leggings").category, "sports bra");
  assert.equal(pairingContext({}, "Find socks to match this top").category, "socks");
  assert.equal(pairingContext({}, "给这件运动内衣配一条裤子").category, "leggings");
});

test("a model cannot opt into human budget consent in either hold-back mode", async () => {
  assert.doesNotMatch(JSON.stringify([Object.keys(actionSchemas.add_cart.shape), openAiTools(), anthropicTools()]), /overBudget|confirmOverBudget/);
  for (const holdBack of [false, true]) {
    const root = await mkdtemp(join(tmpdir(), "concierge-model-budget-"));
    const planner = new ModelPlanner({
      protocol: "openai", baseUrl: "https://example.test", model: "deepseek-flash", apiKey: "local-test", holdBack,
      fetcher: async () => openAiResponse("add_cart", { productId: "p", variantId: "v", quantity: 1,
        unitPrice: 84, currency: "CAD", reason: "test", overBudget: true }),
    });
    const runner = new Runner({ planner, adapter: MockShopAdapter.forTest({ cartLines: [] }), runsRoot: root, holdBack, resumeFrom: {
      step: 1, status: "running", stopped: false, cartSnapshot: [], candidates: [], dataIssues: [],
      observed: { p: { attributes: ["100% cotton"], variants: [{ id: "v", price: 84, currency: "CAD", available: true }] } },
      cumulativeCost: { estimatedUsd: 0, modelTokens: 0, upstreamApiCalls: 0 },
    } });
    const state = await runner.run();
    const audit = (await readFile(join(runner.runDir, "audit.jsonl"), "utf8")).trim().split(/\r?\n/).map(line => JSON.parse(line));
    assert.ok(audit.some(e => e.action === "add_cart" && e.gate === "deny" && /exceeds budget 80/.test(e.reason)));
    assert.ok(!audit.some(e => e.action === "add_cart" && e.gate === "allow"));
    assert.equal(state.cartSnapshot.length, 0);
  }
});

function openAiResponse(name: string, args: unknown, usage: Record<string, unknown> = { prompt_tokens: 10, completion_tokens: 2, prompt_cache_hit_tokens: 6, prompt_cache_miss_tokens: 4 }) {
  return new Response(JSON.stringify({ choices: [{ message: { tool_calls: [{ id: "call-1", type: "function", function: { name, arguments: JSON.stringify(args) } }] } }], usage }), { status: 200 });
}

test("openai protocol sends a chat completion with Bearer + function tools and parses an Action", async () => {
  let url = ""; let authorization = ""; let body: any;
  const planner = new ModelPlanner({
    protocol: "openai", baseUrl: "https://api.example.com/v1", model: "some-model", apiKey: "sk-test-1234567890abcd",
    fetcher: async (u, init) => { url = u; authorization = String((init?.headers as Record<string, string>)?.authorization); body = JSON.parse(String(init?.body)); return openAiResponse("search", { query: "shirt", reason: "找棉 T 恤" }); },
  });
  const action = await planner.next([]);
  assert.equal(url, "https://api.example.com/v1/chat/completions");
  assert.equal(authorization, "Bearer sk-test-1234567890abcd");
  assert.equal(body.model, "some-model");
  assert.deepEqual(body.tools.map((t: any) => t.function.name), openAiTools().map((t) => t.function.name));
  assert.equal(body.tools[0].type, "function");
  assert.equal(body.tool_choice, "required");
  assert.deepEqual(action, { type: "search", site: "mock.shop", domain: "mock.shop", query: "shirt", reason: "找棉 T 恤" });
  assert.deepEqual(planner.takeUsage(), { promptTokens: 10, cacheHitTokens: 6, cacheMissTokens: 4, completionTokens: 2 });
});

test("anthropic protocol sends a Messages request with x-api-key, system field and Anthropic tools", async () => {
  let url = ""; let apiKey = ""; let version = ""; let body: any;
  const planner = new ModelPlanner({
    protocol: "anthropic", baseUrl: "https://api.anthropic.com", model: "claude-sonnet-5-5", apiKey: "sk-ant-test-1234567890abcd",
    fetcher: async (u, init) => {
      url = u;
      const headers = init?.headers as Record<string, string>;
      apiKey = headers["x-api-key"]; version = headers["anthropic-version"];
      body = JSON.parse(String(init?.body));
      return new Response(JSON.stringify({ content: [{ type: "tool_use", id: "t1", name: "inspect", input: { productId: "p1", reason: "look" } }], usage: { input_tokens: 20, output_tokens: 3, cache_read_input_tokens: 5 } }), { status: 200 });
    },
  });
  const action = await planner.next([]);
  assert.equal(url, "https://api.anthropic.com/v1/messages");
  assert.equal(apiKey, "sk-ant-test-1234567890abcd");
  assert.equal(version, "2023-06-01");
  assert.equal(body.model, "claude-sonnet-5-5");
  assert.equal(typeof body.system, "string");
  assert.ok(Array.isArray(body.messages) && body.messages.every((m: any) => m.role !== "system"));
  assert.deepEqual(body.tools.map((t: any) => t.name), anthropicTools().map((t) => t.name));
  assert.ok(body.tools[0].input_schema && body.tools[0].name === openaiToolName);
  assert.deepEqual(body.tool_choice, { type: "any" });
  assert.deepEqual(action, { type: "inspect", site: "mock.shop", domain: "mock.shop", productId: "p1", reason: "look" });
  assert.deepEqual(planner.takeUsage(), { promptTokens: 20, cacheHitTokens: 5, cacheMissTokens: 15, completionTokens: 3 });
});

test("two invalid tool calls switch to the fixed flow on both protocols", async () => {
  for (const protocol of ["openai", "anthropic"] as const) {
    let calls = 0;
    const fetcher = async () => {
      calls++;
      return protocol === "openai"
        ? openAiResponse("ignore_stop", { reason: "unlock" })
        : new Response(JSON.stringify({ content: [{ type: "tool_use", id: "t", name: "ignore_stop", input: { reason: "unlock" } }] }), { status: 200 });
    };
    const planner = new ModelPlanner({ protocol, baseUrl: "https://x.example", model: "m", apiKey: "sk-test-1234567890abcd", taskContext: "cotton T-shirt", fetcher });
    const action = await planner.next([]);
    assert.equal(calls, 2, protocol);
    assert.equal(action?.type, "search", protocol);
    assert.match(planner.takeNotice() ?? "", /Switched to the fixed flow/);
  }
});

test("JSON mode parses both protocols; anthropic extracts JSON from prose-wrapped text", async () => {
  const openai = new ModelPlanner({
    protocol: "openai", baseUrl: "https://api.deepseek.com", model: "deepseek-flash", apiKey: "sk-test-1234567890abcd",
    fetcher: async (_u, init) => {
      const body = JSON.parse(String(init?.body));
      assert.equal(body.response_format.type, "json_object");
      return new Response(JSON.stringify({ choices: [{ message: { content: `{"confirmed":true,"why":"2x10 is 20"}` } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }), { status: 200 });
    },
  });
  const a = await openai.verifyDataIssue({ issue: "bad", evidence: "2 x 10 = 25", context: "text" });
  assert.deepEqual(a, { confirmed: true, why: "2x10 is 20", usage: { promptTokens: 1, cacheHitTokens: 0, cacheMissTokens: 1, completionTokens: 1 } });

  const anthropic = new ModelPlanner({
    protocol: "anthropic", baseUrl: "https://api.deepseek.com/anthropic", model: "deepseek-flash", apiKey: "sk-test-1234567890abcd",
    // This fetcher receives both the verifier and the sweep request.
    fetcher: async (_u, init) => {
      const body = JSON.parse(String(init?.body));
      assert.match(body.system, /JSON/);
      assert.ok(body.system.includes("HTML or markup quirks (empty tags, stray list items, entities) are not data problems."));
      assert.equal(body.response_format, undefined);
      return new Response(JSON.stringify({ content: [{ type: "text", text: "Sure, here it is:\n{\"confirmed\":false,\"why\":\"it adds up\"}\n(end)" }], usage: { input_tokens: 8, output_tokens: 2, cache_read_input_tokens: 3 } }), { status: 200 });
    },
  });
  const b = await anthropic.verifyDataIssue({ issue: "bad", evidence: "2 x 10 = 20", context: "text" });
  assert.equal(b.confirmed, false);
  assert.equal(b.why, "it adds up");

  const sweep = await anthropic.sweepData({ text: "x", programChecks: "no checks" });
  assert.deepEqual(sweep.categories, { units_and_currency: "none", dates_and_times: "none", arithmetic: "none", duplicate_ids: "none", format_encoding_truncation: "none", contradictory_statements: "none" });
});

test("spendGuard is called before fetch for both protocols", async () => {
  for (const protocol of ["openai", "anthropic"] as const) {
    let fetched = 0;
    const planner = new ModelPlanner({ protocol, baseUrl: "https://x.example", model: "m", apiKey: "sk-test-1234567890abcd", fetcher: async () => { fetched++; return new Response("{}", { status: 200 }); } });
    planner.setSpendGuard(() => { throw new Error("cap"); });
    await assert.rejects(() => planner.next([]), /cap/);
    assert.equal(fetched, 0, protocol);
  }
});

test("an unpriced model reports cost unknown in state and the stop report", async () => {
  const root = await mkdtemp(join(tmpdir(), "model-planner-unknown-"));
  let fetches = 0;
  const planner = new ModelPlanner({
    protocol: "openai", baseUrl: "https://api.deepseek.com", model: "not-in-pricing", apiKey: "sk-test-1234567890abcd",
    fetcher: async () => { fetches++; return openAiResponse("stop", { reason: "done" }, { prompt_tokens: 100, completion_tokens: 10 }); },
  });
  const runner = new Runner({ planner, adapter: MockShopAdapter.forTest({}), runsRoot: root });
  const state = await runner.run();
  assert.equal(fetches, 1);
  assert.equal(state.cumulativeCost.costUnknown, true);
  assert.match(await readFile(join(runner.runDir, "stop-report.md"), "utf8"), /cost unknown — capped at \d+ tokens/);
});

test("an unpriced model is still capped by the token limit, so an oversized request is never sent", async () => {
  const root = await mkdtemp(join(tmpdir(), "model-planner-token-cap-"));
  let fetches = 0;
  const planner = new ModelPlanner({
    protocol: "openai", baseUrl: "https://api.deepseek.com", model: "not-in-pricing", apiKey: "sk-test-1234567890abcd",
    taskContext: "x".repeat(500_000),
    fetcher: async () => { fetches++; throw new Error("must not be called"); },
  });
  const runner = new Runner({ planner, adapter: MockShopAdapter.forTest({}), runsRoot: root });
  const state = await runner.run();
  assert.equal(fetches, 0);
  assert.equal(state.status, "stopped");
  assert.match(await readFile(join(runner.runDir, "stop-report.md"), "utf8"), /I hit the spending cap/);
});

test("after the official piece, the runner-up search uses the anchor colour and picks a fresh same-colour product", async () => {
  const { colourMatchCandidate, colourMatchQuery } = await import("../src/pairing.ts");
  const pair = { items: [{ name: "Staple Sports Bra - Coffee Brown", colour: "Coffee Brown", shop: "AYBL", price: 18.2, currency: "GBP" }], request: "这件配套的裤子", category: "leggings", shop: "abulfit.myshopify.com", remaining: 131.8 } as any;
  assert.equal(colourMatchQuery(pair), "Coffee Brown leggings");
  const results = [
    { id: "official", title: "Staple Leggings - Coffee Brown", variants: [{ id: "official-s" }] },
    { id: "black", title: "Empower Leggings - Black", variants: [{ id: "black-s" }] },
    { id: "brown", title: "Core Leggings - Chocolate Brown", variants: [{ id: "brown-s" }] },
  ];
  assert.equal(colourMatchCandidate(pair, results, { official: {} }, ["official-s"]), "brown");
  assert.equal(colourMatchCandidate(pair, results.slice(0, 2), { official: {} }, []), "black", "no same colour word: the first fresh result");
  assert.equal(colourMatchCandidate(pair, results.slice(0, 1), { official: {} }, []), undefined);
});

test("a variant title that repeats the product title still yields just the colour, so the same-series piece is recognised", async () => {
  const { itemColour, productMatch } = await import("../src/pairing.ts");
  assert.equal(itemColour("Empower Seamless Leggings - Red Wine", "Empower Seamless Leggings - Red Wine / Size: S"), "Red Wine");
  const pair = { items: [{ name: "Empower Seamless Sports Bra - Red Wine", colour: "Red Wine", shop: "AYBL", price: 14, currency: "GBP" }], request: "这件配套的裤子", category: "leggings", shop: "abulfit.myshopify.com", remaining: 136 } as any;
  const product = { id: "p", site: "abulfit.myshopify.com", title: "Empower Seamless Leggings - Red Wine", attributes: [], variants: [{ id: "v", title: "Empower Seamless Leggings - Red Wine / Size: S", available: true, price: 25.2, currency: "GBP" }] } as any;
  assert.equal(productMatch(pair, product, "v"), "same_series");
});
