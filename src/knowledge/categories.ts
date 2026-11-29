/**
 * A small built-in sense of what each kind of product is, so the concierge can tell a real hard line
 * (size, budget, a colour or material she plainly refuses) from a preference that has to bend to what the
 * product is. Only the entries the task mentions are put into the prompt; anything else is left to the
 * model's own judgment. This is an anchor, not an allowlist.
 */
export interface CategoryKnowledge {
  id: string;
  /** Words in her task (English or Chinese) that point to this category. */
  match: RegExp;
  purpose: string;
  materials: string;
  /** Preferences that fight the category's nature, and the sentence to tell her when one is downgraded. */
  conflicts: Array<{ preference: string; why: string; say: string }>;
  /** What stays a hard line, and how her soft words translate into properties a shop page actually shows. */
  hardVsSoft: string;
  sizing?: string;
}

export const CATEGORIES: CategoryKnowledge[] = [
  {
    id: "sports-bra", match: /sports? bra|运动(文胸|内衣|bra)|文胸|内衣/i,
    purpose: "Holds the bust still during exercise; support level must match the activity.",
    materials: "Nylon or polyester with elastane: stretch and recovery give support, and the fibres wick sweat. Cotton-rich bras exist for low-impact wear but hold sweat.",
    conflicts: [{ preference: "avoid synthetics", why: "support and sweat-wicking come from nylon/polyester + elastane", say: "Sports bras get their support from stretch synthetics, so I picked the softest-feeling one instead of skipping them." }],
    hardVsSoft: "Hard: size, budget, a colour she refuses. Soft: '舒适' = soft-touch, no underwire, wide underband, removable padding; '拍照不尴尬' = non-see-through, padding, no visible seams.",
    sizing: "Check support level (low/medium/high) against the activity; small-bust buyers often prefer light-medium support with removable pads.",
  },
  {
    id: "leggings", match: /leggings?|yoga pants?|紧身裤|瑜伽裤|运动裤|打底裤/i,
    purpose: "Moves with the body for training; must stay opaque when squatting and not roll down.",
    materials: "Nylon or polyester with 15–25% elastane for stretch and opacity; cotton leggings go baggy and see-through when stretched.",
    conflicts: [{ preference: "avoid synthetics", why: "opacity and stretch come from nylon/polyester + elastane", say: "Leggings stay squat-proof thanks to stretch synthetics, so I chose a soft brushed nylon pair rather than skip them." }],
    hardVsSoft: "Hard: size, budget, leg length if she states it. Soft: '舒适' = high-waisted, no front seam, soft waistband; '拍照不尴尬' = squat-proof, non-see-through, no front seam, sweat doesn't show (darker or patterned).",
    sizing: "Leg length matters: 7/8 or petite for shorter legs (about 160 cm and under).",
  },
  {
    id: "training-tee", match: /quick[- ]?dry|training (tee|t-?shirt|top)|sports? (tee|t-?shirt|top)|速干|运动t恤|运动上衣/i,
    purpose: "A top for sweating in: dries fast and doesn't cling when wet.",
    materials: "Polyester or nylon (sometimes with elastane) because they don't absorb water; that is what 'quick-dry' means.",
    conflicts: [{ preference: "avoid synthetics", why: "quick-dry is a property of synthetic fibres", say: "Quick-dry tops are synthetic by nature, so I picked the softest polyester blend instead of skipping them." }],
    hardVsSoft: "Hard: size, budget. Soft: '舒适' = relaxed fit, soft-touch, flat seams; '拍照不尴尬' = not sheer, sweat-wicking, not skin-tight.",
  },
  {
    id: "cotton-tee", match: /cotton t-?shirt|cotton tee|\bt-?shirt\b|\btee\b|纯棉|棉t|t恤/i,
    purpose: "Everyday top for comfort, not hard training.",
    materials: "Cotton for softness and breathability; it absorbs sweat and dries slowly.",
    conflicts: [{ preference: "quick-dry", why: "cotton holds water", say: "Cotton tees feel soft but dry slowly, so for heavy sweating a training tee would suit you better." }],
    hardVsSoft: "Hard: size, budget, a colour she refuses. Soft: '舒适' = soft cotton, no scratchy label; '拍照不尴尬' = not sheer (heavier weight), not clingy.",
  },
  {
    id: "shorts", match: /shorts|短裤/i,
    purpose: "Training or warm-weather bottoms; must not ride up or be see-through.",
    materials: "Polyester/nylon for running and gym; cotton or French terry for lounge.",
    conflicts: [{ preference: "avoid synthetics", why: "running shorts rely on light synthetics", say: "Running shorts are made of light synthetics, so I picked a soft cotton-feel pair where I could." }],
    hardVsSoft: "Hard: size, budget. Soft: '拍照不尴尬' = built-in liner or longer inseam, not sheer.",
    sizing: "Inseam length decides how much they ride up.",
  },
  {
    id: "hoodie", match: /hoodie|sweatshirt|卫衣|连帽/i,
    purpose: "Warm layer for before/after training or everyday wear.",
    materials: "Cotton or cotton-polyester fleece; brushed inside for warmth.",
    conflicts: [{ preference: "lightweight and warm", why: "warmth comes from fleece thickness", say: "Warm hoodies are fleece-lined, so I picked a mid-weight one as the balance." }],
    hardVsSoft: "Hard: size, budget. Soft: '舒适' = brushed back, relaxed fit.",
  },
  {
    id: "socks", match: /socks?|袜/i,
    purpose: "Cushioning and sweat control; length matters to her intent.",
    materials: "Cotton blends with some polyester/nylon and elastane so they keep shape and stay up.",
    conflicts: [
      { preference: "100% cotton", why: "socks need elastane or nylon to stay up and keep shape", say: "Socks need a little stretch to stay up, so the closest is a high-cotton blend." },
      { preference: "knee-high when the shop only has crew", why: "length is a fact of the product", say: "These shops' longest socks are crew height, so I picked the closest instead of knee-high." },
    ],
    hardVsSoft: "Hard: size, budget, and length if she says it (no-show / ankle / crew / knee-high are different products). Soft: '舒适' = cushioned sole, no tight cuff.",
  },
  {
    id: "rain-jacket", match: /rain (jacket|shell|coat)|waterproof jacket|jacket|雨衣|冲锋衣|夹克|外套/i,
    purpose: "Keeps rain out while letting some sweat vapour escape.",
    materials: "Nylon or polyester shells with a waterproof membrane or coating; natural fibres are not waterproof.",
    conflicts: [{ preference: "avoid synthetics", why: "waterproofing needs a synthetic shell", say: "Rain jackets need a synthetic waterproof shell, so I chose a breathable one rather than skip it." }],
    hardVsSoft: "Hard: size, budget, 'waterproof' if she needs rain protection. Soft: breathable, packable, light colour.",
  },
  {
    id: "rain-boots", match: /rain ?boots?|wellies|wellingtons?|雨鞋|雨靴/i,
    purpose: "Keeps feet dry in water and mud.",
    materials: "Rubber or PVC; that is what makes them waterproof.",
    conflicts: [
      { preference: "breathable", why: "a waterproof boot cannot breathe like a trainer", say: "Rain boots have to be waterproof, so they can't really breathe — I picked one with a moisture-wicking lining instead." },
      { preference: "no rubber/PVC", why: "waterproofing comes from rubber or PVC", say: "Rain boots are rubber or PVC by nature, so I picked natural rubber over PVC." },
    ],
    hardVsSoft: "Hard: size, budget, waterproof. Soft: lining, height, colour.",
  },
  {
    id: "trainers", match: /trainers?|sneakers?|running shoes?|运动鞋|跑鞋/i,
    purpose: "Cushioned shoes for walking, running or the gym.",
    materials: "Synthetic mesh and foam for breathability and cushioning; leather is less breathable.",
    conflicts: [{ preference: "waterproof and breathable", why: "mesh breathes because it lets water through", say: "Breathable mesh trainers can't be fully waterproof, so I picked one with a water-resistant upper." }],
    hardVsSoft: "Hard: size, budget. Soft: cushioning, weight, colour.",
  },
];

