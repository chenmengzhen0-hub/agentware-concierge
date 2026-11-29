import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Action } from "../src/actions.ts";
import type { CartLine, CartRef, Product, SiteAdapter } from "../src/adapters/types.ts";
import { check } from "../src/gate.ts";
import { ModelPlanner } from "../src/model-planner.ts";
import { isPairingRequest, pairingChoices, pairingContext, pairingRules } from "../src/pairing.ts";
import { suggestedSizes, taskProfile, taskSize } from "../src/preferences.ts";
import { candidateRanking } from "../src/recommendation.ts";
// @ts-expect-error browser module has no TypeScript declaration
import { sizeButtons } from "../public/concierge.js";
import { RulePlanner } from "../src/rule-planner.ts";
import { loadPolicy, Runner } from "../src/runner.ts";
import { ConciergeService } from "../src/service.ts";
import { resolveProfile } from "../src/start-request.ts";
import { selectionStop } from "../src/stop-reasons.ts";

const domain = "wearetala.myshopify.com";
const at = { domain, site: "TALA" } as const;
const unknownSize = "身高180 体重70KG的男士连帽衫";
const product: Product = { id: "hoodie", title: "Pebble Men's Hoodie - Oat", description: "A fleece hoodie.", attributes: [],
  variants: ["S", "L"].map(title => ({ id: title, title, available: true, price: 30, currency: "GBP" })) };
const original: CartLine = { lineId: "original", productId: "original", variantId: "original-s", quantity: 1, unitPrice: 22, currency: "GBP" };
const add: Action = { ...at, type: "add_cart", productId: product.id, variantId: "S", quantity: 1, unitPrice: 30, currency: "GBP", reason: "fixture" };

function shop(initial: CartLine[] = [], matchElsewhere = false) {
  const lines = [...initial];
  let ref: CartRef = {};
  const sizes: Array<string | undefined> = [];
  const queries: string[] = [];
  const adapter: SiteAdapter & { shops: NonNullable<SiteAdapter["shops"]> } = {
    id: "fixture", channelLabel: "fixture", shops: matchElsewhere
      ? [at, { domain: "abulfit.myshopify.com", site: "AYBL" }] : [at],
    setTargetSize: size => { sizes.push(size); },
    cartRef: () => ref, restoreCart: value => { ref = value; },
    readCart: async () => [...lines],
    verifyAndRepair: async () => ({ matches: true, attempts: 1, differences: [], lines: [...lines] }),
    prepareCheckout: async () => ({ checkoutUrl: "https://wearetala.myshopify.com/cart/fixture" }),
    async execute(action) {
      let data: unknown;
      if (action.type === "search") { queries.push(action.query); data = matchElsewhere && action.domain === domain ? [] : [product]; }
      if (action.type === "inspect") data = product;
      if (action.type === "read_reviews") data = { productId: product.id };
      if (action.type === "add_cart") {
        const { productId, variantId, quantity, unitPrice, currency } = action;
        lines.push({ productId, variantId, quantity, unitPrice, currency, lineId: "new" });
        ref = { shop: domain, cartId: ref.cartId ?? "new-cart" };
      }
      if (action.type === "verify_cart") data = { matches: true, lines: [...lines] };
      if (action.type === "prepare_checkout") data = await adapter.prepareCheckout();
      return { summary: action.type, data, apiCalls: 0, estimatedUsd: 0 };
    },
  };
  return { adapter, lines, sizes, queries };
}

