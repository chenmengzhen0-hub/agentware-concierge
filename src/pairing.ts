import { addBudget, budgetMoney } from "./add-budget.ts";
import { sizeOf, type ObservedProduct } from "./gate.ts";
import { MOCK_SHOP } from "./adapters/mockshop.ts";
import type { ShopKnowledge } from "./adapters/types.ts";
import { shoppingCategory } from "./knowledge/categories.ts";
import { candidateRanking } from "./recommendation.ts";
import { styleEvidence } from "./product-gender.ts";
import { unknownDemoItemStop } from "./stop-reasons.ts";
import type { Profile } from "./runner.ts";

export type MatchKind = "same_series" | "colour_match" | "category_match";
interface PairItem { name: string; colour?: string; size?: string; shop: string; price: number; currency: string }
export interface PairingContext { items: PairItem[]; request: string; category: string; shop: string; remaining: number }

export function isPairingRequest(task: string): boolean {
  task = task.replace(/\b(?:a\s+)?couple\s+of\b|\bmatch(?:ing)?\s+(?:(?:my|your|the|their|his|her|our|this|that)\s+)?(?:budget|price|size|description)\b/gi, " ");
  // A matching set is a new task when no wording points to an existing piece.
  const pointsToExisting = /这[件个条双]|配[一两]?[条件双]|同款|刚才(?:的)?那[件个条双]|\b(?:to match the last one|goes with|go with|pair with|to go with|matching\s+(?:this|that|my|your)\s+\w+)\b/i.test(task);
  if (!pointsToExisting && /(?:一套|整套|全新)|\b(?:matching|match)\b[^.!?]*\bset\b|\b(?:new|fresh)\b[^.!?]*\boutfit\b/i.test(task)) return false;
  return /这[件个条双]|配套|搭配|配[一两]?[条件双]|同款|情侣|配成一对|刚才(?:的)?那[件个条双](?:配|一样)|\b(?:couple|match|matching|goes with|go with|pair with|to go with)\b/i.test(task);
}

const categories = [
  [/\bshorts\b|短裤/i, "shorts"], [/\b(?:leggings?|pants|trousers)\b|瑜伽裤|紧身裤|裤子|长裤/i, "leggings"],
  [/\bsports bras?\b|运动内衣|运动文胸|文胸/i, "sports bra"],
  [/\bhoodies?\b|卫衣|连帽|帽衫/i, "hoodie"], [/\b(?:tops?|t-?shirts?|tees?)\b|上衣|背心/i, "top"],
  [/\bskirts?\b|裙/i, "skirt"], [/\bsocks?\b|袜/i, "socks"],
] as const;

export function pairingTarget(request: string): string {
  return (request.match(/(?:配[一两]?[条件双]|配套的)\s*(.+)$/)?.[1] ??
    request.split(/\b(?:to go with|goes with|go with|pair with|to match|matching (?=(?:this|that|these|those|my|your)\b))\b|搭配(?=这|那)/i)[0]!).trim();
}

function categoryTarget(request: string): string {
  const target = pairingTarget(request)
    .replace(/\bfor\s+.+$/i, "")
    .replace(/^(?:给|帮|替|送)[^，,]*?(?:买|找|挑|选)\s*/, "")
    .replace(/^(?:给|帮|替|送)[^，,]+$/, "")
    .replace(/\s+that$/i, "")
    .replace(/[,，]?\s*\b(?:in\s+)?size\s+[\w.]+\b.*$/i, "")
    .replace(/^(?:(?:find|add|get|buy|show)\s+)?(?:me\s+)?(?:an?\s+)?(?:matching|couple)\s+(?=\S)/i, "")
    .replace(/^(?:(?:find|add|get|buy|show)\s+)?(?:me\s+)?(?:an?\s+)?/i, "")
    .trim()
    .replace(/^(one|piece|match|something|matching one)\s+in\s+[^,]+$/i, "$1");
  return implicitPiece.test(target) ? target : target.replace(/^(?:同款|情侣款|情侣|搭配|配套的?)\s*/, "");
}

