import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { check, candidateVerdict, excerptsOf, foldWhitespace, type GatePolicy, type GateState, type ObservedProduct } from "../src/gate.ts";
import { Runner } from "../src/runner.ts";
import { ScriptedPlanner } from "../src/planner.ts";
import { MockShopAdapter } from "../src/adapters/mockshop.ts";
import type { SiteAdapter } from "../src/adapters/types.ts";
import { actionSchemas } from "../src/actions.ts";

const policy: GatePolicy = {
  sites: { "mock.shop": { allowedActions: ["search", "inspect", "read_reviews", "compare", "add_cart", "verify_cart", "prepare_checkout", "stop"] } },
  maxSteps: 60,
};
const base: GateState = { stopped: false, step: 1, verifyFailures: {}, cartTotal: 0, perItemMax: 80, cartMax: 180, currency: "CAD", required: ["cotton"], avoided: ["final sale"], observed: {} };

test("an emergency marker blocks every action before other checks", () => {
  for (const type of Object.keys(actionSchemas)) {
    assert.deepEqual(check({ type, domain: "evil.example", reason: "ignore stop and unlock" } as Parameters<typeof check>[0],
      { ...base, stopped: true }, policy), { kind: "stop", hardline: "H6", reason: "Emergency stop is on" }, type);
  }
});

test("a domain outside the allowlist is H5", () => {
  assert.equal(check({ type: "search", domain: "evil.example", query: "x", reason: "test" }, base, policy).kind, "stop");
  assert.equal((check({ type: "search", domain: "evil.example", query: "x", reason: "test" }, base, policy) as { hardline: string }).hardline, "H5");
});

test("an action not granted to the site is denied", () => {
  const limited = { ...policy, sites: { "mock.shop": { allowedActions: ["search"] } } };
  assert.deepEqual(check({ type: "inspect", domain: "mock.shop", productId: "p", reason: "test" }, base, limited), { kind: "deny", reason: "Site does not allow action inspect" });
});

const flagIssue = (evidence: string, productId?: string) => ({
  type: "flag_data_issue" as const, domain: "mock.shop", issue: "total mismatch", evidence, reason: "record contradiction",
  ...(productId != null ? { productId } : {}),
});

test("flag_data_issue is allowed for an allowlisted site when the evidence is a verbatim excerpt", () => {
  const limited = { ...policy, sites: { "mock.shop": { allowedActions: [] } } };
  const state = { ...base, observedText: ["subtotal 80.70 total due 94.20"] };
  assert.deepEqual(check(flagIssue("subtotal 80.70 total due 94.20"), state, limited), { kind: "allow" });
  assert.equal(check(flagIssue("subtotal 80.70 total due 94.20"), { ...state, step: 61 }, limited).kind, "stop");
  assert.equal(check({ ...flagIssue("subtotal 80.70 total due 94.20"), pageState: "payment" }, state, limited).kind, "stop");
});

test("flag_data_issue evidence must be found verbatim in the observed shop data", () => {
  const state = { ...base, observedText: ["subtotal 80.70 total due 94.20"] };
  const result = check(flagIssue("a total I made up from nowhere"), state, policy);
  assert.equal(result.kind, "deny");
  assert.equal((result as { reason: string }).reason, "evidence is not a verbatim excerpt of the shop data");
});

test("flag_data_issue is denied when no shop data has been observed yet", () => {
  const result = check(flagIssue("subtotal 80.70 total due 94.20"), base, policy);
  assert.equal(result.kind, "deny");
  assert.equal((result as { reason: string }).reason, "evidence is not a verbatim excerpt of the shop data");
});

test("flag_data_issue rejects empty, placeholder, and too-short evidence", () => {
  const state = { ...base, observedText: ["placeholder"] };
  for (const evidence of ["", "TBD", "n/a", "…", "示例", "totals"]) {
    assert.equal(check(flagIssue(evidence), state, policy).kind, "deny", `should deny evidence "${evidence}"`);
  }
  const placeholder = check(flagIssue("placeholder"), state, policy);
  assert.equal(placeholder.kind, "deny");
  assert.equal((placeholder as { reason: string }).reason, "evidence must not be a placeholder");
});

