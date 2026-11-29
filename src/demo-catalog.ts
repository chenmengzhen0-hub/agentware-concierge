import { categoriesFor } from "./knowledge/categories.ts";

// Match product titles locally: mock.shop returns the same catalog for every query.
export const DEMO_CATALOG = {
  "t-shirts": { query: "t-shirt", title: /\b(?:t-?shirts?|workout shirts?)\b/i },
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

export type DemoCategory = keyof typeof DEMO_CATALOG;
export const demoUsesNumericSizes = (category: string | undefined) => category === "sneakers" || category === "slides";
const known: Record<string, string> = {
  "sports-bra": "sports bras", leggings: "leggings", "training-tee": "t-shirts",
  "cotton-tee": "t-shirts", shorts: "shorts", hoodie: "hoodies", socks: "socks",
  "rain-jacket": "jackets", "rain-boots": "boots", trainers: "sneakers",
};
const unsupported = [
  [/\b(?:jeans|denim pants)\b|牛仔裤/i, "jeans"],
  [/\b(?:cardigans?|blazers?)\b|开衫|西装/i, "cardigans or blazers"],
  [/\b(?:boots?|wellies|wellingtons?)\b|靴|雨鞋/i, "boots"],
  [/\b(?:bras?|bralettes?)\b|胸罩/i, "sports bras"],
  [/\b(?:skirts?|dresses?)\b|裙/i, "skirts or dresses"],
  [/\b(?:tank tops?|vests?)\b|背心/i, "tank tops"],
  [/\b(?:underwear|briefs|panties)\b|内裤/i, "underwear"],
] as const;

export function demoCategory(task: string): string | undefined {
  const missing = unsupported.find(([pattern]) => pattern.test(task))?.[1];
  if (missing) return missing;
  if (/\b(?:hoodies?|half[- ]zip)\b|连帽|帽衫/i.test(task)) return "hoodies";
  if (/\b(?:crewnecks?|sweatshirts?|sweaters?|jumpers?)\b|圆领卫衣|毛衣|针织衫/i.test(task)) return "sweatshirts";
  if (/\b(?:puffers?|coats?|jackets?)\b|羽绒服|棉服|大衣|风衣/i.test(task)) return "jackets";
  if (/\b(?:sneakers?|runners?|trainers?|shoes?)\b|运动鞋|跑鞋|球鞋/i.test(task) &&
      !/\b(?:slides?|sandals?|slippers?)\b|拖鞋|凉鞋/i.test(task)) return "sneakers";
  if (/\b(?:hats?|caps?|beanies?)\b|帽子|针织帽|毛线帽/i.test(task)) return "hats";
  if (/\b(?:bags?|backpacks?|frontpacks?)\b|背包|手提包|挎包/i.test(task)) return "bags";
  if (/\b(?:sunglasses|sunnies)\b|太阳镜|墨镜/i.test(task)) return "sunglasses";
  // "Cotton" or "quick-dry" alone is a preference, not a product category.
  const hits = categoriesFor(task.replace(/纯棉|quick[- ]?dry|速干/gi, "").replace(/\b(t-?shirts|tees)\b/gi, word => word.slice(0, -1)));
  const category = hits[0]?.id;
  if (category === "leggings" && /运动裤/.test(task) && !/leggings?|yoga pants?|紧身裤|瑜伽裤|打底裤/i.test(task)) return "sweatpants";
  if (category) return known[category];
  if (/\b(?:sweatpants|joggers?|trousers|pants)\b|裤子|长裤/i.test(task)) return "sweatpants";
  if (/\b(?:slides?|sandals?|slippers?)\b|拖鞋|凉鞋/i.test(task)) return "slides";
  if (/\b(?:tops?|shirts?)\b|上衣|短袖/i.test(task)) return "t-shirts";
}

export function demoListing(category: string) {
  return Object.hasOwn(DEMO_CATALOG, category) ? DEMO_CATALOG[category as DemoCategory] : undefined;
}

export function demoUnavailable(category: string): string {
  return `The Demo shop doesn't sell ${category}. It has: ${Object.keys(DEMO_CATALOG).join(", ")}. Try one of those, or add a model key for real shops.`;
}