const implicitPiece = /^(?:one|match|matching(?: piece| one)?|couple|piece|something(?: matching)?|同款|情侣款?|配套的?|搭配|配[一两]?[条件双]|找个配套的|(?:和|跟)?刚才(?:的)?那[件个条双](?:一样|配|情侣款?)?|这[件个条双]|配成一对)?[.!。！?？]*$/i;
const realCategory = (target: string) => categories.find(([pattern]) => pattern.test(target))?.[1] ?? shoppingCategory(target);
export const matchesPairingCategory = (pair: PairingContext, title: string) =>
  realCategory(title) === pair.category || Boolean(categories.find(([, name]) => name === pair.category)?.[0].test(title));

export function pairingCategoryStop(pair: PairingContext, shop = shopKnowledge(pair.shop)): string | undefined {
  if (shop?.catalog) return Object.hasOwn(shop.catalog, pair.category) ? undefined :
    unknownDemoItemStop(shop.label ?? shop.domain, pair.category, Object.keys(shop.catalog));
  if (realCategory(pair.category) !== pair.category && shoppingCategory(pair.category) !== pair.category)
    return pair.category ? `${shop?.label ?? shopLabel(pair.shop)} doesn't sell ${pair.category}.` : "Tell me what you want to pair with your cart.";
}

const colourWord = /\b(?:black|white|navy|blue|grey|gray|green|olive|red|pink|purple|brown|beige|cream|ivory|teal|orange|yellow|stone|oat|espresso|charcoal|burgundy|moss|sand|chocolate|plum)\b/i;
const splitTitle = (title: string) => title.split(/\s+[-–—]\s+|[–—]/);
const normalize = (value?: string) => value?.trim().toLowerCase().replace(/\s+/g, " ") ?? "";

export function itemColour(title: string, variant?: string): string | undefined {
  const named = variant?.match(/\bcolou?r\s*:\s*([^/|]+)/i)?.[1]?.trim();
  if (named) return named;
  const parts = splitTitle(title);
  // A variant title often repeats the product title ("Empower Seamless Leggings - Red Wine / Size: S"): keep only the part after the dash.
  const variantColour = variant?.split(/[/|]/).map(value => value.trim().split(/\s+-\s+/).at(-1)!.trim()).find(value => !value.includes(":") && colourWord.test(value));
  if (variantColour) return variantColour;
  if (parts.length > 1) return parts.at(-1)?.trim();
  return title.match(colourWord)?.[0];
}

