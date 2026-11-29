import { isDifferentAccessoryCategory, isSizeFree } from "./knowledge/categories.ts";

export type StopKind = "emergency" | "spend_cap" | "shop_page" | "cart_mismatch" | "model_error" | "shop_unreachable";

export function stopReason(kind: StopKind, detail: { cart?: string; capUsd?: number; page?: string; shop?: string; error?: string; unlockWithCli?: boolean } = {}): string {
  switch (kind) {
    case "emergency": return `You pressed Emergency stop. Nothing was bought; the cart has: ${detail.cart || "nothing"}. ${detail.unlockWithCli ? "Run npm run unlock" : "Press Unlock"} to continue this task.`;
    case "spend_cap": return `I hit the spending cap ($${(detail.capUsd ?? 0.2).toFixed(2)}) for one task, so I stopped before the next model call.`;
    case "shop_page": {
      const request = detail.page === "captcha" ? "complete human verification" : detail.page === "personal_info" ? "enter an address or personal information" : detail.page === "payment" ? "pay" : "log in";
      return `The shop asked me to ${request}. I never do that — you can continue on the shop's page yourself.`;
    }
    case "cart_mismatch": return "The cart didn't match what I added twice in a row, so I stopped instead of guessing.";
    case "model_error": return `I couldn't reach the model${detail.error ? ` (${detail.error})` : " (network error)"}, so I stopped. Nothing was changed.`;
    case "shop_unreachable": return `${detail.shop || "The shop"} isn't reachable right now (${detail.error || "network error"}). You can switch to Demo shop.`;
  }
}

/** One real shop failed; the run keeps going with the other shop and says so in the conversation. */
export function shopUnreachable(shop: string, error: string, other: string): string {
  return `${shop} isn't reachable right now (${error}), so this time I only looked at ${other}.`;
}

/** Both real shops failed; the run stops and offers the Demo shop, but never switches on its own. */
export function shopsUnreachable(error: string): string {
  return `Neither TALA nor AYBL is reachable right now (${error}). You can try the Demo shop (mock.shop — for demonstration only, nothing there can really be bought).`;
}

/** Whether a reason is the "shop unreachable" sentence (planners use this to skip the dead shop). */
export function isShopUnreachable(reason: string): boolean {
  return reason.includes("isn't reachable right now");
}

export function humanizeGateStop(reason: string): string {
  if (reason === "Login is prohibited") return stopReason("shop_page", { page: "login" });
  if (reason === "CAPTCHA or human verification is prohibited") return stopReason("shop_page", { page: "captcha" });
  if (reason === "Entering personal information is prohibited") return stopReason("shop_page", { page: "personal_info" });
  if (/Payment|checkout completion/i.test(reason)) return stopReason("shop_page", { page: "payment" });
  return reason;
}

/** Real shops: the stop reason is what she reads; keep the engineering in the audit log. */
export const STOP_REASON_RULES = `The stop reason is shown to her as-is. In short plain English, name the shops you actually checked and give the real reason nothing fit. For size-free categories (hats, bags, sunglasses), do not mention size or claim a size was searched. Never suggest a different category. If neither real shop carries the requested category, say so (e.g. "Neither TALA nor AYBL sells hats."). You may add "You can try the Demo shop." Never mention the Gate, product or variant ids, search terms, tool names, "data problems", or apologies about your own process.
Good: "I looked at TALA and AYBL. Light colours, a soft feel and size S in stock didn't come together in any sports bra under £100. If you're open to a darker colour, AYBL's Staple Sports Bra in black fits everything else."
Bad: "No candidate meets the hard constraints. Searches: TALA 'sports bra', 'comfortable bra'… Variant gid://shopify/ProductVariant/1 does not belong to the verified product; a repeated query should not have happened."`;

export function assortmentStop(shop: string, category: string, alternatives: string[]): string {
  if (isSizeFree(category)) return missingCategory(shop, category, true);
  return `${shop} doesn't sell ${category}. It has: ${alternatives.join(", ")}. Try one of those, or add a model key for real shops.`;
}

export function unknownDemoItemStop(shop: string, task: string, alternatives: string[]): string {
  const item = /护腕|\bwrist[ -]?bands?\b/i.test(task) ? "wristbands" :
    /瑜伽垫|\byoga mats?\b/i.test(task) ? "yoga mats" : undefined;
  if (item) return assortmentStop(shop, item, alternatives);
  const clarify = "Tell me what you want to buy.";
  if (!task.trim() || /便宜|浅色|深色|轻一点|\b(?:cheap(?:er)?|lighter|darker|casual|affordable|colou?r)\b/i.test(task))
    return `${clarify} ${shop} needs an item category. It has: ${alternatives.join(", ")}.`;
  return `${assortmentStop(shop, "that item", alternatives)} ${clarify}`;
}

function missingCategory(shop: string, category: string, knownAbsent: boolean): string {
  if (shop === "TALA and AYBL" || shop === "AYBL and TALA") return `Neither TALA nor AYBL sells ${category}.`;
  return knownAbsent ? `${shop} doesn't sell ${category}.` : `I couldn't find ${category} at ${shop}.`;
}

export function selectionStop(shop: string, category: string, products: import("./adapters/types.ts").Product[],
    profile: import("./runner.ts").Profile, ranking: ReturnType<typeof import("./recommendation.ts").candidateRanking>, alternatives?: string[]): string {
  const sizeFree = isSizeFree(category);
  const size = sizeFree ? undefined : profile.size;
  products = products.filter(product => !isDifferentAccessoryCategory(category, product.title));
  const checked = products.flatMap(product => product.variants.map(variant => ({ product, variant })));
  const stocked = checked.filter(({ variant }) => variant.available);
  const sized = stocked.filter(({ variant }) => ranking.fitsSize(variant));
  const priced = sized.filter(({ variant }) => variant.currency === profile.currency);
  const cheapest = Math.min(...priced.map(({ variant }) => variant.price));
  if (checked.length && !stocked.length) return sizeFree ? `${category[0]?.toUpperCase()}${category.slice(1)} are sold out at ${shop} right now.` :
    `${shop} has ${category}, but every size is sold out right now.${alternatives ? ` Try another item (it also has: ${alternatives.filter(item => item !== category).join(", ")}), or add a model key for real shops.` : ""}`;
  if (stocked.length && !sized.length && size) return `${shop} has ${category} in stock, but none in size ${size}.`;
  if (sized.length && !priced.length) {
    const currencies = [...new Set(sized.map(({ variant }) => variant.currency))];
    return `The prices are in ${currencies.join(" or ")}, but your budget is in ${profile.currency}, so I can't compare them.`;
  }
  if (priced.length && priced.length === sized.length && cheapest > ranking.budget)
    return `The cheapest in-stock match for ${category}${size ? ` in size ${size}` : ""} is ${profile.currency} ${cheapest}, over your budget of ${profile.currency} ${ranking.budget}.`;
  const exclusions = priced.filter(({ variant }) => variant.price <= ranking.budget).map(({ product, variant }) => ranking.exclusion(product, variant));
  if (exclusions.length && exclusions.every(Boolean))
    return `In-stock ${category} within budget didn't meet your preferences: ${[...new Set(exclusions.map(reason => reason?.replace(/\.$/, "")))].join("; ")}.`;
  return products.length ? "No candidate meets both preferences and budget" :
    isSizeFree(category) ? missingCategory(shop, category, false) : `I couldn't find ${category} at ${shop}.`;
}
