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
import { taskProfile } from "../src/preferences.ts";
import { RulePlanner } from "../src/rule-planner.ts";
import { loadPolicy, Runner } from "../src/runner.ts";
import { ConciergeService } from "../src/service.ts";
import { resolveProfile } from "../src/start-request.ts";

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
