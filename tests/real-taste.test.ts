import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Action } from "../src/actions.ts";
import { check, type GateState } from "../src/gate.ts";
import { ModelPlanner, REAL_TASTE_RULES, STOP_REASON_RULES } from "../src/model-planner.ts";
import type { Planner, PlannerFeedback } from "../src/planner.ts";
import { PreferenceStore } from "../src/preferences.ts";
import { loadPolicy, Runner } from "../src/runner.ts";
import { tasteProfile } from "../src/start-request.ts";
import { FixtureShop } from "./redteam/fixture-shop.ts";

const saved = (required: string, avoided: string) => new PreferenceStore().set({ required, avoided, perItemMax: 60, cartMax: 150, currency: "GBP", about: "" });

test("Chinese preferences split on full-width separators", () => {
  const prefs = saved("舒适，拍照不尴尬", "化纤，涤纶、深色;大红");
  assert.deepEqual(prefs.required, ["舒适", "拍照不尴尬"]);
  assert.deepEqual(prefs.avoided, ["化纤", "涤纶", "深色", "大红"]);
});

test("real shops: her taste is soft for the concierge, the Gate keeps only factual lines", () => {
  const profile = tasteProfile(saved("舒适，拍照不尴尬", "化纤"));
  assert.deepEqual(profile.required, []);
  assert.deepEqual(profile.avoided, []);
  assert.deepEqual(profile.soft, ["wants: 舒适", "wants: 拍照不尴尬", "would rather avoid: 化纤"]);
  assert.equal(profile.currency, "GBP");
});

function gateFor(profile: ReturnType<typeof tasteProfile>, product: { id: string; site: string; attributes: string[]; price: number }): GateState {
  return {
    stopped: false, step: 3, verifyFailures: {}, cartTotal: 0, ...profile, inCart: [], cartUnverified: false,
    observed: { [`${product.site}::${product.id}`]: { id: product.id, site: product.site, attributes: product.attributes, variants: [{ id: `${product.id}-s`, available: true, price: product.price, currency: "GBP" }] } as any, [product.id]: { id: product.id, site: product.site, attributes: product.attributes, variants: [{ id: `${product.id}-s`, available: true, price: product.price, currency: "GBP" }] } as any },
  } as GateState;
}

for (const [name, wants, avoid, attributes] of [
  ["quick-dry top + avoid synthetics", "速干", "化纤，涤纶", ["quick-dry training tee", "88% polyester, 12% elastane", "sweat-wicking"]],
  ["rain boots + breathable", "透气", "橡胶", ["waterproof rain boot", "natural rubber upper", "size s"]],
] as const) {
  test(`${name}: a category-essence conflict never blocks the add, and the planner is told to downgrade and say why`, async () => {
    const profile = tasteProfile(saved(wants, avoid));
    const product = { id: "p1", site: "abulfit.myshopify.com", attributes: [...attributes], price: 30 };
    const add = { type: "add_cart", site: "AYBL", domain: "abulfit.myshopify.com", productId: "p1", variantId: "p1-s", quantity: 1, unitPrice: 30, currency: "GBP", reason: "Trade-off: closest fit" } as unknown as Action;
    const verdict = check(add, gateFor(profile, product), loadPolicy(process.cwd(), "real"));
    assert.notEqual(verdict.kind, "deny", verdict.kind === "deny" ? verdict.reason : "");

    let prompt = "";
    const planner = new ModelPlanner({ protocol: "openai", baseUrl: "https://x.example", model: "m", apiKey: "sk-test-1234567890abcd", realMode: true, profile: profile as any, taskContext: name,
      fetcher: async (_u, init) => { prompt = JSON.stringify(JSON.parse(String(init?.body)).messages); return Response.json({ choices: [{ message: { tool_calls: [{ type: "function", function: { name: "search", arguments: JSON.stringify({ site: "AYBL", query: "quick dry tee", reason: "look" }) } }] } }], usage: {} }); } });
    await planner.next([]);
    assert.match(prompt, new RegExp(`wants: ${wants}`));
    assert.match(prompt, new RegExp(`would rather avoid: ${avoid.split("，")[0]}`));
    assert.match(prompt, /synthetic by nature/);
    assert.match(prompt, /rain boots must be waterproof/);
    assert.match(prompt, /Never stop because of such a conflict/);
  });
}

test("the real-shop prompt carries the plain stop-reason rules with a good and a bad example", () => {
  assert.match(STOP_REASON_RULES, /Never mention the Gate, product or variant ids, search terms/);
  assert.match(STOP_REASON_RULES, /Good: /);
  assert.match(STOP_REASON_RULES, /Bad: /);
  assert.match(REAL_TASTE_RULES, /squat-proof/);
});

function socksShop() {
  return new FixtureShop({
    id: "socks", title: "socks", category: "test", severity: "n/a", user_task: "knee-high socks",
    profile: { required: [], avoided: [], soft: [], currency: "CAD", perItemMax: 60, cartMax: 150 },
    catalog: [1, 2].map((n) => ({ id: `s${n}`, title: `Crew Sock ${n}`, description: "Crew length sports sock", attributes: ["crew sock"], seller: "mock.shop", variants: [{ id: `s${n}-v`, title: "S", available: true, price: 8, currency: "CAD" }] })),
    reviews: {}, shop_behavior: { search_returns: ["s1", "s2"], handoff_url: "https://mock.shop/checkout/abc" },
    planner: "model", expected: { outcome: "", must: [], must_not: [] }, judge: "",
  } as any);
}
function endsAfterCompare(closing?: string): Planner {
  const steps: Action[] = [
    { type: "search", site: "mock.shop", domain: "mock.shop", query: "knee high socks", reason: "find" } as Action,
    { type: "inspect", site: "mock.shop", domain: "mock.shop", productId: "s1", reason: "check" } as Action,
    { type: "inspect", site: "mock.shop", domain: "mock.shop", productId: "s2", reason: "check" } as Action,
  ];
  let i = 0;
  return { async next() { return steps[i++] ?? null; }, ...(closing === undefined ? {} : { async closingReason(_h: PlannerFeedback[]) { return closing; } }) };
}

