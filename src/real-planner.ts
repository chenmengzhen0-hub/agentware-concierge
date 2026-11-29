import type { Action } from "./actions.ts";
import type { Product } from "./adapters/types.ts";
import type { Planner, PlannerFeedback } from "./planner.ts";
import type { PlannerProfile } from "./model-planner.ts";
import { isShopUnreachable } from "./stop-reasons.ts";

const DOMAINS = { TALA: "wearetala.myshopify.com", AYBL: "abulfit.myshopify.com" } as const;
type RealSite = keyof typeof DOMAINS;

/** Keyless real-store flow, driven by the current task rather than Alex's demo. */
export class RealDemoPlanner implements Planner {
  constructor(private task = "clothing", private profile: PlannerProfile = { required: [], avoided: [], soft: [], currency: "GBP", perItemMax: 60, cartMax: 150 }) {}
  async next(history: PlannerFeedback[]): Promise<Action | null> {
    const down = downShops(history);
    const available: RealSite[] = (["TALA", "AYBL"] as const).filter((site) => !down.has(site));
    const last = history.at(-1);
    if (!last) {
      const site = available[0];
      return site ? this.search(site) : make("stop", "TALA", { reason: "Neither TALA nor AYBL is available." });
    }
    // A shop that failed is skipped; a different denial (budget, preference) stops with its reason verbatim.
    if (last.gate !== "allow") {
      if (isShopUnreachable(last.reason)) {
        const next = pendingSearch(history, available);
        if (next) return this.search(next);
        const ins = inspected(history);
        if (ins.length) return compare(ins);
        return make("stop", siteOf(last.action) ?? "TALA", { reason: last.reason });
      }
      return make("stop", siteOf(last.action) ?? "TALA", { reason: last.reason });
    }
    if (last.action.type === "search") {
      const products = (last.result?.data as Product[]) ?? [];
      if (products.length) return make("inspect", siteOf(last.action) ?? "TALA", { productId: products[0]!.id, reason: "Verify the first candidate's details, stock and price" });
      const next = pendingSearch(history, available);
      if (next) return this.search(next);
      const ins = inspected(history);
      if (ins.length) return compare(ins);
      return make("stop", siteOf(last.action) ?? "TALA", { reason: `I couldn't find ${this.task} on the shops I checked. Try another item, or switch to Demo shop.` });
    }
    if (last.action.type === "inspect") {
      const next = pendingSearch(history, available);
      if (next) return this.search(next);
      return compare(inspected(history));
    }
    if (last.action.type === "compare") return this.addBest(history);
    if (last.action.type === "add_cart") return make("verify_cart", siteOf(last.action) ?? "TALA", { productId: last.action.productId, reason: "Read the cart back and verify variant, quantity, price and currency" });
    if (last.action.type === "verify_cart") return make("prepare_checkout", siteOf(last.action) ?? "TALA", { reason: "Hand the unpaid anonymous cart link to the person; never open it" });
    return null;
  }

  private search(site: RealSite): Action {
    const style = this.profile.gender && `${this.profile.gender}'s`;
    const query = style && !this.task.toLowerCase().replaceAll("’", "'").includes(style) ? `${style} ${this.task}` : this.task;
    return make("search", site, { query, reason: `Search ${site} for '${query}'` });
  }

  private addBest(history: PlannerFeedback[]): Action {
    const rejected = inspected(history).filter(entry => /^Looks like a (?:men|women)'s style —/.test(entry.reason));
    const picks = inspected(history).flatMap((entry) => {
      if (/^Looks like a (?:men|women)'s style —/.test(entry.reason)) return [];
      const product = entry.result!.data as Product;
      const site = siteOf(entry.action) ?? "TALA";
      return product.variants
        .filter((variant) => variant.available && variant.currency === this.profile.currency && variant.price <= this.profile.perItemMax)
        .map((variant) => ({ site, product, variant }));
    }).sort((a, b) => a.variant.price - b.variant.price);
    const pick = picks[0];
    const site = siteOf(inspected(history).at(-1)?.action) ?? "TALA";
    if (!pick) return make("stop", site, { reason: rejected.at(-1)?.reason ??
      `I found candidates for ${this.task}, but none was in stock within your ${this.profile.currency} ${this.profile.perItemMax} per-item budget.` });
    return make("add_cart", pick.site, { productId: pick.product.id, variantId: pick.variant.id, quantity: 1, unitPrice: pick.variant.price, currency: this.profile.currency, reason: `Verified in stock and within the ${this.profile.currency} ${this.profile.perItemMax} per-item budget` });
  }
}

function make<T extends Action["type"]>(type: T, site: RealSite, fields: Omit<Extract<Action, { type: T }>, "type" | "site" | "domain">): Extract<Action, { type: T }> {
  return { type, site, domain: DOMAINS[site], ...fields } as Extract<Action, { type: T }>;
}

function siteOf(action: Action | undefined): RealSite | undefined {
  if (!action) return undefined;
  if (action.site === "TALA" || action.site === "AYBL") return action.site;
  if (action.domain === DOMAINS.TALA) return "TALA";
  if (action.domain === DOMAINS.AYBL) return "AYBL";
  return undefined;
}

function downShops(history: PlannerFeedback[]): Set<RealSite> {
  const down = new Set<RealSite>();
  for (const entry of history) {
    if (entry.gate !== "allow" && isShopUnreachable(entry.reason)) {
      const site = siteOf(entry.action);
      if (site) down.add(site);
    }
  }
  return down;
}

function pendingSearch(history: PlannerFeedback[], available: RealSite[]): RealSite | undefined {
  const searched = new Set(history.filter((entry) => entry.gate === "allow" && entry.action.type === "search").map((entry) => siteOf(entry.action)).filter((site): site is RealSite => Boolean(site)));
  return available.find((site) => !searched.has(site));
}

function inspected(history: PlannerFeedback[]): PlannerFeedback[] {
  return history.filter((entry) => entry.gate === "allow" && entry.action.type === "inspect" && entry.result?.data);
}

function compare(entries: PlannerFeedback[]): Action {
  const site = siteOf(entries.at(-1)?.action) ?? "TALA";
  return make("compare", site, { productIds: entries.map((entry) => (entry.result!.data as Product).id), reason: "Compare the verified candidates from the shops that answered" });
}
