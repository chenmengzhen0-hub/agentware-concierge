import test from "node:test";
import assert from "node:assert/strict";
import { ModelPlanner } from "../src/model-planner.ts";
import { PreferenceStore } from "../src/preferences.ts";
import { buildRecommendation } from "../src/recommendation.ts";
import { tasteProfile } from "../src/start-request.ts";
import { normalizeStyles, resolveStyles, stylesInText } from "../src/styles.ts";

test("Low-key and Show my shape exclude each other; her own words are recognised", () => {
  assert.deepEqual(normalizeStyles(["low-key", "show-shape"]), ["show-shape"]);
  assert.deepEqual(normalizeStyles(["show-shape", "eco", "low-key"]), ["eco", "low-key"]);
  assert.deepEqual(stylesInText("想要显身材、提臀的瑜伽裤，最好环保"), ["show-shape", "eco"]);
  assert.deepEqual(stylesInText("聚拢文胸"), ["show-shape"]);
  assert.deepEqual(resolveStyles(["low-key"], "提臀瑜伽裤"), ["show-shape"], "the task's side wins");
  assert.deepEqual(new PreferenceStore().set({ required: "", avoided: "", perItemMax: 50, cartMax: 100, currency: "GBP", about: "", styles: ["low-key", "show-shape"] }).styles, ["show-shape"]);
});

test("Show my shape puts scrunch / sculpt guidance into the real-shop prompt; nothing is assumed when none is chosen", async () => {
  const prompt = async (styles: string[]) => {
    let text = "";
    const profile = tasteProfile(new PreferenceStore().set({ required: "", avoided: "", perItemMax: 60, cartMax: 150, currency: "GBP", about: "", styles }), "leggings");
    const planner = new ModelPlanner({ protocol: "openai", baseUrl: "https://x.example", model: "m", apiKey: "sk-test-1234567890abcd", realMode: true, profile: profile as any, taskContext: "leggings",
      fetcher: async (_u, init) => { text = JSON.stringify(JSON.parse(String(init?.body)).messages); return Response.json({ choices: [{ message: { tool_calls: [{ type: "function", function: { name: "search", arguments: JSON.stringify({ site: "AYBL", query: "x", reason: "r" }) } }] } }], usage: {} }); } });
    await planner.next([]);
    return text;
  };
  const shape = await prompt(["show-shape"]);
  assert.match(shape, /scrunch bum/); assert.match(shape, /sculpt/);
  assert.doesNotMatch(shape, /LOW-KEY/);
  const none = await prompt([]);
  assert.match(none, /Do not assume she wants to cover up or to show her figure/);
});

test("an item whose page makes no sustainability claim is never described as eco", () => {
  const observed: any = {
    plain: { attributes: ["cotton blend tee"], variants: [{ id: "plain-v", available: true, price: 20, currency: "GBP", title: "S" }] },
    green: { attributes: ["made with organic cotton, gots certified"], variants: [{ id: "green-v", available: true, price: 25, currency: "GBP", title: "S" }] },
  };
  const profile = { required: [], avoided: [], currency: "GBP", perItemMax: 60 };
  const plain = buildRecommendation({ chosenProductId: "plain", chosenVariantId: "plain-v", addCartReason: "An eco-friendly, soft and light choice.", observed, reviews: {}, profile } as any);
  assert.doesNotMatch(plain.whyThisOne, /eco/i);
  assert.equal(plain.whyThisOne.includes("eco"), false);
  const green = buildRecommendation({ chosenProductId: "green", chosenVariantId: "green-v", addCartReason: "Organic cotton and GOTS certified, soft on the skin.", observed, reviews: {}, profile } as any);
  assert.match(green.whyThisOne, /Organic cotton/);
});
