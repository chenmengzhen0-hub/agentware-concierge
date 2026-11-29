import test from "node:test";
import assert from "node:assert/strict";
import { buildRecommendation, extractNotMet, notMetList, otherWaysToChoose, whyThisOne } from "../src/recommendation.ts";
import type { ObservedProduct } from "../src/gate.ts";
import type { Review } from "../src/reviews.ts";

const profile = { required: ["cotton"], avoided: ["final sale", "men's"], currency: "CAD", perItemMax: 80, cartMax: 180 };

const tee = (id: string, attributes: string[], price = 40, title = "Small / Green"): [string, ObservedProduct] => [
  id,
  { attributes, variants: [{ id: `${id}-v`, available: true, price, currency: "CAD", title }] },
];

const review = (rating: number): Review => ({ rating, text: "neutral note", date: "2026-11-01" });
const waysFor = (observed: Record<string, ObservedProduct>, reviews: Record<string, Review[]> = {}) =>
  otherWaysToChoose({ chosenProductId: "chosen", chosenVariantId: "chosen-v", observed, reviews, profile });

test("whyThisOne keeps one sentence and drops the unmet-preference fragments", () => {
  const reason = "100% organic cotton women's tee, CAD 40, within budget. soft preference not met: light colour (this one only comes in green).";
  assert.equal(whyThisOne(reason), "100% organic cotton women's tee, CAD 40, within budget.");
});

test("extractNotMet parses preference name and parenthesised reason", () => {
  const items = extractNotMet("added. soft preference not met: light colour (only comes in green, olive, ocean). soft preference not met: small logo (large print).");
  assert.deepEqual(items, [
    { preference: "light colour", reason: "only comes in green, olive, ocean" },
    { preference: "small logo", reason: "large print" },
  ]);
});

test("the same unmet preference across two steps is shown once", () => {
  const add = "best cotton tee, CAD 40, within budget. soft preference not met: light colour (only green).";
  const handoff = "cart ready. soft preference not met: light colour (only green).";
  assert.deepEqual(notMetList([add, handoff]), [{ preference: "light colour", reason: "only green" }]);
});

