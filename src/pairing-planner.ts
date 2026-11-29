import type { Action } from "./actions.ts";
import type { Product } from "./adapters/types.ts";
import type { ObservedProduct } from "./gate.ts";
import { officialQuery, pairingChoices, seriesName, shopLabel, type PairingContext } from "./pairing.ts";
import { addBudget } from "./add-budget.ts";
import type { Planner, PlannerFeedback } from "./planner.ts";
import type { Profile } from "./runner.ts";
import { demoListing, demoUnavailable } from "./demo-catalog.ts";

/** Offline-testable, keyless pairing path. The same Gate and read-back apply as for a model. */
export class PairingPlanner implements Planner {
  constructor(private pair: PairingContext, private profile: Profile, private real: boolean, private holdBack = false) {}

  async next(history: PlannerFeedback[]): Promise<Action | null> {
    const { shop, category } = this.pair;
    const at = (domain: string) => ({ domain, site: shopLabel(domain) as Action["site"] });
    const last = history.at(-1);
    const listing = !this.real ? demoListing(category) : undefined;
    if (!this.real && !listing) return { ...at(shop), type: "stop", reason: demoUnavailable(category) };
    if (last?.action.type === "add_cart" && last.gate === "allow") return { ...at(shop), type: "verify_cart", reason: "Verify both items in the same cart." };
    if (last?.action.type === "verify_cart" && last.gate === "allow") return { ...at(shop), type: "prepare_checkout", reason: "Hand off the checked cart." };
    if (last?.action.type === "verify_cart") return { ...at(shop), type: "stop", reason: "I couldn't re-check your cart." };
    if (last?.action.type === "prepare_checkout") return null;
    const series = seriesName(this.pair.items[0]!.name);
    const colour = this.pair.items[0]!.colour;
    const otherShop = shop === "wearetala.myshopify.com" ? "abulfit.myshopify.com" : "wearetala.myshopify.com";
    const searches = [
      { domain: shop, query: officialQuery(this.pair) },
      ...(this.real && series && colour ? [{ domain: shop, query: `${officialQuery(this.pair)} ${colour}` }] : []),
      ...(this.real && series ? [{ domain: shop, query: category }] : []),
      ...(this.real ? [{ domain: otherShop, query: category }] : []),
    ];
    const inspected = history.filter(e => e.action.type === "inspect");
    for (const { domain, query } of searches) {
      const search = history.find(e => e.action.type === "search" && e.action.domain === domain && e.action.query === query);
      if (!search) return { ...at(domain), type: "search", query, reason: "Look for a matching piece." };
      if (search.gate !== "allow") continue;
      const next = ((search.result?.data ?? []) as Product[]).filter(p => !listing || listing.title.test(p.title)).slice(0, 4)
        .find(p => !inspected.some(e => e.action.type === "inspect" && e.action.domain === domain && e.action.productId === p.id));
      if (next) return { ...at(domain), type: "inspect", productId: next.id, reason: "Check the colour, size and price." };
    }
    const observed: Record<string, ObservedProduct> = Object.fromEntries(inspected.flatMap(e => {
      if (e.gate !== "allow" || !e.result?.data) return [];
      const p = e.result.data as Product;
      return [[p.id, { ...p, site: e.action.domain }]];
    }));
    if (listing) {
      const pendingReview = Object.keys(observed).find(id => !history.some(e => e.action.type === "read_reviews" && e.action.productId === id));
      if (pendingReview) return { ...at(shop), type: "read_reviews", productId: pendingReview, min: 3, reason: "Read fixed demo reviews for the matching piece." };
      if (Object.keys(observed).length && !history.some(e => e.action.type === "compare"))
        return { ...at(shop), type: "compare", productIds: Object.keys(observed), reason: "Compare checked pieces for the same cart." };
    }
    const options = pairingChoices(this.pair, observed, this.profile);
    const official = options.find(p => p.match === "same_series");
    if (!this.holdBack && official && addBudget(this.profile, this.profile.cartMax - this.pair.remaining, official.variant.price).confirmable)
      return { ...at(shop), type: "verify_cart", reason: "Keep your cart unchanged so you can choose whether to add the same-series piece." };
    const pick = options.find(p => p.sameShop && !p.over && !history.some(e => e.action.type === "add_cart" && e.action.variantId === p.variant.id));
    if (!pick) return { ...at(shop), type: "verify_cart", reason: "No match could be added. Your cart is unchanged." };
    return { ...at(shop), type: "add_cart", productId: pick.productId, variantId: pick.variant.id,
      quantity: 1, unitPrice: pick.variant.price, currency: pick.variant.currency,
      reason: pick.match === "same_series" ? "Same series and colour, within your budget." :
        pick.match === "colour_match" ? "A colour match within your budget." : "A complementary piece within your budget; not an exact colour match." };
  }
}