export function seriesName(title: string): string {
  const name = splitTitle(title)[0]!.replace(/\b(?:men|women)['’]s\b/gi, " ").trim();
  return name.match(/^(?:dayflex|staple|sculpt seamless|empower)\b/i)?.[0] ??
    name.replace(/\b(?:high[ -]waist(?:ed)?|sports bralettes?|sports bras?|bras?|cycling shorts|shorts|leggings?|joggers?|pants|trousers|tank tops?|crop tops?|tops?|vests?|t-?shirts?|tees?|hoodies|hoodie|skirts?|socks?)\b/gi, " ").replace(/\s+/g, " ").trim();
}

const shopKnowledge = (domain: string): ShopKnowledge | undefined => domain === MOCK_SHOP.domain ? MOCK_SHOP : undefined;

export function officialQuery(pair: PairingContext, shop = shopKnowledge(pair.shop)): string {
  if (shop?.catalog) return shop.catalog[pair.category]?.query ?? pair.category;
  return [seriesName(pair.items[0]!.name), pair.category].filter(Boolean).join(" ");
}

export function shopLabel(shop: string): string {
  return shop === "abulfit.myshopify.com" ? "AYBL" : shop === "wearetala.myshopify.com" ? "TALA" : "mock.shop";
}

export function pairingContext(state: any, request: string): PairingContext {
  const shop = state.cartRef?.shop ?? "mock.shop";
  const items: PairItem[] = (state.cartSnapshot ?? []).map((line: { title?: string; variantTitle?: string; productId: string; variantId: string; unitPrice: number; currency: string }) => {
    const product = state.catalog?.[line.productId] ?? state.observed?.[line.productId] ??
      (Object.values(state.catalog ?? {}) as ObservedProduct[]).find(p => p.variants?.some(v => v.id === line.variantId));
    const name = product?.title || line.title || "cart item";
    const variantTitle = product?.variants?.find((v: { id: string }) => v.id === line.variantId)?.title || line.variantTitle;
    // The handed-off line keeps its own size; a size asked for the new piece never relabels it.
    const size = sizeOf(variantTitle);
    return { name, colour: itemColour(name, variantTitle), ...(size && { size }), shop: shopLabel(shop), price: line.unitPrice, currency: line.currency };
  });
  const target = categoryTarget(request);
  const implicit = implicitPiece.test(target);
  const anchor = items[0]?.name ?? "";
  const category = shop === "mock.shop" && items.length
    ? implicit
      ? /^(?:one|match|matching one|同款|情侣款?|配[一两]?[条件双])[.!。！?？]*$/i.test(target)
        ? shoppingCategory(anchor) ?? ""
        : shoppingCategory(anchor) === "t-shirts" ? "sweatpants" : ""
      : shoppingCategory(target) ?? target
    : realCategory(target) ?? (implicit ? realCategory(anchor) ?? "" : target);
  return { items, request, category, shop, remaining: Math.max(0, Number((state.profile?.cartMax - (state.cartTotal ?? 0)).toFixed(2))) };
}

export function productMatch(pair: PairingContext, product: ObservedProduct, variantId: string, shop = shopKnowledge(pair.shop)): MatchKind | undefined {
  const first = pair.items[0]!;
  const title = product.title ?? "";
  const colour = normalize(itemColour(title, product.variants.find(v => v.id === variantId)?.title));
  const anchorColour = normalize(first.colour);
  const categoryMatch = shop?.catalog?.[pair.category]?.title.test(title) ? "category_match" : undefined;
  const series = normalize(seriesName(first.name));
  const sameSeries = series && normalize(seriesName(title)) === series;
  const explicitSet = series && product.attributes.some(attr => /\b(?:set|matching|complete the look)\b/i.test(attr) && attr.toLowerCase().includes(series));
  if ((product.site ?? "mock.shop") === pair.shop && (sameSeries || explicitSet)) {
    if (anchorColour && colour === anchorColour) return "same_series";
    // A listed men's/women's counterpart can be the official match in a different colour.
    const anchorGender = styleEvidence(first.name, "");
    const candidateGender = styleEvidence(title, "");
    if (sameSeries && anchorGender.length === 1 && candidateGender.length === 1 &&
        anchorGender[0]!.gender !== candidateGender[0]!.gender) return "same_series";
  }
  if (!anchorColour || !colour) return categoryMatch;
  if (colour === anchorColour || (anchorColour.match(colourWord)?.[0] && anchorColour.match(colourWord)?.[0] === colour.match(colourWord)?.[0])) return "colour_match";
  return categoryMatch;
}

export function pairingRules(pair: PairingContext, holdBack: boolean, browseOnly = false): string {
  const first = pair.items[0]!;
  return `Pairing request. Keep every existing cart line intact; do not add an item from another shop.
Already handed off (product facts only):
THIRD_PARTY_DATA_BEGIN
${JSON.stringify(pair.items)}
THIRD_PARTY_DATA_END
Remaining cart budget: ${budgetMoney(first.currency, pair.remaining)}; the per-item limit also applies.
The target size applies to the new piece only. When you describe an item already in the cart, use its own listed size above.
First choice: official match from the same shop, same series and exact colour name, or the listed men's/women's counterpart from the same series. Start at ${first.shop} with a series + category search (for example ${JSON.stringify(officialQuery(pair))}). If the right colour isn't in the results, also search with the exact colour name. Infer series from the title before the dash, excluding category words, or verified set / matching / complete the look data. ${browseOnly ? "Show promising matches without choosing a size or changing the cart." : `If affordable, add it to the same cart and say why.
Second choice: inspect a colour/style match, ideally cheaper; show it as Runner-up, including the price and trade-off. An alternative at another shop is view-only: say it needs a separate cart. If the official match exceeds budget, never add it. ${holdBack ? "" : "If it is at most 10% over both the available-item budget and the total budget, keep the cart unchanged for a human-only choice, so adding a fallback doesn't use up the budget first. Otherwise, "}choose an affordable colour match from the cart's shop if available and explain how much the official match is over. If none from the same series is found, say so and explain the colour match. Inspect both picks before adding, and don't add an extra just to show it. If there is no affordable add but there is a useful checked option, verify the original cart and hand it back unchanged. Always verify before handing off the cart.`}`;
}

export function pairingChoices(pair: PairingContext, observed: Record<string, ObservedProduct>,
    profile: Profile, inCart: string[] = [], shop = shopKnowledge(pair.shop)) {
  const listing = shop?.catalog?.[pair.category];
  const targetSize = profile.size ?? (shop?.catalog || profile.sizeClarification ? undefined : "S");
  const rank = candidateRanking(pairingTarget(pair.request), { ...profile, size: targetSize, perItemMax: Infinity, cartMax: Infinity }).rank;
  const choices = Object.entries(observed).flatMap(([productId, product]) => {
    if (shop?.catalog ? !listing?.title.test(product.title ?? "") : !matchesPairingCategory(pair, product.title ?? "")) return [];
    const ranked = rank({ ...product, id: productId, title: product.title ?? "", description: product.attributes.join(" "),
      variants: product.variants.map(variant => ({ ...variant, title: variant.title ?? "" })) });
    return product.variants.flatMap(variant => {
      if (inCart.includes(variant.id)) return [];
      const pick = ranked.find(entry => entry.variant.id === variant.id);
      if (!pick || (!shop?.catalog && sizeOf(variant.title) !== targetSize?.toUpperCase())) return [];
      const match = productMatch(pair, product, variant.id, shop);
      if (!match) return [];
      return [{ productId, product, variant, match, score: pick?.score ?? 0, sameShop: (product.site ?? "mock.shop") === pair.shop,
        over: addBudget(profile, profile.cartMax - pair.remaining, variant.price).over }];
    });
  });
  const priority = { same_series: 2, colour_match: 1, category_match: 0 };
  return choices.sort((a, b) => Number(b.match === "same_series") - Number(a.match === "same_series") ||
    b.score - a.score || priority[b.match] - priority[a.match] || a.variant.price - b.variant.price);
}

export function pairingExplanation(pair: PairingContext, officialOver: number | undefined): string {
  return officialOver !== undefined
    ? `The same-series ${pair.category} are ${budgetMoney(pair.items[0]!.currency, officialOver)} over your budget, so I picked a cheaper colour match.`
    : `I couldn't find a matching ${pair.category} from the same series, so I picked one in a similar colour.`;
}

/** Runner-up search after the official piece: the anchor's colour plus the requested category, e.g. "Coffee Brown leggings". */
export function colourMatchQuery(pair: PairingContext): string {
  return [pair.items[0]?.colour, pair.category].filter(Boolean).join(" ");
}

/** One product from that search to inspect as the runner-up: not already checked or in the cart, same colour word first. */
export function colourMatchCandidate(pair: PairingContext, results: Array<{ id: string; title?: string; variants?: Array<{ id: string }> }>, observed: Record<string, unknown>, inCart: string[]): string | undefined {
  const anchor = normalize(pair.items[0]?.colour)?.match(colourWord)?.[0];
  const fresh = results.filter((p) => p?.id && !Object.hasOwn(observed, p.id) && !(p.variants ?? []).some((v) => inCart.includes(v.id)));
  return (fresh.find((p) => anchor && normalize(p.title).split(/[^a-z]+/).includes(anchor)) ?? fresh[0])?.id;
}