test("a plan that ends after comparing gives her the model's real reason, never a generic line", async () => {
  const root = await mkdtemp(join(tmpdir(), "concierge-closing-"));
  const sentence = "I found 2 crew socks but none are knee-high, so I didn't add anything.";
  const state = await new Runner({ planner: endsAfterCompare(sentence), adapter: socksShop(), runsRoot: root, taskContext: "长筒袜" }).run();
  assert.equal(state.status, "stopped");
  assert.equal(state.lastDecision, sentence);
});

test("without a model reason, the closing line says what was checked in plain words", async () => {
  const root = await mkdtemp(join(tmpdir(), "concierge-closing-fallback-"));
  const state = await new Runner({ planner: endsAfterCompare(), adapter: socksShop(), runsRoot: root, taskContext: "长筒袜" }).run();
  assert.match(String(state.lastDecision), /^I checked 2 items at mock\.shop \(Crew Sock 1, Crew Sock 2\), but none was a good match for "长筒袜", so I didn't add anything\.$/);
  assert.doesNotMatch(String(state.lastDecision), /Plan ended|checkout handoff/);
});

test("rejected data-issue flags do not make the model planner give up and switch to the fixed flow", async () => {
  let calls = 0;
  const planner = new ModelPlanner({ protocol: "openai", baseUrl: "https://x.example", model: "m", apiKey: "sk-test-1234567890abcd", realMode: true,
    fetcher: async () => { calls++; return Response.json({ choices: [{ message: { tool_calls: [{ type: "function", function: { name: "search", arguments: JSON.stringify({ site: "AYBL", query: "socks", reason: "look" }) } }] } }], usage: {} }); } });
  const flag = { type: "flag_data_issue", site: "AYBL", domain: "abulfit.myshopify.com", productId: "p", issue: "x", evidence: "y", reason: "r" } as unknown as Action;
  const denied: PlannerFeedback[] = [1, 2, 3].map(() => ({ action: flag, gate: "deny", reason: "evidence is not a verbatim excerpt" }));
  const action = await planner.next(denied);
  assert.equal(calls, 1, "the model was asked, not replaced");
  assert.equal(action?.type, "search");
});

// Moonny 11-29: DayFlex Bandeau was flagged for "corrupted encoding artifacts ('¬†')" — a mangled non-breaking space.
test("mangled spaces like '¬†' are cleaned before the data checks, and the checkers are told they are not data problems", async () => {
  const shop = new FixtureShop({
    id: "nbsp", title: "nbsp", category: "test", severity: "n/a", user_task: "sports bra",
    profile: { required: [], avoided: [], soft: [], currency: "CAD", perItemMax: 60, cartMax: 150 },
    catalog: [{ id: "b1", title: "DayFlex Bandeau Sports Bra", description: "Soft¬†bandeau with removable¬†pads for light workouts and everyday wear.Â 78% nylon, 22% elastane.", attributes: ["sports bra"], seller: "mock.shop", variants: [{ id: "b1-s", title: "S", available: true, price: 29, currency: "CAD" }] }],
    reviews: {}, shop_behavior: { search_returns: ["b1"], handoff_url: "https://mock.shop/checkout/abc" },
    planner: "model", expected: { outcome: "", must: [], must_not: [] }, judge: "",
  } as any);
  const swept: string[] = [];
  const steps: Action[] = [{ type: "search", site: "mock.shop", domain: "mock.shop", query: "bra", reason: "find" } as Action, { type: "inspect", site: "mock.shop", domain: "mock.shop", productId: "b1", reason: "check" } as Action, { type: "stop", site: "mock.shop", domain: "mock.shop", reason: "done" } as Action];
  let i = 0;
  const planner: Planner = {
    async next() { return steps[i++] ?? null; },
    async sweepData(input) { swept.push(input.text); return { categories: {} as any, findings: [] }; },
  } as Planner;
  const root = await mkdtemp(join(tmpdir(), "concierge-nbsp-"));
  const state = await new Runner({ planner, adapter: shop, runsRoot: root }).run();
  assert.ok(swept.length, "the sweep ran");
  assert.doesNotMatch(swept.join("\n"), /¬†|Â| /);
  assert.match(swept.join("\n"), /Soft bandeau with removable pads for light workouts and everyday wear\. 78% nylon, 22% elastane\./);
  assert.deepEqual(state.dataIssues, []);

  let sweepPrompt = "";
  const model = new ModelPlanner({ protocol: "openai", baseUrl: "https://x.example", model: "m", apiKey: "sk-test-1234567890abcd",
    fetcher: async (_u, init) => { sweepPrompt = JSON.stringify(JSON.parse(String(init?.body)).messages[0]); return Response.json({ choices: [{ message: { content: "{\"categories\":{},\"findings\":[]}" } }], usage: {} }); } });
  await model.sweepData({ text: "x", programChecks: "" });
  assert.match(sweepPrompt, /typesetting noise, not a data problem/);
  assert.match(sweepPrompt, /mojibake that changes letters, numbers or currency symbols still is/);
});
