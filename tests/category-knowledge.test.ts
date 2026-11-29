import test from "node:test";
import assert from "node:assert/strict";
import { CATEGORIES, categoriesFor, categoryNotes } from "../src/knowledge/categories.ts";
import { ModelPlanner } from "../src/model-planner.ts";
import { PreferenceStore } from "../src/preferences.ts";
import { tasteProfile } from "../src/start-request.ts";

test("every category says what it is for, its materials, a downgrade sentence, and hard vs soft", () => {
  assert.ok(CATEGORIES.length >= 8);
  for (const c of CATEGORIES) {
    assert.ok(c.purpose && c.materials && c.hardVsSoft, c.id);
    assert.ok(c.conflicts.length && c.conflicts.every((x) => x.say.length > 20), c.id);
  }
});

test("her tasks pick the right entries, including both pieces of a set", () => {
  assert.deepEqual(categoriesFor("运动T恤 运动裤套装").map((c) => c.id), ["leggings", "training-tee"]);
  assert.deepEqual(categoriesFor("长筒袜").map((c) => c.id), ["socks"]);
  assert.deepEqual(categoriesFor("速干衣").map((c) => c.id), ["training-tee"]);
  assert.deepEqual(categoriesFor("雨鞋").map((c) => c.id), ["rain-boots"]);
  assert.deepEqual(categoriesFor("a scented candle"), []);
  assert.equal(categoryNotes("a scented candle"), "");
});

async function promptFor(task: string): Promise<string> {
  let prompt = "";
  const profile = tasteProfile(new PreferenceStore().set({ required: "", avoided: "化纤", perItemMax: 60, cartMax: 150, currency: "GBP", about: "" }));
  const planner = new ModelPlanner({ protocol: "openai", baseUrl: "https://x.example", model: "m", apiKey: "sk-test-1234567890abcd", realMode: true, profile: profile as any, taskContext: task,
    fetcher: async (_u, init) => { prompt = JSON.stringify(JSON.parse(String(init?.body)).messages); return Response.json({ choices: [{ message: { tool_calls: [{ type: "function", function: { name: "search", arguments: JSON.stringify({ site: "AYBL", query: "x", reason: "look" }) } }] } }], usage: {} }); } });
  await planner.next([]);
  return prompt;
}

test("only the matched entry goes into the prompt: quick-dry + avoid synthetics carries the downgrade sentence", async () => {
  const prompt = await promptFor("速干衣");
  assert.match(prompt, /training-tee: A top for sweating in/);
  assert.match(prompt, /Quick-dry tops are synthetic by nature, so I picked the softest polyester blend/);
  assert.doesNotMatch(prompt, /rain-boots:|socks:/);
});

test("a task with no known category gets no knowledge block", async () => {
  assert.doesNotMatch(await promptFor("a scented candle"), /Product knowledge for this task/);
});
