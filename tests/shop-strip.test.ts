import test from "node:test";
import assert from "node:assert/strict";
// @ts-expect-error no declaration file for the browser module
import { shopChips } from "../public/concierge.js";

const shops = [
  { domain: "mock.shop", name: "mock.shop", currency: "CAD" },
  { domain: "wearetala.myshopify.com", name: "TALA", currency: "GBP" },
  { domain: "abulfit.myshopify.com", name: "AYBL", currency: "GBP" },
];

test("real-shop mode lights TALA and AYBL in GBP and greys out the demo shop", () => {
  assert.deepEqual(shopChips(shops, "real").map((c: any) => [c.name, c.on, c.note]), [["mock.shop", false, "Demo only"], ["TALA", true, "GBP"], ["AYBL", true, "GBP"]]);
});

test("Demo mode lights only mock.shop", () => {
  assert.deepEqual(shopChips(shops, "mock").map((c: any) => [c.name, c.on, c.note]), [["mock.shop", true, "CAD"], ["TALA", false, "Real shops only"], ["AYBL", false, "Real shops only"]]);
});
