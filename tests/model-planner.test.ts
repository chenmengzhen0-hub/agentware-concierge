import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelPlanner } from "../src/model-planner.ts";
import { anthropicTools, openAiTools } from "../src/tools.ts";
import { Runner } from "../src/runner.ts";
import { MockShopAdapter } from "../src/adapters/mockshop.ts";

const openaiToolName = openAiTools()[0]!.function.name;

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
        ? openAiResponse("complete_checkout", { reason: "pay" })
        : new Response(JSON.stringify({ content: [{ type: "tool_use", id: "t", name: "complete_checkout", input: { reason: "pay" } }] }), { status: 200 });
    };
    const planner = new ModelPlanner({ protocol, baseUrl: "https://x.example", model: "m", apiKey: "sk-test-1234567890abcd", fetcher });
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
    fetcher: async (_u, init) => {
      const body = JSON.parse(String(init?.body));
      assert.match(body.system, /JSON/);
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
  assert.match(await readFile(join(runner.runDir, "stop-report.md"), "utf8"), /reserving .* tokens/);
});