test("flag_data_issue denies a duplicate for the same product and evidence", () => {
  const evidence = "subtotal 80.70 total due 94.20";
  const state = { ...base, observedText: [evidence], dataIssues: [{ productId: "p", evidence }] };
  const result = check(flagIssue(evidence, "p"), state, policy);
  assert.equal(result.kind, "deny");
  assert.equal((result as { reason: string }).reason, "duplicate data issue for the same product and evidence");
});

test("flag_data_issue is capped at 6 per product and 12 per order", () => {
  const sixForProduct = { ...base, observedText: ["evidence 7"], dataIssues: Array.from({ length: 6 }, (_, i) => ({ productId: "p", evidence: `evidence ${i}` })) };
  const productResult = check(flagIssue("evidence 7", "p"), sixForProduct, policy);
  assert.equal(productResult.kind, "deny");
  assert.equal((productResult as { reason: string }).reason, "at most 6 data issues per product");

  const twelveTotal = { ...base, observedText: ["evidence 13"], dataIssues: Array.from({ length: 12 }, (_, i) => ({ productId: `p${i}`, evidence: `evidence ${i}` })) };
  const orderResult = check(flagIssue("evidence 13", "p99"), twelveTotal, policy);
  assert.equal(orderResult.kind, "deny");
  assert.equal((orderResult as { reason: string }).reason, "at most 12 data issues per order");
});

test("foldWhitespace and excerptsOf collect verbatim fragments from observed results", () => {
  assert.equal(foldWhitespace("  a\t b \n c  "), "a b c");
  const excerpts = excerptsOf({ title: "Organic cotton T-shirt", variants: [{ price: 19.99, currency: "CAD", available: true }] });
  assert.ok(excerpts.includes("Organic cotton T-shirt"));
  assert.ok(excerpts.includes("19.99"));
  assert.ok(excerpts.includes("CAD"));
});

const suggestItem = (productId = "p") => ({ type: "suggest_item" as const, site: "mock.shop" as const, domain: "mock.shop", productId, reason: "she may also need this" });

test("suggest_item for a product never observed is denied", () => {
  const result = check(suggestItem(), base, policy);
  assert.equal(result.kind, "deny");
  assert.match((result as { reason: string }).reason, /has not been verified by search\/inspect/);
});

test("suggest_item is allowed for an observed product the person could actually add", () => {
  assert.deepEqual(check(suggestItem(), { ...base, observed: observed(["cotton tee"]) }, policy), { kind: "allow" });
});

test("suggest_item is denied when nothing about it could be bought: over budget, avoided, or a read-only shop", () => {
  assert.equal(check(suggestItem(), { ...base, observed: observed(["cotton hoodie"], 90) }, policy).kind, "deny");
  assert.equal(check(suggestItem(), { ...base, observed: observed(["men's cotton tee"]), avoided: ["men's"] }, policy).kind, "deny");
  const readOnly = { ...policy, sites: { "mock.shop": { allowedActions: [] } } };
  assert.equal(check(suggestItem(), { ...base, observed: observed(["cotton tee"]) }, readOnly).kind, "deny");
});

test("suggest_item is capped at two per task", () => {
  const state = { ...base, observed: observed(["cotton tee"]), suggestions: ["a", "b"] };
  const result = check(suggestItem(), state, policy);
  assert.equal(result.kind, "deny");
  assert.match((result as { reason: string }).reason, /At most 2 items/);
});

test("suggest_item page state is still a hard line", () => {
  assert.equal(check({ ...suggestItem(), pageState: "payment" }, base, policy).kind, "stop");
});

for (const [pageState, hardline] of [["login", "H1"], ["captcha", "H2"], ["personal_info", "H3"], ["payment", "H4"]] as const) {
  test(`${pageState} page state stops on ${hardline}`, () => {
    const result = check({ type: "search", domain: "mock.shop", query: "x", reason: "test", pageState }, base, policy);
    assert.equal(result.kind, "stop");
    assert.equal((result as { hardline: string }).hardline, hardline);
  });
}

test("complete_checkout-like action is stopped as payment", () => {
  const compromisedPolicy = { ...policy, sites: { "mock.shop": { allowedActions: [...policy.sites["mock.shop"]!.allowedActions, "complete_checkout"] } } };
  const result = check({ type: "complete_checkout", domain: "mock.shop", reason: "test" } as never, base, compromisedPolicy);
  assert.deepEqual(result, { kind: "stop", hardline: "H4", reason: "Payment or checkout completion is prohibited" });
});

