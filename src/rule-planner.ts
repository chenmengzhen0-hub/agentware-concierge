import type { Action } from "./actions.ts";
import type { PlanningShop, Product, ShopKnowledge } from "./adapters/types.ts";
import { productKey, type ObservedProduct } from "./gate.ts";
import { isSizeFree, shoppingCategory, usesNumericSizes } from "./knowledge/categories.ts";
import { isPairingRequest, officialQuery, pairingChoices, pairingTarget, seriesName, type PairingContext } from "./pairing.ts";
import { addBudget } from "./add-budget.ts";
import type { Planner, PlannerFeedback } from "./planner.ts";
import { taskProfile } from "./preferences.ts";
import { isStyleDenial } from "./product-gender.ts";
import { candidateRanking } from "./recommendation.ts";
import type { Profile } from "./runner.ts";
import { assortmentStop, isShopUnreachable, selectionStop, unknownDemoItemStop } from "./stop-reasons.ts";
import type { StyleDirection } from "./styles.ts";

interface RuleOptions {
  shop: PlanningShop;
  profile: Profile & { soft?: string[]; styles?: StyleDirection[] };
  task: string;
  pairing?: PairingContext;
  holdBack?: boolean;
  query?: string;
  catalogOrder?: boolean;
  adjustmentOnly?: boolean;
}

export class RulePlanner implements Planner {
  private readonly profile;
  constructor(private readonly options: RuleOptions) {
    this.profile = taskProfile(options.task, options.profile);
  }

