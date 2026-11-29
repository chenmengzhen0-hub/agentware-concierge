import test from "node:test";
import assert from "node:assert/strict";
// Browser module is plain JavaScript so the exact same validation runs in the UI.
// @ts-expect-error no TypeScript declaration is needed for this small browser module
import { loadShops, otherWayCardActions, render, storeUrlAllowed } from "../public/concierge.js";

test("store links reject non-HTTPS and domains outside the selected shop", () => {
  const hosts = ["mock.shop", "demostore.mock.shop"];

  assert.equal(storeUrlAllowed("https://demostore.mock.shop/products/shirt", hosts), true);
  assert.equal(storeUrlAllowed("https://cdn.mock.shop/images/shirt.jpg", hosts), true);
  assert.equal(storeUrlAllowed("http://demostore.mock.shop/products/shirt", hosts), false);
  assert.equal(storeUrlAllowed("https://mock.shop.evil.example/products/shirt", hosts), false);
  assert.equal(storeUrlAllowed("https://evil.example/products/shirt", hosts), false);
});

test("product links reject checkout-only hosts", () => {
  const talaProductHosts = ["wearetala.com", "wearetala.myshopify.com"];

  assert.equal(storeUrlAllowed("https://wearetala.com/products/leggings", talaProductHosts), true);
  assert.equal(storeUrlAllowed("https://shop.app/products/leggings", talaProductHosts), false);
});

test("Other ways cards only expose an Add to cart action when explicitly under budget", () => {
  const hosts = ["mock.shop", "demostore.mock.shop"];

  const withUrl = otherWayCardActions({ overBudget: true, productUrl: "https://demostore.mock.shop/products/tee" }, hosts);
  assert.equal(withUrl.addToCart, false);
  assert.equal(withUrl.viewOnStore, true);

  const badHost = otherWayCardActions({ productUrl: "https://evil.example/products/tee" }, hosts);
  assert.equal(badHost.addToCart, false);
  assert.equal(badHost.viewOnStore, false);

  const noUrl = otherWayCardActions({}, hosts);
  assert.equal(noUrl.addToCart, false);
  assert.equal(noUrl.viewOnStore, false);
  assert.equal(otherWayCardActions({ overBudget: false }, hosts).addToCart, true);
});