test("options come only from inspected (observed) products and ruled-out lists the failures", () => {
  const observed: Record<string, ObservedProduct> = Object.fromEntries([
    tee("chosen", ["organic cotton women's tee"]),
    tee("option", ["organic cotton women's tee"], 35),
    tee("mens", ["men's cotton tee"], 25),
  ]);
  // "neverInspected" would pass hard constraints but is not in observed, so it must never appear.
  const recommendation = buildRecommendation({
    chosenProductId: "chosen", chosenVariantId: "chosen-v",
    addCartReason: "organic cotton women's tee, CAD 40, within budget.",
    observed, reviews: {},
    profile,
  });
  assert.deepEqual(recommendation.options.map((option) => option.productId), ["option"]);
  assert.equal(recommendation.options.some((option) => option.productId === "neverInspected"), false);
  assert.deepEqual(recommendation.ruledOut.map((item) => item.productId), ["mens"]);
  assert.match(recommendation.ruledOut[0]!.reason, /avoid men's/);
});

test("an over-budget option is ruled out, never offered as a switchable option", () => {
  const observed: Record<string, ObservedProduct> = Object.fromEntries([
    tee("chosen", ["organic cotton women's tee"]),
    tee("expensive", ["organic cotton women's tee"], 120),
  ]);
  const recommendation = buildRecommendation({
    chosenProductId: "chosen", chosenVariantId: "chosen-v",
    addCartReason: "organic cotton tee, CAD 40, within budget.",
    observed, reviews: {},
    profile,
  });
  assert.equal(recommendation.options.length, 0);
  assert.deepEqual(recommendation.ruledOut.map((item) => item.productId), ["expensive"]);
  assert.match(recommendation.ruledOut[0]!.reason, /per-item budget/);
});

test("at most two switchable options are kept", () => {
  const observed: Record<string, ObservedProduct> = Object.fromEntries([
    tee("chosen", ["organic cotton women's tee"]),
    tee("a", ["organic cotton women's tee"], 30),
    tee("b", ["organic cotton women's tee"], 35),
    tee("c", ["organic cotton women's tee"], 45),
  ]);
  const recommendation = buildRecommendation({
    chosenProductId: "chosen", chosenVariantId: "chosen-v",
    addCartReason: "organic cotton tee, CAD 40, within budget.",
    observed, reviews: {},
    profile,
  });
  assert.equal(recommendation.options.length, 2);
});

test("step_up over 10.1% is not shown; exactly 10% is shown and flagged over-budget", () => {
  const observed: Record<string, ObservedProduct> = Object.fromEntries([
    tee("chosen", ["organic cotton tee"]),
    tee("at-ten", ["100% cotton tee"], 88),   // 80 × 1.10
    tee("over-ten", ["100% cotton tee"], 88.08), // 80 × 1.101
  ]);
  const ways = waysFor(observed);
  const stepUps = ways.filter((way) => way.kind === "step_up");
  assert.equal(stepUps.some((way) => way.productId === "at-ten"), true);
  assert.equal(stepUps.some((way) => way.productId === "over-ten"), false);
  const atTen = stepUps.find((way) => way.productId === "at-ten")!;
  assert.equal(atTen.overBudget, true);
});

test("a pricier product with no 'better' evidence never becomes a step_up card", () => {
  const observed: Record<string, ObservedProduct> = Object.fromEntries([
    tee("chosen", ["organic cotton tee"]),
    tee("plain-pricier", ["cotton tee"], 50), // no "100%", no reviews
  ]);
  const ways = waysFor(observed);
  assert.equal(ways.some((way) => way.productId === "plain-pricier"), false);
});

test("composition evidence: a 100% cotton step_up is offered", () => {
  const observed: Record<string, ObservedProduct> = Object.fromEntries([
    tee("chosen", ["organic cotton tee"]),
    tee("full-cotton", ["100% cotton tee"], 46),
  ]);
  const ways = waysFor(observed);
  const stepUp = ways.find((way) => way.kind === "step_up" && way.productId === "full-cotton")!;
  assert.ok(stepUp);
  assert.equal(stepUp.overBudget, false);
  assert.ok(stepUp.evidence.some((line) => line.includes("100% cotton")));
});

test("rating evidence: a step_up with a clearly better average is offered", () => {
  const observed: Record<string, ObservedProduct> = Object.fromEntries([
    tee("chosen", ["organic cotton tee"]),
    tee("better-rated", ["cotton tee"], 44),
  ]);
  const reviews = { chosen: [4, 4, 4].map(review), "better-rated": [4.5, 4.5, 4.5].map(review) };
  const ways = waysFor(observed, reviews);
  const stepUp = ways.find((way) => way.kind === "step_up" && way.productId === "better-rated")!;
  assert.ok(stepUp);
  assert.ok(stepUp.evidence.some((line) => line.includes("4.5")));
  assert.ok(stepUp.evidence.some((line) => line.includes("4.0")));
});

test("cheaper cards only appear at or under 85% of the pick", () => {
  const observed: Record<string, ObservedProduct> = Object.fromEntries([
    tee("chosen", ["organic cotton tee"]),
    tee("at-85", ["cotton tee"], 34),      // 40 × 0.85
    tee("over-85", ["cotton tee"], 34.01),
  ]);
  const ways = waysFor(observed);
  assert.equal(ways.some((way) => way.kind === "cheaper" && way.productId === "at-85"), true);
  assert.equal(ways.some((way) => way.productId === "over-85"), false);
});

test("cheaper cards write out the downsides: fewer colours and last season", () => {
  const chosenVariants = [
    { id: "chosen-v", available: true, price: 40, currency: "CAD", title: "Small / Green" },
    { id: "chosen-v2", available: true, price: 40, currency: "CAD", title: "Small / Olive" },
    { id: "chosen-v3", available: true, price: 40, currency: "CAD", title: "Small / Ocean" },
  ];
  const observed: Record<string, ObservedProduct> = {
    chosen: { attributes: ["organic cotton tee"], variants: chosenVariants },
    old: { attributes: ["cotton tee, last season"], variants: [{ id: "old-v", available: true, price: 30, currency: "CAD", title: "Small / Green" }] },
  };
  const ways = waysFor(observed);
  const cheaper = ways.find((way) => way.kind === "cheaper" && way.productId === "old")!;
  assert.ok(cheaper);
  assert.ok(cheaper.evidence.some((line) => line.includes("last season")));
  assert.ok(cheaper.evidence.some((line) => line.includes("3 colours for your pick")));
  assert.ok(cheaper.delta.includes("last season"));
  assert.ok(cheaper.delta.includes("2 fewer colours"));
});

test("a cheaper card with no downside found says so", () => {
  const observed: Record<string, ObservedProduct> = Object.fromEntries([
    tee("chosen", ["organic cotton tee"]),
    tee("cheap-plain", ["cotton tee"], 30),
  ]);
  const ways = waysFor(observed);
  const cheaper = ways.find((way) => way.kind === "cheaper" && way.productId === "cheap-plain")!;
  assert.ok(cheaper);
  assert.deepEqual(cheaper.evidence, ["no downside found in the shop data"]);
  assert.match(cheaper.delta, /no downside found in the shop data/);
});

test("holdBack=true drops every over-budget card", () => {
  const observed: Record<string, ObservedProduct> = Object.fromEntries([
    tee("chosen", ["organic cotton tee"]),
    tee("full-cotton", ["100% cotton tee"], 88), // over budget, within 10%
  ]);
  const without = waysFor(observed);
  assert.equal(without.some((way) => way.overBudget), true);
  const withHoldBack = otherWaysToChoose({ chosenProductId: "chosen", chosenVariantId: "chosen-v", observed, reviews: {}, profile }, { holdBack: true });
  assert.equal(withHoldBack.some((way) => way.overBudget), false);
});

test("other ways never include the chosen item or products that fail must-haves / avoidances", () => {
  const observed: Record<string, ObservedProduct> = Object.fromEntries([
    tee("chosen", ["organic cotton tee"]),
    tee("poly", ["polyester tee"], 30),       // fails required "cotton"
    tee("sale", ["cotton tee, final sale"], 30), // avoided "final sale"
    tee("full-cotton", ["100% cotton tee"], 46), // valid step_up
  ]);
  const ways = waysFor(observed);
  const ids = ways.map((way) => way.productId);
  assert.equal(ids.includes("chosen"), false);
  assert.equal(ids.includes("poly"), false);
  assert.equal(ids.includes("sale"), false);
  assert.equal(ids.includes("full-cotton"), true);
});

// Moonny 11-29: the Embroidered Crew Socks showed as an option card (already in her cart) and again under Other ways.
test("Other ways never repeat a product already shown as an option or already in the cart", () => {
  const observed: Record<string, ObservedProduct> = Object.fromEntries([
    tee("chosen", ["organic cotton women's tee"], 40),
    tee("option", ["organic cotton women's tee"], 30),
    tee("carted", ["organic cotton women's tee"], 28),
  ]);
  const plain = buildRecommendation({ chosenProductId: "chosen", chosenVariantId: "chosen-v", observed, reviews: {}, profile });
  const shown = new Set(plain.options.map((option) => option.productId));
  assert.ok(shown.size > 0, "fixture has options");
  assert.equal(plain.otherWays.some((way) => shown.has(way.productId)), false);
  const withCart = buildRecommendation({ chosenProductId: "chosen", chosenVariantId: "chosen-v", observed, reviews: {}, profile,
    cart: { total: 68, max: 200, shop: "mock.shop", inCart: ["chosen-v", "carted-v"] } } as any);
  assert.equal(withCart.otherWays.some((way) => way.productId === "carted"), false);
});
