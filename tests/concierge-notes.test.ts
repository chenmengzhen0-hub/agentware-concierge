import test from "node:test";
import assert from "node:assert/strict";
import { conciergeNotes, findCareExcerpt, NO_CARE_INSTRUCTIONS } from "../src/concierge-notes.ts";
import type { ObservedProduct } from "../src/gate.ts";

const about = ["I never hand-wash anything", "Autumn static drives me mad"];

const product = (description: string): ObservedProduct => ({ attributes: ["cotton t-shirt", "t-shirt", description], variants: [{ id: "v", available: true, price: 30, currency: "CAD" }] });

test("finds and quotes care instructions when the shop data has them", () => {
  const excerpt = findCareExcerpt(["cotton t-shirt", "t-shirt", "soft cotton tee. machine wash cold, tumble dry low."]);
  assert.equal(excerpt, "machine wash cold, tumble dry low.");
  const notes = conciergeNotes({ p: product("soft cotton tee. machine wash cold, tumble dry low.") }, [{ productId: "p" }], about);
  assert.equal(notes.care[0]!.found, true);
  assert.equal(notes.care[0]!.excerpt, "machine wash cold, tumble dry low.");
});

test("writes the exact no-care message and never invents one", () => {
  const notes = conciergeNotes({ p: product("a plain everyday top") }, [{ productId: "p" }], about);
  assert.equal(notes.care[0]!.found, false);
  assert.equal(notes.care[0]!.excerpt, NO_CARE_INSTRUCTIONS);
});

test("flags a care conflict when she never hand-washes but the item must be hand washed", () => {
  const notes = conciergeNotes({ p: product("delicate top. hand wash only, lay flat to dry.") }, [{ productId: "p" }], about);
  assert.match(notes.care[0]!.conflict ?? "", /never hand-washes/);
});

test("two cart items whose washing differs get a wash-separately pairing note", () => {
  const notes = conciergeNotes(
    { a: product("tee. machine wash cold."), b: product("delicate top. hand wash only.") },
    [{ productId: "a" }, { productId: "b" }],
    about,
  );
  assert.equal(notes.pairs.length, 1);
  assert.match(notes.pairs[0]!.note, /Wash these separately/);
  assert.deepEqual(notes.pairs[0]!.productIds, ["a", "b"]);
});

test("pairing is honest when the shop data lacks wash detail", () => {
  const notes = conciergeNotes({ a: product("a plain top"), b: product("another plain top") }, [{ productId: "a" }, { productId: "b" }], about);
  assert.match(notes.pairs[0]!.note, /doesn't say how to wash|doesn't give enough/);
});