test("cart and option panels render checked rows, safe previous checkout links, and empty state", async () => {
  class Element {
    children: Element[] = [];
    textContent = "";
    disabled = false;
    hidden = false;
    href?: string;
    dateTime?: string;
    constructor(readonly tag: string) {}
    append(...items: Element[]) { this.children.push(...items); }
    prepend(...items: Element[]) { this.children.unshift(...items); }
    insertBefore(item: Element, before: Element | null) {
      this.children.splice(before ? this.children.indexOf(before) : this.children.length, 0, item);
    }
    replaceChildren(...items: Element[]) { this.children = items; }
    addEventListener() {}
    all(): Element[] { return [this, ...this.children.flatMap(el => el.all())]; }
  }
  const elements = new Map<string, Element>();
  const element = (id: string) => {
    if (!elements.has(id)) elements.set(id, new Element("section"));
    return elements.get(id)!;
  };
  const oldDocument = globalThis.document, oldFetch = globalThis.fetch;
  globalThis.document = { getElementById: element, createElement: (tag: string) => new Element(tag) } as unknown as Document;
  try {
    globalThis.fetch = async (path) => {
      assert.equal(path, "/api/shops");
      return Response.json([{ name: "TALA", domain: "wearetala.myshopify.com", homeUrl: "https://wearetala.com", currency: "GBP", hosts: ["wearetala.com"] }]);
    };
    await loadShops();
    const expectedLine = { productId: "tee", variantId: "tee-s", quantity: 1, unitPrice: 18, currency: "GBP" };
    const state = {
      mode: "real", status: "waiting_for_human", lastToolCall: "verify_cart",
      profile: { currency: "GBP" },
      observed: Object.fromEntries(["runner", "cheap", "pricey"].map(id => [id, {
        site: "wearetala.myshopify.com", variants: [{ id: id + "-s", available: true, currency: "GBP" }],
      }])),
      cartRef: { cartId: "***", shop: "wearetala.myshopify.com", expectedLine },
      cartSnapshot: [expectedLine],
      catalog: { tee: { id: "tee", title: "Cotton Tee", variants: [{ id: "tee-s", title: "Size S" }] } },
      recommendation: {
        notMet: [], ruledOut: [], options: [{ productId: "runner", variantId: "runner-s" }],
        otherWays: [
          { title: "Under budget", productId: "cheap", variantId: "cheap-s", overBudget: false },
          { title: "Over budget", productId: "pricey", variantId: "pricey-s", overBudget: true },
        ],
      },
    };
    const addBudgets = { '["pricey","pricey-s"]': { over: 2, confirmable: true } };
    render({ state, addBudgets });
    const buttons = (id: string) => element(id).all().filter(el => el.tag === "button");
    assert.deepEqual(buttons("recommendation").map(el => [el.textContent, el.disabled]), [["In your cart", true]]);
    assert.equal(buttons("options").filter(el => el.textContent === "Add to cart").length, 2);
    assert.ok(buttons("options").some(el => el.textContent === "Add anyway (over by £2)" && !el.disabled));
    const foreign = { ...state, taskContext: "挑一件棉T", photoTextOnly: true,
      profile: { ...state.profile, gender: "women", genderSource: "inferred" },
      observed: { ...state.observed,
        runner: { ...state.observed.runner!, site: "abulfit.myshopify.com" },
        cheap: { ...state.observed.cheap!, site: "abulfit.myshopify.com" },
      },
    };
    render({ state: foreign, addBudgets });
    assert.equal(buttons("options").filter(el => el.textContent === "Add to cart").length, 0);
    assert.equal(element("options").all().filter(el => el.textContent === "At AYBL — your cart is at TALA, so this one needs its own cart.").length, 2);
    const conversation = element("conversation");
    assert.equal(conversation.children[0]?.textContent, "New task: 挑一件棉T");
    assert.equal(conversation.children[2]?.textContent, "You didn't say men's or women's, so I'm picking women's from what you told me. If that's wrong, press Stop or give me a new task.");
    assert.equal(conversation.children.filter(el => el.textContent === "I couldn't look at the product photos with this model, so I judged women's from the text only.").length, 1);
    render({ state: { ...foreign, taskContext: "男款T恤", photoTextOnly: false, profile: { currency: "GBP", gender: "men", genderSource: "task" } } });
    assert.ok(conversation.children.every(el => !el.textContent.startsWith("You didn't say")));
    render({ state, addBudgets: { '["pricey","pricey-s"]': { over: 12, confirmable: false } } });
    assert.ok(!buttons("options").some(el => el.textContent.startsWith("Add anyway")));
    render({ state: { ...state, holdBack: true }, addBudgets });
    assert.ok(!element("options").all().some(el => el.textContent === "Over budget"));
    assert.ok(buttons("cart-check").some(el => el.textContent === "Remove" && !el.disabled));
    for (const text of ["Cotton Tee", "Size S", "Qty 1", "GBP 18.00", "✓ read back from the shop"]) {
      assert.ok(element("cart-check").all().some(el => el.textContent === text), text);
    }
    const prior = {
      shop: "wearetala.myshopify.com", runName: "prior", checkoutUrl: "https://wearetala.com/checkout/example",
      handedOffAt: "2026-11-29T05:49:00.000Z",
      lines: [{ title: "Leggings", variantId: "leggings-s", variantTitle: "S", unitPrice: 28, quantity: 2, currency: "GBP" }],
    };
    render({ state, otherCarts: [prior, { ...prior, checkoutUrl: "https://aybl.com/checkout/wrong-shop" }] });
    const panel = element("cart-check");
    assert.equal(panel.hidden, false);
    assert.equal(panel.all().filter(el => el.tag === "table").length, 1);
    assert.deepEqual(panel.all().filter(el => el.tag === "a").map(el => [el.textContent, el.href]), [["Go to checkout at TALA — you pay", prior.checkoutUrl]]);
    assert.equal(panel.all().find(el => el.tag === "time")?.dateTime, prior.handedOffAt);
    assert.equal(buttons("cart-check").filter(el => el.textContent === "Remove" && !el.disabled).length, 2);
    assert.equal(buttons("cart-check").filter(el => el.textContent === "Re-check cart").length, 1);
    for (const text of ["Your carts", "TALA", "Leggings", "Subtotal: GBP 56.00", "Carts expire on the store's side; re-check before paying. Each cart is checked out separately at its own shop."])
      assert.ok(panel.all().some(el => el.textContent === text), text);
    render({ state: { ...state, cartSnapshot: [] } });
    assert.equal(panel.all().filter(el => el.tag === "tbody").length, 0);
    assert.ok(element("cart-check").all().some(el => el.textContent === "Your cart is empty"));
    assert.deepEqual(buttons("cart-check"), []);
  } finally { globalThis.document = oldDocument; globalThis.fetch = oldFetch; }
});
