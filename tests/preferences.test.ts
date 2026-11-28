import test from "node:test";
import assert from "node:assert/strict";
import { PreferenceStore } from "../src/preferences.ts";

test("preferences are saved, normalized, and returned without sharing mutable state", () => {
  const store = new PreferenceStore();
  const saved = store.set({ required: " cotton, organic ", avoided: "wool, final sale", perItemMax: 50, cartMax: 120, currency: "CAD", about: "sensitive skin" });
  assert.deepEqual(saved, { required: ["cotton", "organic"], avoided: ["wool", "final sale"], perItemMax: 50, cartMax: 120, currency: "CAD", about: ["sensitive skin"] });
  saved.required.push("changed elsewhere");
  assert.deepEqual(store.get()?.required, ["cotton", "organic"]);
});

test("preferences reject non-positive budgets, unsupported currency, and overlong fields", () => {
  const valid = { required: "cotton", avoided: "wool", perItemMax: 50, cartMax: 120, currency: "CAD", about: "sensitive skin" };
  assert.throws(() => new PreferenceStore().set({ ...valid, perItemMax: 0 }), /positive/);
  assert.throws(() => new PreferenceStore().set({ ...valid, cartMax: -1 }), /positive/);
  assert.throws(() => new PreferenceStore().set({ ...valid, currency: "USD" }), /CAD or GBP/);
  assert.throws(() => new PreferenceStore().set({ ...valid, about: "x".repeat(501) }), /500/);
  assert.throws(() => new PreferenceStore().set({ ...valid, required: "x".repeat(201) }), /200/);
});