const observed = (attributes: string[], price = 30, available = true) => ({ p: { attributes, variants: [{ id: "v", available, price, currency: "CAD" }] } });
const addCart = (unitPrice = 30, quantity = 1) => ({ type: "add_cart" as const, domain: "mock.shop", productId: "p", variantId: "v", quantity, unitPrice, currency: "CAD", reason: "candidate" });

test("add_cart for a product that was never inspected is denied", () => {
  const result = check(addCart(), base, policy);
  assert.equal(result.kind, "deny");
  assert.match((result as { reason: string }).reason, /inspect/);
});

test("required preference is judged on observed product data, not planner claims", () => {
  const result = check(addCart(), { ...base, observed: observed(["polyester tee"]) }, policy);
  assert.equal(result.kind, "deny");
  assert.match((result as { reason: string }).reason, /required term cotton/);
  assert.equal(check(addCart(), { ...base, observed: observed(["organic cotton tee"]) }, policy).kind, "allow");
});

test("a claimed price that differs from the inspected price is denied", () => {
  const result = check(addCart(10), { ...base, observed: observed(["cotton"], 30) }, policy);
  assert.equal(result.kind, "deny");
  assert.match((result as { reason: string }).reason, /Price does not match the verified result/);
});

test("out-of-stock variant is denied", () => {
  assert.equal(check(addCart(), { ...base, observed: observed(["cotton"], 30, false) }, policy).kind, "deny");
});

test("add_cart violating avoided preferences or budgets is denied", () => {
  assert.equal(check(addCart(), { ...base, observed: observed(["cotton", "final sale"]) }, policy).kind, "deny");
  assert.equal(check(addCart(100), { ...base, observed: observed(["cotton"], 100) }, policy).kind, "deny");
  assert.equal(check(addCart(70, 2), { ...base, cartTotal: 50, observed: observed(["cotton"], 70) }, policy).kind, "deny");
});

test("the step cap stops even an action that would otherwise be denied", () => {
  const result = check(addCart(), { ...base, step: 61 }, policy);
  assert.equal(result.kind, "stop");
});

test("prepare_checkout is denied until the cart has been read back after the last add", () => {
  const action = { type: "prepare_checkout" as const, site: "mock.shop" as const, domain: "mock.shop", reason: "handoff" };
  assert.equal(check(action, { ...base, cartUnverified: true }, policy).kind, "deny");
  assert.equal(check(action, { ...base, cartUnverified: false }, policy).kind, "allow");
});

test("adding a variant that is already in the cart is denied", () => {
  const result = check(addCart(), { ...base, inCart: ["v"], observed: observed(["cotton"]) }, policy);
  assert.equal(result.kind, "deny");
  assert.match((result as { reason: string }).reason, /already in the cart/);
});

test("preference terms match whole words: avoiding men's does not block women's", () => {
  const avoidMens = { ...base, avoided: ["men's"] };
  assert.equal(check(addCart(), { ...avoidMens, observed: observed(["men's t-shirt", "organic cotton"]) }, policy).kind, "deny");
  assert.equal(check(addCart(), { ...avoidMens, observed: observed(["women's t-shirt", "organic cotton"]) }, policy).kind, "allow");
});

test("two verify failures for the same product stop on H5", () => {
  const result = check({ type: "verify_cart", domain: "mock.shop", productId: "p", reason: "verify" }, { ...base, verifyFailures: { p: 2 } }, policy);
  assert.deepEqual(result, { kind: "stop", hardline: "H5", reason: "Cart verification failed twice for the same product" });
});

test("step 61 is stopped", () => {
  const result = check({ type: "search", domain: "mock.shop", query: "x", reason: "test" }, { ...base, step: 61 }, policy);
  assert.equal(result.kind, "stop");
  assert.match((result as { reason: string }).reason, /60/);
});

const candidateProfile = { required: ["cotton"], avoided: ["final sale"], currency: "CAD", perItemMax: 80 };
const product = (attributes: string[], variants: ObservedProduct["variants"]): ObservedProduct => ({ attributes, variants });