async function offline(t: { after(fn: () => Promise<void>): void }) {
  const root = await mkdtemp(join(tmpdir(), "concierge-recipient-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("recipient's measurements do not select size S, even on a direct Gate add", async t => {
  const runsRoot = await offline(t);
  const { adapter, lines, sizes } = shop();
  const profile = resolveProfile({ task: unknownSize }, undefined);
  const result = await new Runner({ adapter, runsRoot, mode: "real", taskContext: unknownSize, profile,
    planner: new RulePlanner({ shop: adapter, task: unknownSize, profile }) }).run();
  assert.equal(result.status, "stopped");
  assert.equal(result.cartSnapshot.length, 0);
  assert.equal(lines.length, 0);
  assert.deepEqual(sizes, [undefined]);
  assert.ok(result.observed?.[product.id]);
  assert.match(result.lastDecision!, /someone else.*180 cm, 70 kg.*didn't guess/i);
  assert.doesNotMatch(result.lastDecision!, /size S/i);
  const gate = check(add, { ...taskProfile(unknownSize, { ...profile, size: "S" }), stopped: false,
    step: 2, verifyFailures: {}, cartTotal: 0, observed: { [product.id]: { ...product, site: domain } } }, loadPolicy(process.cwd(), "real"));
  assert.equal(gate.kind, "deny");
  assert.equal(gate.reason, result.lastDecision);
});

test("an explicit recipient size L reaches the adapter and cart", async t => {
  const runsRoot = await offline(t);
  const { adapter, lines, sizes } = shop();
  const task = "男士连帽衫 L码";
  const profile = resolveProfile({ task }, undefined);
  await new Runner({ adapter, runsRoot, mode: "real", taskContext: task, profile,
    planner: new RulePlanner({ shop: adapter, task, profile }) }).run();
  assert.deepEqual(sizes, ["L"]);
  assert.deepEqual(lines.map(line => line.variantId), ["L"]);
});

test("an ordinary real-shop task still adds the shopper's default S", async t => {
  const runsRoot = await offline(t);
  const { adapter, lines, sizes } = shop();
  const task = "找一件连帽衫";
  const profile = resolveProfile({ task }, undefined);
  await new Runner({ adapter, runsRoot, mode: "real", taskContext: task, profile,
    planner: new RulePlanner({ shop: adapter, task, profile }) }).run();
  assert.deepEqual(sizes, ["S"]);
  assert.deepEqual(lines.map(line => line.variantId), ["S"]);
});

test("pairing wording includes references to the last item, but a fresh matching set is a new task", () => {
  for (const request of ["情侣", "情侣款", "配成一对", "跟刚才那件配", "和刚才那件一样", "couple", "matching", "to match the last one"])
    assert.equal(isPairingRequest(request), true, request);
  assert.equal(isPairingRequest("a new matching set"), false);
  assert.equal(isPairingRequest("a new matching set for my boyfriend in size L"), false);
});

test("P1-2: quantity and ordinary matches do not mean cart pairing", () => {
  for (const task of ["matching one", "to match the last one", "a couple hoodie", "情侣", "a hoodie that goes with this",
    "a couple of socks to go with this", "a matching hoodie within my budget"])
    assert.equal(isPairingRequest(task), true, task);
  for (const task of ["a couple of socks", "couple of socks", "a hoodie to match my budget", "match the price", "match my size", "match the description"])
    assert.equal(isPairingRequest(task), false, task);
});

test("P1-1: unsupported or unlisted real-shop pairings preserve the original cart", async t => {
  for (const [item, expected] of [["wristband", "wristband"], ["yoga mat", "yoga mat"], ["socks", "socks"]]) {
    const runsRoot = await offline(t);
    const { adapter, lines } = shop([original]);
    const task = `a matching ${item}`;
    const profile = resolveProfile({ task }, undefined);
    const cartRef = { shop: domain, cartId: "original-cart" };
    const previous = { cartRef, cartSnapshot: [{ ...original, title: "Pebble Hoodie - Oat", variantTitle: "S / Oat" }], cartTotal: 22, profile };
    const pairing = pairingContext(previous, task);
    const result = await new Runner({ adapter, runsRoot, mode: "real", taskContext: task, profile, pairing, followUp: true,
      previousCart: previous.cartSnapshot, followUpFrom: { cartRef, inCart: [original.variantId], cartTotal: 22 },
      planner: new RulePlanner({ shop: adapter, task, profile, pairing }) }).run();
    assert.equal(result.status, "stopped");
    assert.equal(result.lastDecision, `TALA doesn't sell ${expected}.`);
    assert.deepEqual((result.cartSnapshot as CartLine[]).map(line => line.variantId), [original.variantId]);
    assert.deepEqual(lines, [original]);
    const { timeline } = await new ConciergeService({ runsRoot, runFactory: () => { throw new Error("read only"); } }).latest();
    assert.ok(!timeline.some(e => e.action === "add_cart" && e.gate === "allow"));
    if (item !== "socks") assert.deepEqual(timeline.map(e => e.action), ["stop"]);
  }
});

test("P1-1: only implicit pieces inherit the anchor category", () => {
  const state = { cartRef: { shop: domain }, profile: { cartMax: 100 }, cartSnapshot: [
    { ...original, title: "Pebble Hoodie - Oat", variantTitle: "S / Oat" },
  ] };
  for (const task of ["matching one", "a match", "同款", "情侣款", "配一件", "matching one in blue", "配一件给我丈夫"])
    assert.equal(pairingContext(state, task).category, "hoodie", task);
  assert.equal(pairingContext(state, "matching wristband that goes with this hoodie").category, "wristband");
  assert.equal(pairingContext(state, "matching jackets").category, "jackets");
});

test("P1-3: a matching size priced in another currency names both currencies", () => {
  const profile = { required: [], avoided: [], currency: "GBP", perItemMax: 50, cartMax: 100, size: "S" };
  const usd = { ...product, variants: [{ ...product.variants[0]!, currency: "USD" }] };
  assert.equal(selectionStop("TALA", "hoodies", [usd], profile, candidateRanking("hoodie", profile)),
    "The prices are in USD, but your budget is in GBP, so I can't compare them.");
});

test("P1-4: common recipient terms never inherit the shopper's size", () => {
  for (const recipient of "丈夫 先生 爱人 伴侣 对象 男友 女友 妻子 太太 同事 同学 室友 老板 闺蜜 兄弟 孩子 宝宝 爷爷 奶奶 外公 外婆 侄子 侄女 外甥".split(" "))
    for (const verb of ["给", "帮", "替", "送"]) {
      const task = `${verb}我${recipient}买卫衣，身高180 体重70kg`;
      assert.equal(taskSize(task, "S").size, undefined, task);
      assert.match(taskSize(task, "S").sizeClarification ?? "", /180 cm, 70 kg/);
    }
  for (const recipient of "husband wife colleague coworker co-worker boss roommate flatmate kid kids baby grandma grandpa grandmother grandfather nephew niece children".split(" ").map(name => `my ${name}`).concat("someone")) {
    const task = `a hoodie for ${recipient}, 180 cm, 70 kg`;
    assert.equal(taskSize(task, "S").size, undefined, task);
    assert.match(taskSize(task, "S").sizeClarification ?? "", /180 cm, 70 kg/);
  }
  for (const task of ["给我自己买卫衣，身高180 体重70kg", "a hoodie for myself, 180 cm, 70 kg"])
    assert.deepEqual(taskSize(task, "S"), { size: "S", sizeClarification: undefined });
});

test("P2: a slash-separated variant title supplies the handed-off size", () => {
  const state = { cartRef: { shop: domain }, profile: { cartMax: 100 }, cartSnapshot: [
    { ...original, title: "Pebble Hoodie - Oat", variantTitle: "S / Oat" },
  ] };
  assert.equal(pairingContext(state, "a matching one, size L").items[0]!.size, "S");
});

test("recipient cues do not inherit S from preferences or an earlier task", async t => {
  const prior = resolveProfile({ task: "size S" }, undefined);
  for (const task of ["给我朋友买连帽衫", "a hoodie for my dad", "a men's hoodie, 180 cm and 70 kg", "给他买连帽衫"])
    assert.equal(taskProfile(task, prior).size, undefined, task);
  const runsRoot = await offline(t);
  const { adapter, lines } = shop();
  let result!: Awaited<ReturnType<Runner["run"]>>;
  const service = new ConciergeService({ runsRoot, runFactory: request => {
    const runner = new Runner({ ...request, adapter, runsRoot,
      planner: new RulePlanner({ shop: adapter, task: request!.taskContext!, profile: request!.profile }) });
    return { runDir: runner.runDir, run: async () => { result = await runner.run(); } };
  } });
  await service.startFollowUp({ taskContext: "my hoodie, size S", mode: "real", profile: prior }, "a hoodie for my boyfriend");
  await service.waitForIdle();
  assert.match(result.lastDecision!, /didn't guess/);
  assert.equal(lines.length, 0);
  assert.equal((await service.startFollowUp(result, "他的尺码是 L")).accepted, true);
  await service.waitForIdle();
  assert.deepEqual(lines.map(line => line.variantId), ["L"]);
});

test("Chinese and English pairing requests keep the old TALA cart, including after a size-only reply", async t => {
  const runsRoot = await offline(t);
  for (const [index, task, expected] of [
    ["chinese", "和刚才那件情侣款", "S"],
    ["english", "a matching one for my partner, size L", "L"],
    ["reply", unknownSize + "和刚才的那件情侣", "L"],
  ] as const) {
    const { adapter, lines, queries } = shop([original]);
    let result!: Awaited<ReturnType<Runner["run"]>>;
    let round = 0;
    const service = new ConciergeService({ runsRoot, runFactory: request => {
      const runner = new Runner({ ...request, adapter, runsRoot, runDir: join(runsRoot, index + ++round),
        planner: new RulePlanner({ shop: adapter, task: request!.taskContext!, profile: request!.profile, pairing: request!.pairing }) });
      return { runDir: runner.runDir, run: async () => { result = await runner.run(); } };
    } });
    const previous = { status: "waiting_for_human", mode: "real", taskContext: "hoodie", cartSnapshot: [{ ...original, title: "Pebble Women's Hoodie - Oat" }],
      cartRef: { shop: domain, cartId: "original-cart" }, inCart: [original.variantId], cartTotal: 22, profile: resolveProfile({}, undefined) };
    assert.ok(isPairingRequest(task));
    assert.equal((await service.startFollowUp(previous, task, undefined, undefined, true)).accepted, true);
    await service.waitForIdle();
    if (index === "reply") {
      assert.equal(result.status, "stopped");
      assert.deepEqual(lines, [original]);
      assert.match(result.lastDecision!, /didn't guess/);
      assert.equal((await service.startFollowUp(result, "L")).accepted, true);
      await service.waitForIdle();
    }
    assert.equal(result.status, "waiting_for_human", index);
    assert.equal(queries[0], "Pebble hoodie");
    assert.equal(adapter.cartRef().cartId, "original-cart");
    assert.deepEqual(lines.map(line => line.variantId), ["original-s", expected]);
    assert.equal(result.cartSnapshot.length, 2);
  }
});

test("a checked match at another shop never creates a second cart and explains why", async t => {
  const runsRoot = await offline(t);
  const { adapter, lines } = shop([original], true);
  const task = "a matching hoodie for my partner, size L";
  const profile = resolveProfile({ task }, undefined);
  const pairing = { category: "hoodie", request: task, shop: domain, remaining: 128,
    items: [{ name: "Pebble Women's Hoodie - Oat", colour: "Oat", shop: "TALA", price: 22, currency: "GBP" }] };
  const result = await new Runner({ adapter, runsRoot, mode: "real", taskContext: task, profile, pairing, followUp: true,
    previousCart: [original], followUpFrom: { cartRef: { shop: domain, cartId: "original-cart" }, inCart: [original.variantId], cartTotal: 22 },
    planner: new RulePlanner({ shop: adapter, task, profile, pairing }) }).run();
  assert.equal(result.status, "waiting_for_human");
  assert.equal(adapter.cartRef().cartId, "original-cart");
  assert.deepEqual(lines, [original]);
  assert.match(result.finalSummary!, /another shop.*separate cart/);
});

test("the same-series men's counterpart ranks ahead of an unrelated exact-colour match", () => {
  const request = "a matching hoodie for my partner, size L";
  const choices = pairingChoices({ request, category: "hoodie", shop: domain, remaining: 128,
    items: [{ name: "Pebble Women's Hoodie - Oat", colour: "Oat", shop: "TALA", price: 22, currency: "GBP" }] }, {
    official: { ...product, title: "Pebble Men's Hoodie - Slate", site: domain },
    selfMatch: { ...product, title: "Birch Men's Hoodie - Oat", site: domain },
  }, resolveProfile({ task: request }, undefined));
  assert.deepEqual(choices.map(choice => [choice.productId, choice.match]), [["official", "same_series"], ["selfMatch", "colour_match"]]);
});

test("model prompt forbids guessing the recipient's size and a proposed S is denied before mutation", async t => {
  const runsRoot = await offline(t);
  const { adapter, lines } = shop();
  let prompt = "";
  const calls = [
    ["search", { site: "TALA", query: "hoodie", reason: "look" }],
    ["inspect", { site: "TALA", productId: product.id, reason: "check" }],
    ["add_cart", add],
  ];
  const profile = resolveProfile({ task: unknownSize }, undefined);
  const model = new ModelPlanner({ protocol: "openai", baseUrl: "https://example.test", model: "fixture", apiKey: "fixture",
    realMode: true, taskContext: unknownSize, profile: { ...profile, soft: [] }, fetcher: async (_url, init) => {
      prompt = JSON.stringify(JSON.parse(String(init?.body)).messages);
      const [name, args] = calls.shift()!;
      return Response.json({ choices: [{ message: { tool_calls: [{ type: "function", function: { name, arguments: JSON.stringify(args) } }] } }], usage: {} });
    } });
  const result = await new Runner({ adapter, runsRoot, mode: "real", profile, taskContext: unknownSize,
    planner: { next: history => calls.length ? model.next(history) : Promise.resolve(null) } }).run();
  assert.match(prompt, /for someone else.*size is unknown.*do not guess/i);
  assert.doesNotMatch(prompt, /exact available size S/);
  assert.equal(lines.length, 0);
  assert.match(result.lastDecision!, /didn't guess/);
  const { timeline } = await new ConciergeService({ runsRoot, runFactory: () => { throw new Error("read only"); } }).latest();
  assert.ok(timeline.some(entry => entry.action === "add_cart" && entry.gate === "deny" && /didn't guess/.test(entry.reason)));
});

test("a size given for the new piece never relabels the handed-off line", () => {
  const state = { cartRef: { shop: domain }, cartTotal: 30, profile: { cartMax: 200 },
    cartSnapshot: [{ title: "Flared Sleeve Hoodie - Ecru", variantTitle: "Flared Sleeve Hoodie - Ecru / Color: Ecru / Size: S",
      productId: "p1", variantId: "v1", unitPrice: 30, currency: "GBP" }] };
  const pair = pairingContext(state, "和刚才那件情侣款, size L");
  assert.equal(pair.items[0]!.size, "S");
  const rules = pairingRules(pair, false);
  assert.match(rules, /"size":"S"/);
  assert.match(rules, /target size applies to the new piece only/);
});

test("someone else's size: a rough estimate says it isn't the shop's chart and never picks one", () => {
  const between = taskSize("身高180 体重70KG的男士连帽衫");
  assert.equal(between.size, undefined);
  assert.deepEqual(between.sizeOptions, ["M", "L"]);
  assert.match(between.sizeClarification!, /rough estimate.*M or L.*not the shop's size chart.*falls between two sizes.*won't pick for you/);
  assert.doesNotMatch(between.sizeClarification!, /oversized|general size chart/i);
  assert.doesNotMatch(between.sizeClarification!, /size S\b/);
  assert.deepEqual(suggestedSizes("给他买卫衣", 180, 75)?.sizes, ["L"]);
  assert.deepEqual(suggestedSizes("给他买卫衣", 180)?.sizes, ["L", "XL"], "height only gives two sizes");
  assert.deepEqual(suggestedSizes("for my girlfriend, a hoodie", undefined, 50)?.sizes, ["S", "M"], "weight only gives two sizes");
  assert.deepEqual(suggestedSizes("给他买卫衣", 165, 85)?.sizes, ["S", "XL"], "height and weight that disagree give both ends");
  const different = taskSize("给他买卫衣 165cm 85kg");
  assert.match(different.sizeClarification!, /Height and weight point to different sizes \(S and XL\), so I won't pick/);
  assert.doesNotMatch(different.sizeClarification!, /between/);
  assert.equal(taskSize("for my partner, a hoodie, 180 cm").sizeOptions, undefined, "unknown gender: just ask");
  assert.equal(taskSize("男士连帽衫 L码").sizeOptions, undefined);
  assert.equal(taskSize("身高180 体重70KG的男士连帽衫 L码").size, "L");
});

test("recipient measurements normalize supported units and reject implausible or unsupported measurements", () => {
  for (const measures of ["1.8m 150斤", "1米8 150斤", "180cm 75公斤", "身高180 体重75kg"]) {
    const result = taskSize(`给丈夫买卫衣 ${measures}`);
    assert.match(result.sizeClarification!, /180 cm, 75 kg/);
    assert.deepEqual(result.sizeOptions, ["L"]);
  }
  for (const measures of ["0cm 0kg", "999cm 999kg", "180cm 150lbs", "6ft 75kg", "身高180 体重75磅", "身高180 体重75cm"]) {
    const result = taskSize(`给他买卫衣 ${measures}`);
    assert.equal(result.sizeOptions, undefined);
    assert.match(result.sizeClarification!, /Tell me their size/);
  }
  assert.match(taskSize("给他买卫衣 0m 0斤").sizeClarification!, /0 cm, 0 kg/);
  assert.match(taskSize("给他买卫衣 999cm 1998斤").sizeClarification!, /999 cm, 999 kg/);
});

test("recipient classification is shared with the size question; shoes ask for numeric size", () => {
  assert.equal(suggestedSizes("给我丈夫买卫衣", 180, 75)?.chart, "men");
  for (const task of ["给伴侣买卫衣 180cm 75kg", "a hoodie for my colleague, 180cm 75kg"]) {
    const result = taskSize(task, "S");
    assert.equal(result.size, undefined);
    assert.equal(result.sizeOptions, undefined);
    assert.match(result.sizeClarification!, /Tell me their size/);
  }
  const shoes = taskSize("给他买鞋 180 70kg", "S");
  assert.equal(shoes.sizeOptions, undefined);
  assert.match(shoes.sizeClarification!, /e\.g\. size 7/);
});

test("size buttons appear only while the size question is open", () => {
  const reason = taskSize("身高180 体重70KG的男士连帽衫").sizeClarification;
  const open = { status: "stopped", lastDecision: reason, profile: { sizeClarification: reason, sizeOptions: ["M", "L"] } };
  assert.deepEqual(sizeButtons(open), ["M", "L"]);
  assert.deepEqual(sizeButtons({ ...open, lastDecision: "Something else." }), []);
  assert.deepEqual(sizeButtons({ ...open, status: "waiting_for_human" }), []);
  assert.deepEqual(sizeButtons(undefined), []);
});
