import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import alexDemo from "../fixtures/demo-user.json" with { type: "json" };
// @ts-expect-error browser module has no TypeScript declaration
import { addAnywayLabel } from "../public/concierge.js";

test("local checkout files are ignored by git", (t) => {
  const file = "runs/x/HANDOFF.local.json";
  const checked = spawnSync("git", ["check-ignore", file], { encoding: "utf8" });
  if ((checked.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return t.skip("git is not installed");
  assert.ifError(checked.error);
  assert.equal(checked.status, 0, checked.stderr);
  assert.equal(checked.stdout.trim(), file);
});

test("human cart edits use the task profile and the same real cart, with a fresh verified handoff", async () => {
  const fixture = await startFixture({}, undefined, realCartFetcher);
  try {
    const runDir = await seedFinishedRun(fixture.runsRoot, "2026-01-02T00-00-00-000Z");
    const shop = "wearetala.myshopify.com";
    const first = { productId: "tee", variantId: "tee-s", quantity: 1, unitPrice: 18, currency: "GBP" };
    const observed = Object.fromEntries([
      ["tee", "Tee", shop, "tee-s", 18], ["shorts", "Shorts", shop, "shorts-s", 24],
      ["coat", "Coat", shop, "coat-s", 32], ["leggings", "Leggings", "abulfit.myshopify.com", "leggings-s", 20],
    ].map(([id, title, site, variant, price]) => [id, { title, site, attributes: [], variants: [{ id: variant, title: "S", available: true, price, currency: "GBP" }] }]));
    const genderDenial = "Looks like a men's style — the photo shows a man.";
    const rejectedProduct = { ...observed.shorts, genderDenial };
    observed.rejected = rejectedProduct;
    const ref = { shop, cartId: "cart-1", expectedLine: first };
    await writeFile(join(fixture.runsRoot, "ACTIVE_CART.json"), JSON.stringify({ ...ref, runDir }));
    await writeFile(join(runDir, "state.json"), JSON.stringify({
      ...(await readState(runDir)), mode: "real", cartRef: ref, observed,
      cartSnapshot: [{ ...first, lineId: "***" }], cartTotal: 18, inCart: ["tee-s"],
      profile: { required: [], avoided: [], currency: "GBP", perItemMax: 30, cartMax: 70 },
    }));
    const edit = async (path: string, body: unknown) => {
      assert.equal((await post(fixture.base, path, body)).status, 202);
      await waitFor(async () => !(await status(fixture.base)).running);
      return (await status(fixture.base)).state;
    };
    const add = (productId: string) => edit("/api/suggest/add", { productId });
    const remove = (variantId: string) => edit("/api/cart/remove", { variantId });
    const foreign = await post(fixture.base, "/api/suggest/add", { productId: "leggings" });
    assert.equal(foreign.status, 409);
    assert.match((await foreign.json()).reason, /Your cart is at TALA; this one is from AYBL/);
    const unknown = await post(fixture.base, "/api/suggest/add", { productId: "not-inspected" });
    assert.equal(unknown.status, 400);
    const rejected = await post(fixture.base, "/api/suggest/add", { productId: "rejected", overBudget: true });
    assert.equal(rejected.status, 400);
    assert.equal((await rejected.json()).reason, genderDenial);
    const added = await add("shorts");
    assert.deepEqual(added.inCart, ["tee-s", "shorts-s"], JSON.stringify((await readAudit(runDir)).slice(-3)));
    assert.match(added.checkoutUrl, /revision=1$/);
    const older = await seedFinishedRun(fixture.runsRoot);
    const olderFile = join(older, "HANDOFF.local.json");
    const { cartId: _private, ...byLinkOnly } = JSON.parse(await readFile(join(runDir, "HANDOFF.local.json"), "utf8"));
    await writeFile(olderFile, JSON.stringify(byLinkOnly));
    assert.deepEqual((await status(fixture.base)).otherCarts, []);
    assert.equal((await post(fixture.base, "/api/suggest/add", { productId: "shorts" })).status, 409);
    const denied = await add("coat");
    assert.deepEqual(denied.inCart, ["tee-s", "shorts-s"]);
    assert.match(denied.checkoutUrl, /revision=1$/);
    const remaining = await remove("tee-s");
    assert.deepEqual(remaining.inCart, ["shorts-s"]);
    assert.match(remaining.checkoutUrl, /revision=2$/);
    await assert.rejects(readFile(olderFile), { code: "ENOENT" });
    assert.deepEqual((await status(fixture.base)).otherCarts, []);
    const empty = await remove("shorts-s");
    assert.equal(empty.status, "waiting_for_human");
    assert.equal(empty.finalSummary, "Your cart is empty");
    assert.deepEqual(empty.cartSnapshot, []);
    assert.equal(empty.checkoutUrl, undefined);
    await assert.rejects(readFile(join(runDir, "HANDOFF.local.json")), { code: "ENOENT" });
    const audit = await readAudit(runDir);
    assert.ok(audit.some(e => e.action === "add_cart" && e.reason === "You chose to add Shorts"));
    assert.ok(audit.some(e => e.action === "add_cart" && e.gate === "deny" && /exceeds budget 30/.test(e.reason)));
    assert.ok(audit.some(e => e.action === "remove_cart" && e.reason === "You removed Tee from your cart."));
    assert.deepEqual(audit.slice(-2).map(e => [e.action, e.gate]), [["remove_cart", "allow"], ["verify_cart", "allow"]]);
  } finally { await fixture.close(); }
});

test("a checked human add can exceed the item budget by at most ten percent", async () => {
  const fixture = await startFixture({}, undefined, realCartFetcher);
  try {
    const runDir = await seedFinishedRun(fixture.runsRoot);
    const shop = "wearetala.myshopify.com";
    const first = { productId: "tee", variantId: "tee-s", quantity: 1, unitPrice: 18, currency: "GBP" };
    const ref = { shop, cartId: "cart-1", expectedLine: first };
    await writeFile(join(fixture.runsRoot, "ACTIVE_CART.json"), JSON.stringify({ ...ref, runDir }));
    const product = (id: string, price: number) => ({ site: shop, title: id, attributes: [], variants: [{ id: id + "-s", available: true, title: "S", price, currency: "GBP" }] });
    await writeFile(join(runDir, "state.json"), JSON.stringify({
      ...(await readState(runDir)), mode: "real", cartRef: { ...ref, cartId: "***" }, holdBack: false,
      observed: { tee: product("tee", 18), shorts: product("shorts", 24), coat: product("coat", 32) },
      cartSnapshot: [first], cartTotal: 18, inCart: ["tee-s"],
      profile: { required: [], avoided: [], currency: "GBP", perItemMax: 22, cartMax: 40 },
    }));
    const add = (productId: string) => post(fixture.base, "/api/suggest/add", { productId, variantId: productId + "-s", overBudget: true });
    const before = await status(fixture.base);
    assert.equal(addAnywayLabel(before.addBudgets['["shorts","shorts-s"]'], "GBP", false), "Add anyway (over by £2)");
    assert.equal(addAnywayLabel(before.addBudgets['["shorts","shorts-s"]'], "GBP", true), undefined);
    assert.equal(addAnywayLabel(before.addBudgets['["coat","coat-s"]'], "GBP", false), undefined);
    assert.equal((await add("coat")).status, 400);
    // Hold me back on: the server itself refuses the over-budget consent, not only the hidden card, and the cart stays as it was.
    const seeded = await readState(runDir);
    await writeFile(join(runDir, "state.json"), JSON.stringify({ ...seeded, holdBack: true }));
    const refused = await add("shorts");
    assert.ok(refused.status >= 400 && refused.status < 500, `expected 4xx, got ${refused.status}`);
    assert.deepEqual((await status(fixture.base)).state.inCart, ["tee-s"]);
    await writeFile(join(runDir, "state.json"), JSON.stringify(seeded));
    assert.equal((await add("shorts")).status, 202);
    await waitFor(async () => !(await status(fixture.base)).running);
    assert.deepEqual((await status(fixture.base)).state.inCart, ["tee-s", "shorts-s"]);
    assert.ok((await readAudit(runDir)).some(e => e.action === "add_cart" && e.gate === "allow" && /You chose to go over budget by £2/.test(e.reason)));
  } finally { await fixture.close(); }
});

for (const scenario of ["official first", "strict fallback", "official by consent"] as const) test(`Ask pairs on the same checked cart (${scenario})`, async () => {
  const strict = scenario === "strict fallback";
  const defer = scenario === "official by consent";
  const fixture = await startFixture({}, undefined, realCartFetcher);
  let restarted: Awaited<ReturnType<typeof startFixture>> | undefined;
  try {
    const runDir = await seedFinishedRun(fixture.runsRoot);
    const shop = "wearetala.myshopify.com";
    const first = { productId: "tee", variantId: "tee-s", quantity: 1, unitPrice: 18, currency: "GBP" };
    const ref = { shop, cartId: "cart-1", expectedLine: first };
    await writeFile(join(runDir, "HANDOFF.local.json"), JSON.stringify({
      shop, cartId: ref.cartId, checkoutUrl: "https://shop.app/cart/test?revision=0",
      handedOffAt: "2026-01-01T00:00:00.000Z",
      lines: [{ title: "Staple T-shirt - Black", variantTitle: "S", unitPrice: 18, quantity: 1, currency: "GBP" }],
    }));
    await writeFile(join(fixture.runsRoot, "ACTIVE_CART.json"), JSON.stringify({ ...ref, runDir }));
    await writeFile(join(runDir, "state.json"), JSON.stringify({
      ...(await readState(runDir)), mode: "real", cartRef: { ...ref, cartId: "***" },
      cartSnapshot: [first], cartTotal: 18, inCart: ["tee-s"], candidates: [{ id: "discarded", title: "Not the handed-off item" }],
      catalog: { tee: { title: "Staple T-shirt - Black", variants: [{ id: "tee-s", title: "Size: S / Color: Black" }] } },
      profile: { required: [], avoided: [], currency: "GBP", perItemMax: 30, cartMax: strict || defer ? 44 : 50 },
    }));
    assert.equal((await post(fixture.base, "/api/start", { task: "这件配套的裤子", holdBack: strict })).status, 202);
    await waitFor(async () => !(await status(fixture.base)).running);
    const result = await status(fixture.base);
    assert.notEqual(result.runDir, runDir);
    assert.equal(result.state.status, "waiting_for_human", JSON.stringify(result.timeline.slice(-3)));
    assert.equal(result.state.holdBack, strict);
    assert.deepEqual(result.state.inCart, defer ? ["tee-s"] : ["tee-s", strict ? "shorts-s" : "official-s"]);
    assert.match(result.state.checkoutUrl, defer ? /revision=0$/ : /revision=1$/);
    assert.deepEqual(result.state.pairing.items, [{ name: "Staple T-shirt - Black", colour: "Black", size: "S", shop: "TALA", price: 18, currency: "GBP" }]);
    assert.equal(result.timeline[0].params.query, "Staple leggings");
    assert.equal(result.state.recommendation.match, defer ? undefined : strict ? "colour_match" : "same_series");
    if (defer) {
      assert.match(result.state.finalSummary, /cart is unchanged/);
      assert.equal(result.state.recommendation.options[0].match, "same_series");
      assert.equal(addAnywayLabel(result.addBudgets['["official","official-s"]'], "GBP", false), "Add anyway (over by £2)");
      assert.equal((await post(fixture.base, "/api/suggest/add", { productId: "official", variantId: "official-s", overBudget: true })).status, 202);
      await waitFor(async () => !(await status(fixture.base)).running);
      const added = await status(fixture.base);
      assert.deepEqual(added.state.inCart, ["tee-s", "official-s"]);
      assert.equal(added.state.recommendation.match, "same_series");
      assert.match(added.state.checkoutUrl, /revision=1$/);
    } else if (strict) {
      assert.ok(result.state.recommendation.pairingNotes.includes("The same-series leggings are £2 over your budget, so I picked a cheaper colour match."));
      assert.ok(!result.state.recommendation.options.some((option: any) => option.productId === "official"));
    } else {
      assert.equal(result.state.recommendation.options[0].match, "colour_match");
      assert.equal(result.state.recommendation.options[0].viewOnly, true);
      assert.ok(result.state.recommendation.pairingNotes.some((note: string) => note.includes("separate cart")));
      assert.deepEqual(result.otherCarts, []);
      const stored = JSON.parse(await readFile(join(result.runDir, "HANDOFF.local.json"), "utf8"));
      assert.equal(stored.checkoutUrl, result.state.checkoutUrl);
      assert.equal(stored.shop, shop);
      assert.ok(Number.isFinite(Date.parse(stored.handedOffAt)));
      assert.deepEqual(stored.lines.map((line: any) => [line.title, line.quantity, line.unitPrice, line.currency]), [
        ["Staple T-shirt - Black", 1, 18, "GBP"], ["Staple Leggings - Black", 1, 28, "GBP"],
      ]);
      assert.ok(stored.lines.every((line: any) => /S/.test(line.variantTitle)));
      // Even if a superseded file survives, it cannot revive the older version of this cart.
      await writeFile(join(runDir, "HANDOFF.local.json"), JSON.stringify({
        ...stored, checkoutUrl: "https://shop.app/cart/test?revision=0",
        handedOffAt: "2026-01-01T00:00:00.000Z",
      }));
      const download = await fetch(fixture.base + "/api/audit.jsonl");
      assert.equal(download.status, 200);
      for (const raw of [await download.text(), await readFile(join(result.runDir, "audit.jsonl"), "utf8"), await readFile(join(result.runDir, "state.json"), "utf8")])
        assert.ok(!raw.includes(stored.checkoutUrl));
      await fixture.stop();
      restarted = await startFixture({}, fixture.runsRoot);
      assert.equal((await status(restarted.base)).state.checkoutUrl, stored.checkoutUrl);
      assert.equal((await post(restarted.base, "/api/start", { useDemo: true, task: alexDemo.task })).status, 202);
      await waitFor(async () => !(await status(restarted!.base)).running);
      const two = await status(restarted.base);
      assert.equal(two.state.checkoutUrl, "https://checkout.mock.shop/test");
      const { cartId: _private, ...publicCart } = stored;
      assert.deepEqual(two.otherCarts, [{ ...publicCart, runName: result.runDir.split(/[\\/]/).at(-1),
        lines: publicCart.lines.map((line: any, index: number) => ({ ...line, variantId: ["tee-s", "official-s"][index] })) }]);
      const foreign = await fetch(restarted.base + "/api/status", { headers: { Origin: "https://outside.example" } });
      assert.equal(foreign.status, 403);
      assert.ok(!(await foreign.text()).includes(stored.checkoutUrl));
      await restarted.stop();
      restarted = await startFixture({}, fixture.runsRoot);
      const recovered = await status(restarted.base);
      assert.equal(recovered.state.checkoutUrl, two.state.checkoutUrl);
      assert.deepEqual(recovered.otherCarts, two.otherCarts);
      assert.equal((await post(restarted.base, "/api/start-over", {})).status, 200);
      assert.deepEqual((await status(restarted.base)).otherCarts, []);
      assert.ok(await readFile(join(result.runDir, "HANDOFF.local.json"), "utf8"));
    }
  } finally { await (restarted ?? fixture).close(); }
});

// Runs in the child server. Reject all upstream requests except this in-memory Shop MCP fixture.
function realCartFetcher() {
  const historical = process.env.TEST_HISTORICAL_CART === "1";
  let variants = historical ? ["tee-s", "shorts-s"] : ["tee-s"], revision = 0;
  globalThis.fetch = async (url, init) => {
    if (String(url) !== "https://mcp.shop.com/") throw new Error("Network disabled");
    const { id, method, params } = JSON.parse(String(init?.body));
    const reply = (result: object) => Response.json({ jsonrpc: "2.0", id, result });
    if (method === "tools/list") return reply({ tools: ["get_cart", "update_cart", "search_catalog", "get_product"].map(name => ({ name })) });
    const args = params.arguments;
    if (params.name === "search_catalog" || params.name === "get_product") {
      const tala = "wearetala.myshopify.com", aybl = "abulfit.myshopify.com";
      const product = (id: string, title: string, price: number, domain: string) => ({ id, title, seller: { domain },
        variants: [{ id: id + "-s", available: true, price: { amount: price * 100, currency: "GBP" },
          options: [{ name: "Size", label: "S" }, { name: "Color", label: "Black" }] }] });
      const official = product("official", "Staple Leggings - Black", 28, tala);
      const fallback = product("shorts", "DayFlex Leggings - Black", 24, tala);
      const foreign = product("foreign", "Empower Leggings - Black", 16, aybl);
      if (params.name === "get_product") return reply({ structuredContent: { product: [official, fallback, foreign].find(p => p.id === args.catalog.id) } });
      const shop = args.catalog.filters.shops[0];
      const products = shop === aybl ? [foreign] : args.catalog.query === "Staple leggings" ? [official] : [fallback];
      return reply({ structuredContent: { catalog: { products } } });
    }
    if (args.shop !== "wearetala.myshopify.com" || args.id !== "cart-1") throw new Error("Wrong cart");
    if (params.name === "update_cart") {
      variants = args.cart.line_items.map((line: { item: { id: string }; quantity: number }) => {
        if (line.quantity !== 1 || !["tee-s", "shorts-s", "official-s"].includes(line.item.id)) throw new Error("Unexpected cart mutation");
        return line.item.id;
      });
      if (historical && JSON.stringify(variants) !== (revision === 0 ? '["shorts-s"]' : '[]')) throw new Error("Wrong remaining line items");
      revision++;
    } else if (params.name !== "get_cart") throw new Error("Unexpected shop call");
    return reply({ structuredContent: { cart: {
      id: "cart-1", continue_url: variants.length ? `https://shop.app/cart/test?revision=${revision}` : undefined,
      line_items: variants.map(v => ({ id: `private-${v}`, item: { id: v, product_id: v.slice(0, -2) }, quantity: 1, unit_price: v === "tee-s" ? 1800 : v === "official-s" ? 2800 : 2400 })),
    } } });
  };
}

test("Remove edits only the selected historical cart, refreshes its handoff, and rejects cleared runs", async () => {
  const fixture = await startFixture({ TEST_HISTORICAL_CART: "1" }, undefined, realCartFetcher);
  try {
    const priorName = "2026-01-02T00-00-00-000Z";
    const old = await seedFinishedRun(fixture.runsRoot, priorName);
    const current = await seedFinishedRun(fixture.runsRoot, "2026-01-03T00-00-00-000Z");
    const shop = "wearetala.myshopify.com";
    const lines = [
      { productId: "tee", variantId: "tee-s", title: "Tee", variantTitle: "S", unitPrice: 18, quantity: 1, currency: "GBP" },
      { productId: "shorts", variantId: "shorts-s", title: "Shorts", variantTitle: "S", unitPrice: 24, quantity: 1, currency: "GBP" },
    ];
    const ref = { shop, cartId: "cart-1", expectedLine: lines[0], expectedLines: lines };
    const checkoutUrl = "https://shop.app/cart/test?revision=0";
    await writeFile(join(old, "HANDOFF.local.json"), JSON.stringify({ shop, cartId: ref.cartId, checkoutUrl, handedOffAt: "2026-01-02T00:00:00Z", lines }));
    const priorState = {
      ...(await readState(old)), mode: "real", cartRef: { ...ref, cartId: "***" }, checkoutUrl,
      followUp: true, addedThisRun: false,
      cartSnapshot: lines, cartTotal: 42, inCart: ["tee-s", "shorts-s"],
      profile: { required: [], avoided: [], currency: "GBP", perItemMax: 30, cartMax: 70 },
    };
    await writeFile(join(old, "state.json"), JSON.stringify(priorState));
    const pointer = join(fixture.runsRoot, "ACTIVE_CART.json");
    const active = JSON.stringify({ runDir: current, shop, cartId: "current-private-cart" });
    const currentBefore = await readFile(join(current, "state.json"), "utf8");
    await writeFile(pointer, active);
    const remove = (variantId: string) => post(fixture.base, "/api/cart/remove", { runName: priorName, variantId });
    // A newer task can be holding the same cart without having handed it off yet.
    await writeFile(pointer, JSON.stringify({ ...ref, runDir: current }));
    assert.deepEqual((await status(fixture.base)).otherCarts, []);
    assert.equal((await remove("tee-s")).status, 409);
    await writeFile(pointer, active);
    assert.equal((await status(fixture.base)).otherCarts[0].runName, priorName);
    assert.equal((await remove("tee-s")).status, 202);
    await waitFor(async () => !(await status(fixture.base)).running);
    const updated = (await status(fixture.base)).otherCarts[0];
    assert.deepEqual(updated.lines.map((line: any) => line.variantId), ["shorts-s"]);
    assert.match(updated.checkoutUrl, /revision=1$/);
    const stored = JSON.parse(await readFile(join(old, "HANDOFF.local.json"), "utf8"));
    assert.equal(stored.checkoutUrl, updated.checkoutUrl);
    assert.equal(updated.cartId, undefined);
    const marker = join(fixture.runsRoot, "CLEARED_AT");
    await writeFile(marker, "2026-01-02T12-00-00-000Z");
    const refused = await remove("shorts-s");
    assert.ok(refused.status >= 400 && refused.status < 500);
    assert.equal(JSON.parse(await readFile(join(old, "HANDOFF.local.json"), "utf8")).checkoutUrl, updated.checkoutUrl);
    await writeFile(marker, "2026-01-01T12-00-00-000Z");
    assert.equal((await remove("shorts-s")).status, 202);
    await waitFor(async () => !(await status(fixture.base)).running);
    assert.equal((await readState(old)).finalSummary, "Your cart is empty");
    assert.ok((await readAudit(old)).some(e => e.action === "remove_cart" && /You removed Tee/.test(e.reason)));
    assert.deepEqual((await status(fixture.base)).otherCarts, []);
    assert.equal(await readFile(pointer, "utf8"), active);
    assert.equal(await readFile(join(current, "state.json"), "utf8"), currentBefore);
    // Unlocking a global stop with a checked current task must not start that task or retry a cart edit.
    await writeFile(join(fixture.runsRoot, "STOP"), String(Date.now()));
    assert.equal((await post(fixture.base, "/api/unlock", {})).status, 200);
    const unlocked = await status(fixture.base);
    assert.equal(unlocked.emergencyStop, false);
    assert.equal(unlocked.running, false);
    assert.equal(await readFile(join(current, "state.json"), "utf8"), currentBefore);
    // Recreate a stale checkout fixture while the upstream cart remains empty.
    await writeFile(join(old, "state.json"), JSON.stringify(priorState));
    await writeFile(join(old, "HANDOFF.local.json"), JSON.stringify({ shop, cartId: ref.cartId, checkoutUrl, handedOffAt: "2026-01-02T00:00:00Z", lines }));
    assert.equal((await remove("tee-s")).status, 202);
    await waitFor(async () => !(await status(fixture.base)).running);
    const failed = await status(fixture.base);
    assert.deepEqual(failed.otherCarts, []);
    assert.match(failed.historicalCartNotice, /Could not verify the cart change/);
  } finally { await fixture.close(); }
});

test("Alex's scripted Demo still hands off and the demo cart can be emptied", async () => {
  const fixture = await startFixture();
  try {
    const alex = JSON.parse(await readFile(join(process.cwd(), "fixtures", "demo-user.json"), "utf8"));
    assert.equal((await post(fixture.base, "/api/start", { task: alex.task, mode: "mock", useDemo: true })).status, 202);
    await waitFor(async () => !(await status(fixture.base)).running);
    const demo = (await status(fixture.base)).state;
    assert.equal(demo.status, "waiting_for_human");
    assert.deepEqual(demo.inCart, ["tee-s"]);
    assert.equal(demo.checkoutUrl, "https://checkout.mock.shop/test");
    assert.equal((await post(fixture.base, "/api/suggest/add", { productId: "tee", variantId: "tee-m" })).status, 202);
    await waitFor(async () => !(await status(fixture.base)).running);
    assert.deepEqual((await status(fixture.base)).state.inCart, ["tee-s", "tee-m"]);
    for (const variantId of ["tee-m", "tee-s"]) {
      assert.equal((await post(fixture.base, "/api/cart/remove", { variantId })).status, 202);
      await waitFor(async () => !(await status(fixture.base)).running);
    }
    const empty = (await status(fixture.base)).state;
    assert.equal(empty.finalSummary, "Your cart is empty");
    assert.equal(empty.checkoutUrl, undefined);
  } finally { await fixture.close(); }
});

// A judge with no model key presses Ask: the fixed demo flow on the Demo shop, never TALA/AYBL (the fixture's fetch
// throws for anything but mock.shop, so a real-store call would show up as an unreachable shop).
test("without a model key, Ask runs the demo flow on the Demo shop and never touches a real store", async () => {
  const fixture = await startFixture();
  try {
    assert.equal((await post(fixture.base, "/api/start", { task: "long sports socks" })).status, 202);
    await waitFor(async () => !(await status(fixture.base)).running);
    const result = await status(fixture.base);
    assert.equal(result.state.mode, "mock");
    const domains = new Set(result.timeline.map((entry: any) => entry.params?.domain).filter(Boolean));
    assert.deepEqual([...domains], ["mock.shop"]);
    assert.equal(result.state.unavailableShops, undefined);
  } finally { await fixture.close(); }
});

test("keyless Demo follows explicit categories, preferences and same-cart pairing", async () => {
  const fixture = await startFixture({ DEMO_TASK_FIXTURE: "1" });
  try {
    const ask = async (task: string, extra = {}) => {
      assert.equal((await post(fixture.base, "/api/start", { task, ...extra })).status, 202);
      await waitFor(async () => !(await status(fixture.base)).running);
      return status(fixture.base);
    };
    const pants = await ask("运动裤");
    assert.deepEqual(pants.state.inCart, ["pants-s"]);
    assert.equal(pants.state.status, "waiting_for_human");
    assert.deepEqual(pants.timeline.map((step: any) => step.action),
      ["search", "inspect", "read_reviews", "compare", "add_cart", "verify_cart", "prepare_checkout"]);
    assert.deepEqual((await ask("卫衣")).state.inCart, ["hoodie-s"]);
    assert.deepEqual((await ask("men's T-shirt")).state.inCart, ["mens-s"]);
    assert.deepEqual((await ask("navy cotton hoodie, size M, under CAD 95, no polyester")).state.inCart, ["hoodie-m"]);
    assert.deepEqual((await ask("hoodie, no black or navy")).state.cartSnapshot, []);
    assert.match((await ask("牛仔裤")).stopReport.reason, /doesn't sell jeans/);
    const missing = await ask("文胸");
    assert.deepEqual(missing.state.cartSnapshot, []);
    assert.equal(missing.state.status, "stopped");
    assert.match(missing.stopReport.reason, /doesn't sell sports bras.*t-shirts, hoodies, sweatpants, slides/);
    assert.deepEqual(missing.timeline.map((step: any) => step.action), ["stop"]);
    const alex = JSON.parse(await readFile(join(process.cwd(), "fixtures", "demo-user.json"), "utf8"));
    const first = await ask(alex.task, { useDemo: true });
    assert.deepEqual(first.state.inCart, ["tee-s"]);
    const pair = await ask("配套的裤子");
    assert.equal(pair.state.pairing.category, "sweatpants");
    assert.deepEqual(pair.state.profile.required, [], JSON.stringify(pair.state.profile));
    assert.equal(pair.state.status, "waiting_for_human");
    assert.deepEqual(pair.state.inCart, ["tee-s", "pants-s"], JSON.stringify(pair.timeline.map((step: any) => [step.action, step.gate, step.reason])));
    assert.equal(pair.state.checkoutUrl, first.state.checkoutUrl);
    const fresh = await ask(alex.task, { useDemo: true });
    const implied = await ask("to go with this");
    assert.deepEqual(fresh.state.inCart, ["tee-s"]);
    assert.deepEqual(implied.state.inCart, ["tee-s", "pants-s"]);

    // P1-1: an explicit unsupported piece never falls back to the hoodie.
    for (const [task, reason] of [["a matching wristband", /doesn't sell wristbands/], ["a matching yoga mat", /doesn't sell yoga mats/]] as const) {
      const anchor = await ask("hoodie");
      const stopped = await ask(task);
      assert.match(stopped.stopReport.reason, reason);
      assert.equal(stopped.state.cartSnapshot.length, 1);
      assert.deepEqual(stopped.state.inCart, anchor.state.inCart);
      assert.deepEqual(stopped.state.cartSnapshot.map((line: any) => line.variantId), ["hoodie-s"]);
      assert.ok(!stopped.timeline.some((step: any) => step.action === "add_cart" && step.gate === "allow"));
    }

    // P1-2: the quantity phrase starts a fresh task and leaves the old handoff intact.
    const anchor = await ask("hoodie");
    const socks = await ask("a couple of socks");
    assert.equal(socks.state.taskContext, "a couple of socks");
    assert.equal(socks.state.pairing, undefined);
    assert.deepEqual(socks.state.cartSnapshot, []);
    assert.notEqual(socks.runDir, anchor.runDir);
    assert.deepEqual((await readState(anchor.runDir)).cartSnapshot, anchor.state.cartSnapshot);
    assert.deepEqual(anchor.state.inCart, ["hoodie-s"]);
  } finally { await fixture.close(); }
});

test("Demo catalog tasks buy only matching items and explain unsupported requests", async () => {
  const fixture = await startFixture({ DEMO_TASK_FIXTURE: "1" });
  try {
    const ask = async (task: string) => {
      assert.equal((await post(fixture.base, "/api/start", { task })).status, 202);
      await waitFor(async () => !(await status(fixture.base)).running);
      return status(fixture.base);
    };
    for (const [task, variant] of [
      ["leggings", "leggings-small"], ["羽绒服", "puffer-small"], ["puffer", "puffer-small"],
      ["sneakers", "runners-4"], ["sneakers, size 5", "runners-5"],
      ["a T-shirt under CAD 28", "workout-s"],
      ["slides", "slides-4"], ["sweaters", "crewneck-s"], ["shorts", "shorts-s"],
      ["hats", "beanie-green"], ["bags", "frontpack-green"], ["sunglasses", "sunnies-default title"],
    ]) {
      const result = await ask(task);
      assert.equal(result.state.status, "waiting_for_human", task);
      assert.deepEqual(result.state.inCart, [variant], task);
    }
    const socks = await ask("袜子");
    assert.deepEqual(socks.timeline.map((step: any) => step.action), ["stop"]);
    assert.deepEqual(socks.state.cartSnapshot, []);
    assert.match(socks.stopReport.reason, /doesn't sell socks/);
    assert.deepEqual(socks.stopReport.reason.split("It has: ")[1].split(".")[0].split(", ").sort(),
      ["bags", "hats", "hoodies", "jackets", "leggings", "shorts", "slides", "sneakers",
        "sunglasses", "sweatpants", "sweatshirts", "t-shirts"]);
    const shoes = await ask("sneakers, size M");
    assert.deepEqual(shoes.state.cartSnapshot, []);
    assert.match(shoes.stopReport.reason, /Shoes use numeric sizes/);
    const halfSize = await ask("sneakers, size 4.5");
    assert.equal(halfSize.state.status, "stopped");
    assert.deepEqual(halfSize.state.cartSnapshot, []);
  } finally { await fixture.close(); }
});

test("keyless API never replays Alex for unknown items, adjustments, pairing or after Start over", async () => {
  const fixture = await startFixture({ DEMO_TASK_FIXTURE: "1" });
  try {
    const submit = async (path: string, body: object = {}) => {
      assert.equal((await post(fixture.base, path, body)).status, 202);
      await waitFor(async () => !(await status(fixture.base)).running);
      return status(fixture.base);
    };
    const stopped = (result: any, reason: RegExp, cart: string[] = [], resumed = false) => {
      assert.equal(result.state.status, "stopped");
      assert.deepEqual(result.state.cartSnapshot.map((line: any) => line.variantId), cart);
      assert.match(result.stopReport.reason, reason);
      assert.match(result.stopReport.reason, /It has: t-shirts, hoodies, .* sunglasses\./);
      assert.ok(result.timeline.every((step: any) => step.action === "stop" || (resumed && step.action === "verify_cart")));
    };
    stopped(await submit("/api/start", { task: "护腕" }), /doesn't sell wristbands/);
    await submit("/api/stop");
    stopped(await submit("/api/unlock"), /doesn't sell wristbands/, [], true);
    stopped(await submit("/api/follow-up", { message: "yoga mat" }), /doesn't sell yoga mats/);
    stopped(await submit("/api/start", { task: "something casual" }), /tell me what you want to buy/i);
    assert.deepEqual((await submit("/api/start", { task: "卫衣" })).state.inCart, ["hoodie-s"]);
    stopped(await submit("/api/start", { task: "wristband to go with this hoodie" }), /doesn't sell wristbands/, ["hoodie-s"]);
    assert.deepEqual((await submit("/api/start", { task: "卫衣" })).state.inCart, ["hoodie-s"]);
    stopped(await submit("/api/follow-up", { message: "to go with this" }), /tell me what you want to buy|doesn't sell that item/i, ["hoodie-s"]);
    assert.equal((await post(fixture.base, "/api/start-over", {})).status, 200);
    stopped(await submit("/api/start", { task: "瑜伽垫", useDemo: true }), /doesn't sell yoga mats/);
    stopped(await submit("/api/start", { task: "wristband to go with this T-shirt" }), /doesn't sell wristbands/);
    stopped(await submit("/api/start", { useDemo: true }), /tell me what you want to buy/i);
    const almostAlex = await submit("/api/start", { task: alexDemo.task + " ", useDemo: true });
    assert.equal(almostAlex.timeline.find((step: any) => step.action === "search")?.params.query, "t-shirt");
  } finally { await fixture.close(); }
});

for (const [name, task, reason, extraEnv] of [
  ["sold out", "leggings, size L, under CAD 20", /has leggings, but every size is sold out right now.*it also has:.*hoodies.*add a model key/, { DEMO_LEGGINGS_SOLD_OUT: "1" }],
  ["wrong size", "leggings, size L, under CAD 20", /none in size L/, {}],
  ["over budget", "leggings, size M, under CAD 20", /cheapest.*CAD 46.*budget.*CAD 20/, {}],
  ["material preference", "leggings, no nylon", /you avoid nylon/, {}],
] as const) {
  test(`Demo explains why it stopped: ${name}`, async () => {
    const fixture = await startFixture({ DEMO_TASK_FIXTURE: "1", ...extraEnv });
    try {
      assert.equal((await post(fixture.base, "/api/start", { task })).status, 202);
      await waitFor(async () => !(await status(fixture.base)).running);
      const result = await status(fixture.base);
      assert.equal(result.state.status, "stopped");
      assert.match(result.stopReport.reason, reason);
    } finally { await fixture.close(); }
  });
}

test("the expanded Demo catalog does not change the original unfiltered candidate order or cart", async () => {
  const fixture = await startFixture({ DEMO_TASK_FIXTURE: "1" });
  try {
    const alex = JSON.parse(await readFile(join(process.cwd(), "fixtures", "demo-user.json"), "utf8"));
    for (const request of [{ task: alex.task }, { task: alex.task, useDemo: true }]) {
      assert.equal((await post(fixture.base, "/api/start", request)).status, 202);
      await waitFor(async () => !(await status(fixture.base)).running);
      const result = await status(fixture.base);
      assert.deepEqual(result.timeline.filter((step: any) => step.action === "inspect").map((step: any) => step.params.productId),
        ["tee", "tee-alt", "mens"]);
      assert.deepEqual(result.state.inCart, ["tee-s"]);
      const line = result.state.cartSnapshot[0];
      assert.deepEqual([line.productId, line.variantId, line.unitPrice, line.currency], ["tee", "tee-s", 30, "CAD"]);
    }
  } finally { await fixture.close(); }
});

test("Ask starts a clean run and Adjust starts a separate follow-up run", async () => {
  const fixture = await startFixture();
  try {
    const oldDir = await seedFinishedRun(fixture.runsRoot);
    const started = await post(fixture.base, "/api/start", { task: "long sports socks", mode: "mock", holdBack: true });
    assert.equal(started.status, 202);
    const firstNew = await waitForNewRun(fixture.runsRoot, oldDir);
    await waitFor(async () => !(await status(fixture.base)).running);
    const newState = await readState(firstNew);
    assert.equal(newState.taskContext, "long sports socks");
    assert.deepEqual(newState.previousCart, []); // a new task never carries the last cart as context; only Adjust does
    assert.equal(newState.holdBack, true);
    assert.deepEqual(newState.inCart?.includes("tee-v") ?? false, false);
    assert.equal((await readAudit(firstNew))[0]?.step, 1);

    await waitFor(async () => !(await status(fixture.base)).running);
    const adjusted = await post(fixture.base, "/api/follow-up", { message: "a lighter colour", holdBack: false });
    assert.equal(adjusted.status, 202);
    const followUpDir = await waitForNewRun(fixture.runsRoot, firstNew);
    await waitFor(async () => !(await status(fixture.base)).running);
    const followUpState = await readState(followUpDir);
    assert.notEqual(followUpDir, firstNew);
    assert.match(followUpState.taskContext, /^long sports socks\nAdditional request: a lighter colour$/);
    assert.equal(followUpState.holdBack, false);
    assert.equal((await readAudit(followUpDir))[0]?.step, 1);
  } finally { await fixture.close(); }
});

test("status only exposes the current run's stop report, and never a cleared run", async () => {
  const fixture = await startFixture();
  try {
    const stopped = await seedFinishedRun(fixture.runsRoot);
    await writeFile(join(stopped, "state.json"), JSON.stringify({ status: "stopped" }));
    await writeFile(join(stopped, "stop-report.md"), "# Stop report\n\n- Reason: fetch failed\n");
    assert.equal((await status(fixture.base)).stopReport?.reason, "fetch failed");
    const success = await seedFinishedRun(fixture.runsRoot, "2026-01-02T00-00-00-000Z");
    const latest = await status(fixture.base);
    assert.equal(latest.state.status, "waiting_for_human");
    assert.equal(latest.timeline[0].action, "prepare_checkout");
    assert.equal(latest.stopReport, undefined);
    await writeFile(join(success, "state.json"), JSON.stringify({ status: "stopped" }));
    assert.equal((await status(fixture.base)).stopReport, undefined, "no fallback to an older report");
    await writeFile(join(fixture.runsRoot, "CLEARED_AT"), "2026-01-03T00-00-00-000Z");
    const cleared = await status(fixture.base);
    assert.equal(cleared.runDir, undefined);
    assert.equal(cleared.stopReport, undefined);
  } finally { await fixture.close(); }
});

test("start-over hides old runs without deleting them and refuses while running", async () => {
  const fixture = await startFixture({ SLOW_MS: "150" });
  try {
    const oldDir = await seedFinishedRun(fixture.runsRoot);
    await writeFile(join(fixture.runsRoot, "ACTIVE_CART.json"), JSON.stringify({ runDir: oldDir, shop: "mock.shop", cartId: "old" }), "utf8");
    const cleared = await post(fixture.base, "/api/start-over", {});
    assert.equal(cleared.status, 200);
    const empty = await status(fixture.base);
    assert.deepEqual(empty.timeline, []);
    assert.equal(empty.state, undefined);
    assert.equal(empty.runDir, undefined);
    assert.ok((await readdir(fixture.runsRoot)).includes(oldDir.split(/[\\/]/).at(-1)!));
    assert.match(await readFile(join(fixture.runsRoot, "CLEARED_AT"), "utf8"), /^\d{4}-\d{2}-\d{2}T/);
    await assert.rejects(readFile(join(fixture.runsRoot, "ACTIVE_CART.json"), "utf8"));

    const started = await post(fixture.base, "/api/start", { task: "long sports socks", mode: "mock", useDemo: true });
    assert.equal(started.status, 202);
    const refused = await post(fixture.base, "/api/start-over", {});
    assert.equal(refused.status, 409);
    assert.equal((await refused.json()).reason, "Stop the run first");
  } finally { await fixture.close(); }
});

test("Start over keeps saved preferences, and they survive a server restart", async () => {
  const fixture = await startFixture();
  const prefs = { required: "舒适", avoided: "涤纶, 深色", perItemMax: 100, cartMax: 200, currency: "GBP", about: "喜欢浅色" };
  let restarted: Awaited<ReturnType<typeof startFixture>> | undefined;
  try {
    assert.equal((await post(fixture.base, "/api/preferences", prefs)).status, 200);
    const saved = (await status(fixture.base)).preferences;
    assert.deepEqual(saved.required, ["舒适"]);
    assert.equal((await post(fixture.base, "/api/start-over", {})).status, 200);
    assert.deepEqual((await status(fixture.base)).preferences, saved);
    await fixture.stop();
    restarted = await startFixture({}, fixture.runsRoot);
    assert.deepEqual((await status(restarted.base)).preferences, saved);
  } finally { await (restarted ?? fixture).close(); }
});

test("start-over works before the first run creates the runs directory", async () => {
  const fixture = await startFixture();
  try {
    await rm(fixture.runsRoot, { recursive: true, force: true });
    const cleared = await post(fixture.base, "/api/start-over", {});
    assert.equal(cleared.status, 200);
    assert.match(await readFile(join(fixture.runsRoot, "CLEARED_AT"), "utf8"), /^\d{4}-\d{2}-\d{2}T/);
  } finally { await fixture.close(); }
});

async function seedFinishedRun(runsRoot: string, name = "2026-01-01T00-00-00-000Z"): Promise<string> {
  const runDir = join(runsRoot, name);
  await mkdir(runDir, { recursive: true });
  await writeFile(join(runDir, "state.json"), JSON.stringify({
    step: 9, status: "waiting_for_human", stopped: false, taskContext: "Find a T-shirt",
    cartSnapshot: [{ productId: "tee", title: "Women's T-shirt", variantId: "tee-v" }], inCart: ["tee-v"],
    candidates: [], dataIssues: [], profile: { required: ["cotton"], avoided: [], currency: "CAD", perItemMax: 80, cartMax: 180 },
    cumulativeCost: { modelTokens: 0, upstreamApiCalls: 0, estimatedUsd: 0 }, finalSummary: "Picked the cotton tee",
  }), "utf8");
  await writeFile(join(runDir, "audit.jsonl"), `${JSON.stringify({ step: 9, action: "prepare_checkout", gate: "allow" })}\n`, "utf8");
  return runDir;
}

async function startFixture(extraEnv: NodeJS.ProcessEnv = {}, existingRunsRoot?: string, preload?: () => void) {
  const port = await freePort();
  const runsRoot = existingRunsRoot ?? await mkdtemp(join(tmpdir(), "concierge-start-over-"));
  const env: NodeJS.ProcessEnv = { ...process.env, PORT: String(port), RUNS_ROOT: relative(process.cwd(), runsRoot), MODEL: "scripted", ...extraEnv };
  delete env.DEEPSEEK_API_KEY; delete env.MODEL_API_KEY; delete env.MODEL_PROTOCOL; delete env.MODEL_BASE_URL; delete env.MODEL_NAME;
  // tsx may wrap local function expressions with esbuild's keep-names helper.
  const imports = ["--import", preload ? `data:text/javascript,${encodeURIComponent(`const __name = fn => fn; (${preload.toString()})();`)}` : "./tests/fixtures/offline-demo-shop.mjs"];
  const child = spawn(process.execPath, [...imports, "--import", "tsx", "src/server.ts"], { cwd: process.cwd(), env, stdio: ["ignore", "pipe", "pipe"] });
  const output: string[] = []; child.stdout!.on("data", (chunk) => output.push(String(chunk))); child.stderr!.on("data", (chunk) => output.push(String(chunk)));
  await waitFor(() => output.join("").includes(`127.0.0.1:${port}`));
  const base = `http://127.0.0.1:${port}`;
  const stop = async () => { child.kill(); if (child.exitCode === null && child.signalCode === null) await new Promise((resolve) => child.once("exit", resolve)); };
  return { runsRoot, base, child, stop, async close() { await stop(); await rm(runsRoot, { recursive: true, force: true }); } };
}

function post(base: string, path: string, body: unknown) { return fetch(`${base}${path}`, { method: "POST", headers: { origin: base, "content-type": "application/json" }, body: JSON.stringify(body) }); }
function status(base: string) { return fetch(`${base}/api/status`).then((response) => response.json() as Promise<any>); }
function readState(runDir: string) { return readFile(join(runDir, "state.json"), "utf8").then(JSON.parse); }
function readAudit(runDir: string) { return readFile(join(runDir, "audit.jsonl"), "utf8").then((text) => text.trim().split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line))); }
async function waitForNewRun(runsRoot: string, prior: string): Promise<string> { let found = ""; const priorName = prior.split(/[\\/]/).at(-1)!; await waitFor(async () => { const dirs = (await readdir(runsRoot, { withFileTypes: true })).filter((entry) => entry.isDirectory() && entry.name > priorName).map((entry) => join(runsRoot, entry.name)).sort(); found = dirs.at(-1) ?? ""; return Boolean(found && await readFile(join(found, "state.json"), "utf8").catch(() => "")); }); return found; }
async function freePort(): Promise<number> { const blocker = createServer(); await new Promise<void>((resolve, reject) => { blocker.once("error", reject); blocker.listen(0, "127.0.0.1", resolve); }); const address = blocker.address(); assert(address && typeof address === "object"); await new Promise<void>((resolve) => blocker.close(() => resolve())); return address.port; }
async function waitFor(check: () => boolean | Promise<boolean>): Promise<void> { const deadline = Date.now() + 15_000; while (!(await check())) { if (Date.now() > deadline) throw new Error("condition was not met in time"); await new Promise((resolve) => setTimeout(resolve, 25)); } }

test("keyless Demo: a size button is the same as typing the size; nothing is added until then", async () => {
  const fixture = await startFixture({ DEMO_TASK_FIXTURE: "1" });
  try {
    const submit = async (path: string, body: object = {}) => {
      const response = await post(fixture.base, path, body);
      if (response.status === 202) await waitFor(async () => !(await status(fixture.base)).running);
      return { code: response.status, result: await status(fixture.base) };
    };
    // Someone else, no size: stop with rough estimates and an empty cart; no add_cart got through.
    const asked = (await submit("/api/start", { task: "身高170 体重62kg的男士卫衣" })).result;
    assert.equal(asked.state.status, "stopped");
    assert.deepEqual(asked.state.profile.sizeOptions, ["S", "M"]);
    assert.match(asked.stopReport.reason, /rough estimate.*not the shop's size chart/);
    assert.deepEqual(asked.state.cartSnapshot, []);
    assert.ok(!asked.timeline.some((step: any) => step.action === "add_cart" && step.gate === "allow"));
    // Not pressing a button: another message doesn't add anything either.
    const other = await submit("/api/follow-up", { message: "navy please" });
    assert.equal(other.code, 409);
    assert.deepEqual(other.result.state.cartSnapshot, []);
    const invalid = await submit("/api/start", { task: "XL socks", sizeFor: asked.runDir });
    assert.equal(invalid.code, 409);
    assert.equal(invalid.result.runDir, asked.runDir);
    // Pressing "Use M" answers this run: only that piece, in that size.
    const pickedReply = await submit("/api/start", { task: "M", sizeFor: asked.runDir });
    assert.equal(pickedReply.code, 202);
    const picked = pickedReply.result;
    assert.deepEqual(picked.state.inCart, ["hoodie-m"]);
    assert.equal(picked.state.cartSnapshot.length, 1);

    // A second tab still holds the question that the first reply already answered.
    const stale = await submit("/api/start", { task: "M", sizeFor: asked.runDir });
    assert.equal(stale.code, 409);
    assert.equal(stale.result.runDir, picked.runDir);
    assert.deepEqual(stale.result.state.cartSnapshot, picked.state.cartSnapshot);

    // With a cart already handed off, the button adds only the new piece and keeps the original line.
    assert.equal((await post(fixture.base, "/api/start-over", {})).status, 200);
    const first = (await submit("/api/start", { task: "男士T恤" })).result.state.inCart;
    assert.equal(first.length, 1);
    const pairAsked = (await submit("/api/start", { task: "身高170 体重62kg的男士T恤和刚才那件情侣" })).result;
    assert.equal(pairAsked.state.status, "stopped");
    assert.ok(pairAsked.state.profile.sizeOptions?.length);
    const pairedReply = await submit("/api/start", { task: "M", sizeFor: pairAsked.runDir });
    assert.equal(pairedReply.code, 202);
    const paired = pairedReply.result;
    assert.equal(paired.state.inCart.length, 2, paired.state.finalSummary);
    assert.equal(paired.state.inCart[0], first[0], "the original line is kept");
    assert.match(paired.state.inCart[1], /-m$/, "only the new piece, in the picked size");
  } finally { await fixture.close(); }
});
