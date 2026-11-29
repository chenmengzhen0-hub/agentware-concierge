import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

test("the concierge page places the stop card before the cart panel", () => {
  const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  const panelIds = Array.from(html.matchAll(/<section\b[^>]*\bid="(stop-card|cart-check)"[^>]*>/g), match => match[1]);
  assert.deepEqual(panelIds, ["stop-card", "cart-check"]);
});