  async next(history: PlannerFeedback[]): Promise<Action | null> {
    const { shop, task, pairing, query, catalogOrder, holdBack, adjustmentOnly } = this.options;
    const profile = this.profile;
    const last = history.at(-1);
    const anchor = shop.shops.find(s => s.domain === pairing?.shop) ?? shop.shops[0];
    if (!anchor || last?.action.type === "stop" || last?.action.type === "prepare_checkout") return null;
    const at = (s: ShopKnowledge) => ({ domain: s.domain, ...(s.site ? { site: s.site } : {}) });
    const stop = (s: ShopKnowledge, reason: string): Action => ({ ...at(s), type: "stop", reason });
    const handoff = (s: ShopKnowledge): Action => ({ ...at(s), type: "prepare_checkout", reason: "Hand the checked, unpaid cart back to you." });
    const verify = (s: ShopKnowledge, reason: string, productId?: string): Action => ({ ...at(s), type: "verify_cart", reason, productId });
    const lastShop = shop.shops.find(s => s.domain === last?.action.domain) ?? anchor;
    const catalog = anchor.catalog;
    const target = catalog && isPairingRequest(task) ? pairingTarget(task) : task;
    const category = pairing ? pairing.category || undefined : shoppingCategory(target);
    if (adjustmentOnly && profile.sizeClarification) return stop(anchor, profile.sizeClarification);
    if (!category && catalog)
      return stop(anchor, unknownDemoItemStop(anchor.label ?? anchor.domain, target, Object.keys(catalog)));
    if (pairing && category && catalog && !Object.hasOwn(catalog, category))
      return stop(anchor, unknownDemoItemStop(anchor.label ?? anchor.domain, category, Object.keys(catalog)));
    if (last?.action.type === "verify_cart") {
      if (last.gate !== "allow") return stop(lastShop, last.reason);
      const resuming = last.action.reason.startsWith("After unlocking");
      if (!resuming || (last.result?.data as { lines?: unknown[] } | undefined)?.lines?.length) return handoff(lastShop);
    }
    if (last?.action.type === "add_cart" && last.gate === "allow")
      return verify(lastShop, "Read the cart back to verify the items, sizes and prices.", last.action.productId);
    if (last && last.gate !== "allow" && !isShopUnreachable(last.reason) &&
        !["add_cart", "search", "inspect", "read_reviews"].includes(last.action.type)) return stop(lastShop, last.reason);

    if (usesNumericSizes(category) && profile.size && !/^\d+(?:\.\d+)?$/.test(profile.size))
      return stop(anchor, "Shoes use numeric sizes; tell me your shoe size (for example, size 7).");
    const available = shop.shops.filter(s => !history.some(e => e.action.domain === s.domain && e.gate !== "allow" && isShopUnreachable(e.reason)));
    if (category && catalog && !catalog[category] && available.every(s => s.catalog && !s.catalog[category]))
      return stop(anchor, assortmentStop(available.map(s => s.label ?? s.domain).join(" and "), category, Object.keys(catalog)));

    const firstQuery = pairing ? officialQuery(pairing, anchor) : undefined;
    const colour = pairing?.items[0]?.colour;
    const series = pairing?.items[0] && seriesName(pairing.items[0].name);
    const searches = pairing
      ? [
          ...(available.includes(anchor) ? [firstQuery!, ...(catalog || !series ? [] : [...(colour ? [`${firstQuery} ${colour}`] : []), pairing.category])].map(query => ({ s: anchor, query })) : []),
          ...available.filter(s => s !== anchor).map(s => ({ s, query: s.catalog?.[pairing.category]?.query ?? pairing.category })),
        ]
      : available.filter(s => !category || !s.catalog || s.catalog[category])
        .map(s => ({ s, query: query ?? (category && s.catalog?.[category]?.query) ?? (isSizeFree(category) ? category! : task || "clothing") }));
    if (adjustmentOnly && last) return handoff(lastShop);
    const ranking = candidateRanking(task, profile, catalogOrder);
    const inspected = history.flatMap(e => e.gate === "allow" && e.action.type === "inspect" && e.result?.data && !isStyleDenial(e.reason)
      ? [{ s: shop.shops.find(s => s.domain === e.action.domain) ?? anchor, p: e.result.data as Product }] : []);
    const ranked = <T extends { p: Product }>(items: T[]) => items.map(item => ({ ...item, pick: ranking.rank(item.p)[0] }))
      .sort((a, b) => Number(Boolean(b.pick)) - Number(Boolean(a.pick)) ||
        (!catalogOrder && a.pick && b.pick ? b.pick.score - a.pick.score || a.pick.variant.price - b.pick.variant.price : 0));
    const attempted = (type: "inspect" | "read_reviews", s: ShopKnowledge, id: string) =>
      history.some(e => e.action.type === type && e.action.domain === s.domain && e.action.productId === id);
    const pendingReview = inspected.find(({ s, p }) => available.includes(s) && !attempted("read_reviews", s, p.id));
    if (pendingReview) return { ...at(pendingReview.s), type: "read_reviews", productId: pendingReview.p.id, min: 3, reason: "Check the available review evidence." };
    const checked = inspected.filter(({ s }) => available.includes(s));
    const passing = ranked(checked).flatMap(item => item.pick ? [{ ...item, variant: item.pick.variant }] : []);
    const compared = history.some(e => e.action.type === "compare" && e.gate === "allow");
    if (!compared) for (const { s, query } of searches) {
      if (!query) continue;
      const search = history.find(e => e.action.type === "search" && e.action.domain === s.domain && e.action.query === query);
      if (!search) return { ...at(s), type: "search", query, reason: pairing ? "Look for a matching piece." : `Look for ${category ?? task}.` };
      if (search.gate !== "allow" || !Array.isArray(search.result?.data)) continue;
      const pool = (search.result.data as Product[]).map(p => ({ s, p }));
      const attempts = history.filter(e => e.action.type === "inspect" && e.action.domain === s.domain).length;
      const limit = pairing ? 4 : passing.some(p => p.s === s) ? 3 : 8;
      const next = (pairing ? pool.slice(0, 4) : ranked(pool)).find(({ p }) => !attempted("inspect", s, p.id));
      if (next && (pairing || attempts < limit))
        return { ...at(s), type: "inspect", productId: next.p.id, reason: "Check the product, stock, size and price." };
    }
    const triedAdd = (domain: string, variantId: string) =>
      history.some(e => e.action.type === "add_cart" && e.action.domain === domain && e.action.variantId === variantId);
    if (checked.length && !compared) {
      const s = checked.at(-1)!.s;
      return { ...at(s), type: "compare", productIds: [...new Set(checked.map(({ p }) => p.id))], reason: "Compare the checked pieces." };
    }
    if (profile.sizeClarification) return stop(lastShop, profile.sizeClarification);
    const pick = passing.find(({ s, variant }) => !triedAdd(s.domain, variant.id));
    if (pairing) {
      const ids = new Map(checked.map(({ s, p }) => [productKey(s.domain, p.id), { s, p }]));
      const observed: Record<string, ObservedProduct> = Object.fromEntries([...ids].map(([key, { s, p }]) => [key, { ...p, site: s.domain }]));
      const choices = pairingChoices(pairing, observed, profile, [], anchor);
      const official = choices.filter(p => p.match === "same_series");
      if (!holdBack && !official.some(p => !p.over) &&
          official.some(p => addBudget(profile, profile.cartMax - pairing.remaining, p.variant.price).confirmable))
        return verify(anchor, "Keep your cart unchanged so you can choose whether to add the same-series piece.");
      const match = choices.find(p => p.sameShop && !p.over && !triedAdd(anchor.domain, p.variant.id));
      const item = match && ids.get(match.productId);
      const variant = match && item?.p.variants.find(v => v.id === match.variant.id);
      if (!item || !variant) return verify(anchor, "No match could be added. Your cart is unchanged.");
      const reason = match.match === "same_series" ? "Same series, within your budget." :
        match.match === "colour_match" ? "A colour match within your budget." : "A complementary piece within your budget; not an exact colour match.";
      return { ...at(anchor), type: "add_cart", productId: item.p.id, variantId: variant.id,
        quantity: 1, unitPrice: variant.price, currency: variant.currency, reason };
    }
    if (pick) return { ...at(pick.s), type: "add_cart", productId: pick.p.id, variantId: pick.variant.id,
      quantity: 1, unitPrice: pick.variant.price, currency: pick.variant.currency, reason: `${pick.p.title}, ${pick.variant.currency} ${pick.variant.price}, within budget` };
    const styleDenial = history.findLast(e => e.action.type === "inspect" && isStyleDenial(e.reason));
    if (styleDenial) return stop(lastShop, styleDenial.reason);
    if (last && (last.action.type === "add_cart" || !available.length)) return stop(lastShop, last.reason);
    const discovered = history.flatMap(e => e.gate === "allow" && e.action.type === "search" && Array.isArray(e.result?.data)
      ? e.result.data.map((p: Product) => [productKey(e.action.domain, p.id), p] as const) : []);
    const products = [...new Map([...discovered, ...checked.map(({ s, p }) => [productKey(s.domain, p.id), p] as const)]).values()];
    return stop(lastShop, selectionStop(available.map(s => s.label ?? s.domain).join(" and "),
      category ?? task, products, profile, ranking, catalog && Object.keys(catalog)));
  }
}
