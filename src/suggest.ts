import type { Action, SiteName } from "./actions.ts";
import type { ObservedProduct } from "./gate.ts";

export type AddCartAction = Extract<Action, { type: "add_cart" }>;

/** A suggestion the planner recorded locally. It never touches the shop on its own. */
export interface Suggestion {
  site: string;
  productId: string;
  reason: string;
}

/** Pick the variant a human "Add to cart" click should add: first available variant in the budget currency. Budget and preference checks are left to the Gate. */
export function suggestedVariant(product: ObservedProduct | undefined, currency: string): { id: string; price: number; currency: string } | undefined {
  if (!product) return undefined;
  return product.variants.find((variant) => variant.available && variant.currency === currency);
}

/**
 * Build the add_cart action a human "Add to cart" click triggers. The Gate still runs the full
 * budget / preference / duplicate-variant checks afterwards, so this only pre-selects a variant.
 */
export function buildSuggestedAddAction(productId: string, observed: Record<string, ObservedProduct>, currency: string, domain = "mock.shop", site: SiteName = "mock.shop", reason = "Person added an item from You might also use", variantId?: string): AddCartAction | undefined {
  const variant = variantId ? observed[productId]?.variants.find(v => v.id === variantId && v.available && v.currency === currency) : suggestedVariant(observed[productId], currency);
  if (!variant) return undefined;
  return {
    type: "add_cart", site, domain, productId, variantId: variant.id, quantity: 1,
    unitPrice: variant.price, currency: variant.currency,
    reason,
  };
}