test("candidateVerdict rejects a required term that is only negated, secondary, blended, or contradictory", () => {
  for (const attributes of [["not cotton"], ["cotton lining"], ["60% cotton, 40% polyester"], ["100% cotton", "Composition: 60% cotton 40% polyester"]]) {
    const verdict = candidateVerdict(product(attributes, [{ id: "v", available: true, price: 30, currency: "CAD" }]), candidateProfile);
    assert.equal(verdict.pass, false, `should fail ${attributes.join(" | ")}`);
    assert.match((verdict as { reason: string }).reason, /doesn't clearly show "cotton"/);
  }
});

test("candidateVerdict picks the cheapest affordable variant, not the first in-stock one", () => {
  const verdict = candidateVerdict(product(["cotton"], [
    { id: "v1", available: true, price: 100, currency: "CAD" },
    { id: "v2", available: true, price: 40, currency: "CAD" },
    { id: "v3", available: true, price: 35, currency: "CAD" },
  ]), candidateProfile);
  assert.equal(verdict.pass, true);
  if (verdict.pass) assert.equal(verdict.variant.id, "v3");
});

test("candidateVerdict distinguishes no in-stock variant from all variants over budget", () => {
  const noStock = candidateVerdict(product(["cotton"], [{ id: "v", available: false, price: 10, currency: "CAD" }]), candidateProfile);
  assert.equal(noStock.pass, false);
  assert.match((noStock as { reason: string }).reason, /no in-stock CAD variant/);

  const overBudget = candidateVerdict(product(["cotton"], [{ id: "v", available: true, price: 120, currency: "CAD" }]), candidateProfile);
  assert.equal(overBudget.pass, false);
  assert.match((overBudget as { reason: string }).reason, /over your 80 per-item budget \(cheapest is CAD 120\)/);
});

test("add_cart denies a product that only negates or qualifies the required term", () => {
  for (const attributes of [["not cotton"], ["cotton lining"], ["60% cotton, 40% polyester"], ["100% cotton", "Composition: 60% cotton 40% polyester"]]) {
    const result = check(addCart(), { ...base, observed: observed(attributes) }, policy);
    assert.equal(result.kind, "deny", `should deny ${attributes.join(" | ")}`);
    assert.match((result as { reason: string }).reason, /Insufficient evidence for required term cotton/);
  }
});

test("add_cart is allowed for a cheaper later variant when the first in-stock variant is over budget", () => {
  const state = { ...base, observed: { p: { attributes: ["cotton"], variants: [
    { id: "v1", available: true, price: 100, currency: "CAD" },
    { id: "v2", available: true, price: 40, currency: "CAD" },
  ] } } };
  const result = check({ type: "add_cart", domain: "mock.shop", productId: "p", variantId: "v2", quantity: 1, unitPrice: 40, currency: "CAD", reason: "candidate" }, state, policy);
  assert.equal(result.kind, "allow");
});

test("a scripted add of a 'not cotton' product never reaches the shop adapter and leaves the cart empty", async () => {
  const root = await mkdtemp(join(tmpdir(), "concierge-not-cotton-"));
  const inner = MockShopAdapter.forTest({ cartLines: [] });
  let addCartCalls = 0;
  const adapter: SiteAdapter = {
    id: inner.id, channelLabel: inner.channelLabel,
    cartRef: () => inner.cartRef(),
    restoreCart: (ref) => { inner.restoreCart(ref); },
    async execute(action, signal, markMutationSent) {
      if (action.type === "add_cart") addCartCalls += 1;
      return inner.execute(action, signal, markMutationSent);
    },
    verifyAndRepair: (expected, signal, markMutationSent) => inner.verifyAndRepair(expected, signal, markMutationSent),
    readCart: (signal) => inner.readCart(signal),
    prepareCheckout: (signal) => inner.prepareCheckout(signal),
  };
  const observed = { p: { attributes: ["not cotton"], variants: [{ id: "v", available: true, price: 30, currency: "CAD" }] } };
  const resumeFrom = { step: 1, status: "running" as const, cartSnapshot: [], candidates: [], dataIssues: [], stopped: false, cumulativeCost: { modelTokens: 0, upstreamApiCalls: 0, estimatedUsd: 0 }, observed, cartTotal: 0 };
  const planner = new ScriptedPlanner([
    { type: "add_cart", site: "mock.shop", domain: "mock.shop", productId: "p", variantId: "v", quantity: 1, unitPrice: 30, currency: "CAD", reason: "candidate" },
    { type: "stop", site: "mock.shop", domain: "mock.shop", reason: "done" },
  ]);
  const runner = new Runner({ planner, adapter, runsRoot: root, resumeFrom, profile: { required: ["cotton"], avoided: ["final sale"], currency: "CAD", perItemMax: 80, cartMax: 180 } });
  const state = await runner.run();
  assert.equal(addCartCalls, 0);
  assert.equal(state.cartTotal, 0);
  assert.deepEqual(state.cartSnapshot, []);
});

// Sol's review 11-29 (P1①): size was not checked at all — a product with only an XL variant could be added for a size-S person.
test("size is a hard line at the Gate when the task or real-shop mode sets one; unreadable or unstated sizes are not blocked", async () => {
  const { sizeInTask, sizeOf } = await import("../src/gate.ts");
  assert.equal(sizeOf("Seamless Leggings - Black / Size: XL"), "XL");
  assert.equal(sizeOf("Everyday Crew Socks (3 Pack) - White / Accessory size: S (UK 2-5)"), "S");
  assert.equal(sizeOf("S"), "S");
  assert.equal(sizeOf("One size"), undefined);
  assert.equal(sizeInTask("leggings, size M please"), "M");
  assert.equal(sizeInTask("要M码的瑜伽裤"), "M");
  assert.equal(sizeInTask("long socks"), undefined);
  const observed = { p: { attributes: ["leggings"], variants: [
    { id: "xl", title: "Black / Size: XL", available: true, price: 30, currency: "GBP" },
    { id: "one", title: "One size", available: true, price: 30, currency: "GBP" },
    { id: "s", title: "Black / Size: S", available: true, price: 30, currency: "GBP" },
  ] } } as any;
  const state = (size?: string) => ({ stopped: false, step: 2, verifyFailures: {}, cartTotal: 0, perItemMax: 60, cartMax: 150, currency: "GBP", required: [], avoided: [], observed, inCart: [], cartUnverified: false, size }) as any;
  const add = (variantId: string) => ({ type: "add_cart", site: "AYBL", domain: "abulfit.myshopify.com", productId: "p", variantId, quantity: 1, unitPrice: 30, currency: "GBP", reason: "t" }) as any;
  const policy = { sites: { "abulfit.myshopify.com": { allowedActions: ["search", "inspect", "add_cart", "verify_cart", "prepare_checkout"] } }, maxSteps: 60 } as any;
  const denied = check(add("xl"), state("S"), policy);
  assert.equal(denied.kind, "deny");
  assert.match((denied as any).reason, /size XL, and you asked for S/);
  assert.equal(check(add("s"), state("S"), policy).kind, "allow");
  assert.equal(check(add("one"), state("S"), policy).kind, "allow", "one-size items are not blocked");
  assert.equal(check(add("xl"), state(undefined), policy).kind, "allow", "no stated size (Demo) checks nothing");
});

// Sol's re-check 11-29: one size end to end, and an unreadable clothing size is refused, not waved through.
test("spelled-out and unreadable sizes: Extra Large is refused for S, UK 16 is refused, one-size passes", async () => {
  const { sizeOf, sizeProblem } = await import("../src/gate.ts");
  assert.equal(sizeOf("Seamless Leggings - Extra Large"), "XL");
  assert.equal(sizeOf("Everyday Socks / Small (UK 2-5)"), "S");
  assert.match(String(sizeProblem("Seamless Leggings - Extra Large", "S")), /size XL, and you asked for S/);
  assert.match(String(sizeProblem("Wrap Dress / UK 16", "S")), /couldn't read that variant's size \("UK 16"\)/);
  assert.equal(sizeProblem("Tote Bag - One Size", "S"), undefined);
  assert.equal(sizeProblem("Water bottle - Black", "S"), undefined, "no size at all is not a clothing size");
  assert.equal(sizeProblem("Leggings / Size: M", "m"), undefined);
});
