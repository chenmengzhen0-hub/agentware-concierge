import test from "node:test";
import assert from "node:assert/strict";
// @ts-expect-error browser module has no TypeScript declaration
import * as ui from "../public/concierge.js";

test("your carts keeps same-shop carts together without sharing checkout links", () => {
  const tala = "wearetala.myshopify.com", aybl = "abulfit.myshopify.com";
  const line = { title: "Tee", variantId: "tee-s", variantTitle: "S", quantity: 2, unitPrice: 18, currency: "GBP" };
  const shops = new Map([
    [tala, { name: "TALA", hosts: ["wearetala.com"] }],
    [aybl, { name: "AYBL", hosts: ["aybl.com"] }],
  ]);
  const old = { handedOffAt: "2026-01-02T12:00:00Z", lines: [line] };
  const groups = ui.cartGroups({
    state: { status: "waiting_for_human", cartRef: { shop: tala }, cartSnapshot: [line], checkoutUrl: "https://wearetala.com/current" },
    otherCarts: [
      { ...old, shop: aybl, runName: "aybl", checkoutUrl: "https://aybl.com/other" },
      { ...old, shop: tala, runName: "tala", checkoutUrl: "https://wearetala.com/other" },
    ],
  }, shops);
  assert.deepEqual(groups.map((g: any) => [g.name, g.current, g.checkoutUrl]), [
    ["TALA", true, "https://wearetala.com/current"], ["TALA", false, "https://wearetala.com/other"], ["AYBL", false, "https://aybl.com/other"],
  ]);
  assert.equal(groups[0].notice, "Two separate carts at TALA — check out each one.");
  assert.equal(groups[1].notice, undefined);
  assert.equal(groups[1].subtotal, "GBP 36.00");
});
