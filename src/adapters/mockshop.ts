import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { checkStopSignal } from "../stop.ts";
import { shoppingCategory } from "../knowledge/categories.ts";
import type { Action } from "../actions.ts";
import type { AdapterResult, CartLine, CartRef, ExpectedCartLine, Product, ShopKnowledge, SiteAdapter, VerifyResult } from "./types.ts";

type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;
interface TestOptions { cartLines?: CartLine[]; afterRepairLines?: CartLine[]; inventoryAvailable?: boolean; checkoutUrl?: string; onRequest?: (url: string) => void; expectedLine?: ExpectedCartLine }

// Match product titles locally: mock.shop returns the same catalog for every query.
export const DEMO_CATALOG = {
  "t-shirts": { query: "t-shirt", title: /\b(?:t-?shirts?|workout shirts?|tees?)\b/i },
  hoodies: { query: "hoodie", title: /\b(?:hoodies?|half[- ]zip)\b/i },
  sweatpants: { query: "sweatpants", title: /\b(?:sweatpants|joggers)\b/i },
  slides: { query: "slides", title: /\bslides?\b/i },
  sweatshirts: { query: "crewneck", title: /\bcrewnecks?\b/i },
  leggings: { query: "leggings", title: /\bleggings\b/i },
  shorts: { query: "shorts", title: /\bshorts\b/i },
  jackets: { query: "puffer", title: /\bpuffer\b/i },
  sneakers: { query: "sneakers", title: /\b(?:sneakers?|runners?)\b/i },
  hats: { query: "beanie", title: /\bbeanies?\b/i },
  bags: { query: "frontpack", title: /\bfrontpacks?\b/i },
  sunglasses: { query: "sunnies", title: /\bsunnies\b/i },
} as const;

export const MOCK_SHOP = { domain: "mock.shop", label: "The Demo shop", catalog: DEMO_CATALOG } satisfies ShopKnowledge;
export const MOCK_SHOPS = { shops: [MOCK_SHOP] };

const API = "https://mock.shop/api";
export class MockShopAdapter implements SiteAdapter {
  readonly shops = MOCK_SHOPS.shops;
  id = "mockshop";
  channelLabel = "Mock shop";
  private cartId?: string;
  private expectedLines?: ExpectedCartLine[];
  private checkoutUrl?: string;
  private test?: TestOptions;
  private fetcher: Fetcher;
  expectedLine?: ExpectedCartLine;

  constructor(fetcher: Fetcher = fetch, private strictCartEdits = false) { this.fetcher = fetcher; }
  cartRef(): CartRef { return { cartId: this.cartId, expectedLine: this.expectedLine, expectedLines: this.expectedLines }; }
  restoreCart(ref: CartRef): void { this.cartId = ref.cartId; this.expectedLine = ref.expectedLine; this.expectedLines = ref.expectedLines; }
  static forTest(options: TestOptions): MockShopAdapter {
    // Test adapters must never reach the network; npm test has to pass offline.
    const adapter = new MockShopAdapter(async () => { throw new Error("offline test adapter: network disabled"); }); adapter.test = options; adapter.expectedLine = options.expectedLine; return adapter; }

