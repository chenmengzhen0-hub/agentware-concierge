import test from "node:test";
import assert from "node:assert/strict";
import { buildRecommendation, extractNotMet, notMetList, whyThisOne } from "../src/recommendation.ts";
import type { ObservedProduct } from "../src/gate.ts";

const profile = { required: ["cotton"], avoided: ["final sale", "men's"], currency: "CAD", perItemMax: 80, cartMax: 180 };

const tee = (id: string, attributes: string[], price = 40, title = "Small / Green"): [string, ObservedProduct] => [
  id,
  { attributes, variants: [{ id: `${id}-v`, available: true, price, currency: "CAD", title }] },
];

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