/** The entries her task points to (a set can point to two). */
export function categoriesFor(task: string | undefined): CategoryKnowledge[] {
  if (!task) return [];
  const hits = CATEGORIES.filter((c) => c.match.test(task));
  // A generic "tee" also matches cotton-tee; prefer the training tee when the task is about sport.
  const sporty = hits.some((c) => c.id === "training-tee");
  return hits.filter((c) => !(sporty && c.id === "cotton-tee"));
}

export function categoryNotes(task: string | undefined): string {
  const hits = categoriesFor(task);
  if (!hits.length) return "";
  return `Product knowledge for this task (an anchor for your judgment, not a list of allowed products):\n${hits.map((c) => [
    `- ${c.id}: ${c.purpose}`,
    `  Materials: ${c.materials}`,
    ...c.conflicts.map((x) => `  If she asks for "${x.preference}": ${x.why}. Downgrade it and say: "${x.say}"`),
    `  ${c.hardVsSoft}`,
    ...(c.sizing ? [`  Sizing: ${c.sizing}`] : []),
  ].join("\n")).join("\n")}`;
}

export const usesNumericSizes = (category: string | undefined) => category === "sneakers" || category === "slides";
export const isSizeFree = (category: string | undefined) => category === "hats" || category === "bags" || category === "sunglasses";
export function isDifferentAccessoryCategory(category: string | undefined, title: string | undefined): boolean {
  const listed = isSizeFree(category) && title ? shoppingCategory(title) : undefined;
  return Boolean(listed && listed !== category);
}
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

export function shoppingCategory(task: string): string | undefined {
  const missing = unsupported.find(([pattern]) => pattern.test(task))?.[1];
  if (missing) return missing;
  if (/\b(?:hoodies?|half[- ]zip)\b|连帽|帽衫/i.test(task)) return "hoodies";
  if (/\b(?:crewnecks?|sweatshirts?|sweaters?|jumpers?)\b|圆领卫衣|毛衣|针织衫/i.test(task)) return "sweatshirts";
  if (/\b(?:puffers?|coats?|jackets?)\b|羽绒服|棉服|大衣|风衣/i.test(task)) return "jackets";
  if (/\b(?:sneakers?|runners?|trainers?|shoes?)\b|运动鞋|跑鞋|球鞋|买鞋/i.test(task) &&
      !/\b(?:slides?|sandals?|slippers?)\b|拖鞋|凉鞋/i.test(task)) return "sneakers";
  if (/\b(?:hats?|caps?|beanies?)\b|帽子|针织帽|毛线帽|棒球帽|鸭舌帽/i.test(task)) return "hats";
  if (/\b(?:bags?|backpacks?|frontpacks?|totes?)\b|包包|背包|手提包|挎包|[个只款]\s*包(?!装)|^\s*包\s*$/i.test(task)) return "bags";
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
