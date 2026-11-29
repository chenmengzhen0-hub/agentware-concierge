import test from "node:test";
import assert from "node:assert/strict";
import { PreferenceStore, taskProfile, taskTerms } from "../src/preferences.ts";

test("negation removes the named taste across required, soft and chips without clearing other preferences", () => {
  const saved = { required: ["显身材", "cotton"], avoided: ["wool"], soft: ["wants: Show my shape", "舒适"],
    styles: ["show-shape", "eco"] as const, currency: "CAD", perItemMax: 60, cartMax: 120 };
  for (const task of [
    "普通连帽衫，不要显身材", "普通连帽衫，别显身材", "普通连帽衫，不用修身", "普通连帽衫，不想显身材",
    "hoodie, no show-shape", "hoodie, not bodycon", "hoodie, don't need to show my figure", "hoodie without a bodycon fit",
  ]) {
    const profile = taskProfile(task, { ...saved, styles: [...saved.styles] });
    assert.deepEqual(profile.required, ["cotton"], task);
    assert.deepEqual(profile.avoided, ["wool"], task);
    assert.deepEqual(profile.soft, ["舒适"], task);
    assert.deepEqual(profile.styles, ["eco"], task);
  }
});

test("optional negations do not reintroduce colour preferences or drop unrelated material evidence", () => {
  const base = { required: ["organic cotton"], avoided: [], soft: ["wants: comfortable", "wants: black"],
    currency: "CAD", perItemMax: 60, cartMax: 120 };
  const task = "hoodie, not organic, no need to be comfy, don't need black";
  const normalized = taskProfile(task, base);
  assert.deepEqual(normalized.required, ["organic cotton"]);
  assert.deepEqual(normalized.soft, []);
  assert.deepEqual(taskTerms(task), { liked: [], avoided: [] });
  assert.deepEqual(taskProfile("hoodie, 不要涤纶", base).avoided, ["polyester"]);
});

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