  private async graphql(query: string, variables: Record<string, unknown>, signal?: AbortSignal): Promise<any> {
    checkStopSignal(signal);
    this.test?.onRequest?.(API);
    const response = await this.fetcher(API, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ query, variables }), signal });
    if (!response.ok) throw new Error(`mock.shop HTTP ${response.status}`);
    const payload = await response.json() as any;
    if (payload.errors?.length) throw new Error(payload.errors.map((e: any) => e.message).join("; "));
    return payload.data;
  }

  async search(query: string, signal?: AbortSignal): Promise<Product[]> {
    const data = await this.graphql(`query Search($query:String!){products(first:50,query:$query){nodes{id title description productType handle onlineStoreUrl featuredImage{url} variants(first:20){nodes{id title availableForSale price{amount currencyCode}}}}}}`, { query }, signal);
    const rating = await demoRating();
    const catalog: ShopKnowledge["catalog"] = DEMO_CATALOG;
    const category = shoppingCategory(query);
    const listing = query === "shirt" ? undefined : Object.values(catalog).find(entry => entry.query === query) ?? (category ? catalog[category] : undefined);
    const products: Product[] = data.products.nodes.map((product: any) => ({ ...normalizeProduct(product), rating }));
    // "shirt" is the original sandbox search: preserve its first-page candidate window before filtering.
    const pool = query === "shirt" ? products.slice(0, 20) : products;
    return pool.filter(product => query === "shirt" ? /\b(?:t-?shirts?|shirts?|tees?)\b/i.test(product.title) : listing ? listing.title.test(product.title) :
      query.toLowerCase().split(/[^a-z0-9\p{L}]+/u).filter(Boolean).every(word => product.title.toLowerCase().includes(word)));
  }
  async inspect(id: string, signal?: AbortSignal): Promise<Product> {
    const data = await this.graphql(`query Product($id:ID!){product(id:$id){id title description productType handle onlineStoreUrl featuredImage{url} variants(first:20){nodes{id title availableForSale price{amount currencyCode}}}}}`, { id }, signal);
    return { ...normalizeProduct(data.product), rating: await demoRating() };
  }
  async readReviews(productId: string): Promise<{ productId: string; demoData: boolean; reviews: Array<{ rating: number; text: string; date: string; followUp?: { date: string; text: string }; reviewer?: { height?: number; usualSize?: string; boughtSize?: string }; colour?: string }> }> {
    const path = fileURLToPath(new URL("../../fixtures/mock-reviews.json", import.meta.url));
    const fixture = JSON.parse(await readFile(path, "utf8")) as { reviews: Array<{ rating: number; text: string; date: string; followUp?: { date: string; text: string }; reviewer?: { height?: number; usualSize?: string; boughtSize?: string }; colour?: string }> };
    return { productId, demoData: true, reviews: fixture.reviews };
  }
  async createCart(signal?: AbortSignal): Promise<void> {
    const data = await this.graphql(`mutation{cartCreate{cart{id checkoutUrl} userErrors{message}}}`, {}, signal);
    if (data.cartCreate.userErrors?.length) throw new Error(data.cartCreate.userErrors[0].message);
    this.cartId = data.cartCreate.cart.id; this.checkoutUrl = data.cartCreate.cart.checkoutUrl;
  }
  async addToCart(item: ExpectedCartLine, signal?: AbortSignal): Promise<void> {
    if (this.test) {
      if (this.test.inventoryAvailable === false) throw new Error("Target variant is out of stock; not adding it");
      this.test.cartLines ??= [];
      this.test.cartLines.push({ ...item, lineId: "test-line" }); this.expectedLine = item; return;
    }
    if (!this.cartId) await this.createCart(signal);
    const data = await this.graphql(`mutation Add($cartId:ID!,$lines:[CartLineInput!]!){cartLinesAdd(cartId:$cartId,lines:$lines){cart{id checkoutUrl} userErrors{message}}}`, { cartId: this.cartId, lines: [{ merchandiseId: item.variantId, quantity: item.quantity }] }, signal);
    if (data.cartLinesAdd.userErrors?.length) throw new Error(data.cartLinesAdd.userErrors[0].message);
    this.checkoutUrl = data.cartLinesAdd.cart.checkoutUrl; this.expectedLine = item;
  }
  async readCart(signal?: AbortSignal): Promise<CartLine[]> {
    if (this.test) return [...(this.test.cartLines ?? [])];
    if (!this.cartId) return [];
    const data = await this.graphql(`query Cart($id:ID!){cart(id:$id){lines(first:50){nodes{id quantity merchandise{... on ProductVariant{id product{id} price{amount currencyCode}}}}}}}`, { id: this.cartId }, signal);
    return this.cartLines(data.cart);
  }
  private cartLines(cart: any): CartLine[] {
    const lines = cart?.lines?.nodes;
    if (!Array.isArray(lines)) throw new Error("The demo shop did not return the cart items.");
    return lines.map((n: any) => ({ lineId: n.id, productId: n.merchandise.product.id, variantId: n.merchandise.id, quantity: n.quantity, unitPrice: Number(n.merchandise.price.amount), currency: n.merchandise.price.currencyCode }));
  }
  private expectedCart(): ExpectedCartLine[] {
    return this.expectedLines ?? (this.expectedLine ? [this.expectedLine] : []);
  }
  private matchesCart(lines: CartLine[]): boolean {
    const expected = this.expectedCart();
    return lines.length === expected.length && expected.every(e => lines.some(l =>
      l.variantId === e.variantId && l.quantity === e.quantity && l.unitPrice === e.unitPrice && l.currency === e.currency));
  }
  async removeLines(ids: string[], signal?: AbortSignal): Promise<void> {
    if (this.test) { this.test.cartLines = (this.test.cartLines ?? []).filter((line) => !ids.includes(line.lineId)); return; }
    const data = await this.graphql(`mutation Remove($cartId:ID!,$lineIds:[ID!]!){cartLinesRemove(cartId:$cartId,lineIds:$lineIds){userErrors{message}}}`, { cartId: this.cartId, lineIds: ids }, signal);
    if (data?.cartLinesRemove?.userErrors?.length) throw new Error("The demo shop could not remove that item.");
  }
  async verifyCart(expected: ExpectedCartLine, signal?: AbortSignal): Promise<VerifyResult> {
    const lines = await this.readCart(signal); const line = lines.find((l) => l.productId === expected.productId) ?? lines[0];
    const differences: string[] = [];
    if (!line) differences.push("Product does not exist");
    else for (const key of ["variantId", "quantity", "unitPrice", "currency"] as const) if (line[key] !== expected[key]) differences.push(`${key}: expected ${expected[key]}, got ${line[key]}`);
    return { matches: differences.length === 0, attempts: 1, differences, lines };
  }
  async verifyAndRepair(expected: ExpectedCartLine, signal?: AbortSignal, markMutationSent?: () => void): Promise<VerifyResult> {
    const first = await this.verifyCart(expected, signal); if (first.matches) return first;
    const targetLines = first.lines.filter((line) => line.productId === expected.productId);
    markMutationSent?.();
    await this.removeLines(targetLines.map((l) => l.lineId), signal);
    if (this.test?.afterRepairLines) this.test.cartLines = [...this.test.afterRepairLines]; else await this.addToCart(expected, signal);
    const second = await this.verifyCart(expected, signal);
    return { ...second, repaired: true, attempts: 2 };
  }
  async prepareCheckout(signal?: AbortSignal): Promise<{ checkoutUrl: string }> {
    if (this.test) return { checkoutUrl: this.test.checkoutUrl ?? "https://checkout.mock.shop/test" };
    if (!this.cartId) throw new Error("Cart has not been created");
    if (this.strictCartEdits) {
      const data = await this.graphql(`query CartCheckout($id:ID!){cart(id:$id){checkoutUrl lines(first:50){nodes{id quantity merchandise{... on ProductVariant{id product{id} price{amount currencyCode}}}}}}}`, { id: this.cartId }, signal);
      const lines = this.cartLines(data.cart);
      if (!lines.length || !this.matchesCart(lines) || !data.cart.checkoutUrl) throw new Error("The cart changed before checkout. No link was handed off.");
      return { checkoutUrl: data.cart.checkoutUrl };
    }
    const data = await this.graphql(`query CartCheckout($id:ID!){cart(id:$id){checkoutUrl}}`, { id: this.cartId }, signal);
    return { checkoutUrl: data.cart.checkoutUrl };
  }
  async execute(action: Action, signal?: AbortSignal, markMutationSent?: () => void): Promise<AdapterResult> {
    switch (action.type) {
      case "search": { const products = await this.search(action.query, signal); return { summary: `Found ${products.length} candidates`, data: products, apiCalls: 1, estimatedUsd: 0 }; }
      case "inspect": { const product = await this.inspect(action.productId, signal); return { summary: `Inspected ${product.title}`, data: product, apiCalls: 1, estimatedUsd: 0 }; }
      case "read_reviews": { const reviews = await this.readReviews(action.productId); return { summary: "Read fixed demo reviews", data: reviews, apiCalls: 0, estimatedUsd: 0 }; }
      case "compare": return { summary: `Compared ${action.productIds.length} candidates locally`, data: action.productIds, apiCalls: 0, estimatedUsd: 0 };
      case "add_cart": {
        const neededCreate = !this.cartId && !this.test;
        const checked = this.strictCartEdits && !neededCreate;
        const expected = this.expectedCart();
        if (checked && !this.matchesCart(await this.readCart(signal))) throw new Error("Your cart changed. Re-check it before adding another item.");
        markMutationSent?.(); await this.addToCart(action, signal);
        const { productId, variantId, quantity, unitPrice, currency } = action;
        this.expectedLines = this.strictCartEdits ? [...expected, { productId, variantId, quantity, unitPrice, currency }] : undefined;
        return { summary: `Added variant ${action.variantId} to cart`, data: action, apiCalls: neededCreate || checked ? 2 : 1, estimatedUsd: 0 };
      }
      case "remove_cart": {
        let ids = action.lineIds;
        if (action.variantIds) {
          const lines = await this.readCart(signal);
          if (this.strictCartEdits && !this.matchesCart(lines)) throw new Error("Your cart changed. Re-check it before removing an item.");
          ids = lines.filter(l => action.variantIds!.includes(l.variantId)).map(l => l.lineId);
          if (ids.length !== action.variantIds.length) throw new Error("That cart item changed. Re-check your cart.");
          const remaining = lines.filter(l => !ids.includes(l.lineId));
          markMutationSent?.(); await this.removeLines(ids, signal);
          this.expectedLines = remaining.map(({ productId, variantId, quantity, unitPrice, currency }) => ({ productId, variantId, quantity, unitPrice, currency }));
          this.expectedLine = this.expectedLines[0];
        } else {
          markMutationSent?.(); await this.removeLines(ids, signal);
        }
        return { summary: "Removed the selected item from the cart", apiCalls: this.test ? 0 : action.variantIds ? 2 : 1, estimatedUsd: 0 };
      }
      case "verify_cart": {
        if (this.strictCartEdits || this.expectedLines || !this.expectedLine) {
          const lines = await this.readCart(signal), matches = this.matchesCart(lines);
          return { summary: matches ? lines.length ? "Cart matches strict verification" : "Cart is empty and verified" : "Cart does not match", data: { matches, lines }, apiCalls: this.test ? 0 : 1, estimatedUsd: 0 };
        }
        const verified = await this.verifyAndRepair(this.expectedLine, signal, markMutationSent); return { summary: verified.matches ? "Cart matches strict verification" : "Cart still differs after two checks", data: verified, apiCalls: this.test ? 0 : verified.attempts + (verified.repaired ? 2 : 0), estimatedUsd: 0 };
      }
      case "prepare_checkout": { const handoff = await this.prepareCheckout(signal); return { summary: "Obtained checkout link for the person (not opened)", data: handoff, apiCalls: this.test ? 0 : 1, estimatedUsd: 0 }; }
      case "stop": return { summary: action.reason, apiCalls: 0, estimatedUsd: 0 };
      case "flag_data_issue": throw new Error("flag_data_issue is local-only and must not be sent to the store adapter");
      case "suggest_item": throw new Error("suggest_item is local-only and must not be sent to the store adapter");
    }
  }
}

function normalizeProduct(p: any): Product {
  return { id: p.id, title: p.title, description: p.description ?? "", attributes: [p.title, p.productType, p.description].filter(Boolean).map((v: string) => v.toLowerCase()), imageUrl: p.featuredImage?.url, productUrl: p.onlineStoreUrl || undefined, variants: p.variants.nodes.map((v: any) => ({ id: v.id, title: v.title, available: v.availableForSale, price: Number(v.price.amount), currency: v.price.currencyCode })) };
}

async function demoRating(): Promise<NonNullable<Product["rating"]>> {
  const path = fileURLToPath(new URL("../../fixtures/mock-reviews.json", import.meta.url));
  const fixture = JSON.parse(await readFile(path, "utf8")) as { reviews: Array<{ rating: number }> };
  const value = fixture.reviews.reduce((sum, review) => sum + review.rating, 0) / fixture.reviews.length;
  return { value: Number(value.toFixed(1)), count: fixture.reviews.length, note: "demo reviews" };
}
