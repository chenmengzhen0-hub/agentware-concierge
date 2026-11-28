import type { ObservedProduct } from "./gate.ts";

/**
 * Concierge notes are computed purely from the data the Gate already trusts (the adapter's
 * observed product data) plus the person's own "about" notes. Nothing here reaches a shop and
 * nothing is invented: when the shop's data does not say how to wash an item, we say so.
 */

export interface CartItemRef { productId: string; variantId?: string }

export interface CareNote {
  productId: string;
  found: boolean;
  /** The quoted care text, or the exact "no care instructions" message. Never paraphrased. */
  excerpt: string;
  /** Present only when the care instructions clash with one of the person's own notes. */
  conflict?: string;
}

export interface PairNote {
  productIds: [string, string];
  note: string;
}

export interface ConciergeNotes {
  care: CareNote[];
  pairs: PairNote[];
}

export const NO_CARE_INSTRUCTIONS = "No care instructions in the shop's data";

const CARE_KEYWORDS = [
  "machine wash", "machine-wash", "machine washable", "washable",
  "hand wash", "hand-wash", "handwash", "hand wash only",
  "dry clean", "dry-clean", "dryclean", "dry clean only",
  "tumble dry", "tumble-dry", "line dry", "line-dry", "lay flat", "lay-flat",
  "do not bleach", "do not tumble", "do not iron", "do not wring",
  "wash cold", "cold wash", "cold water", "wash warm", "warm wash",
  "iron", "bleach", "wash", "washing",
];

/** Find the sentence(s) in the observed attributes that carry washing/care instructions. */
export function findCareExcerpt(attributes: string[]): string | null {
  for (const attr of attributes) {
    const text = String(attr).trim();
    if (!text) continue;
    const lower = text.toLowerCase();
    if (!CARE_KEYWORDS.some((keyword) => lower.includes(keyword))) continue;
    const sentences = text.split(/(?<=[.;!?])\s+/).filter((sentence) => sentence.trim());
    const hits = sentences.filter((sentence) => CARE_KEYWORDS.some((keyword) => sentence.toLowerCase().includes(keyword)));
    return (hits.length ? hits.join(" ") : text).trim();
  }
  return null;
}

/** A care excerpt clashes with the about notes when, for example, she never hand-washes but the item must be hand washed. */
export function careConflicts(excerpt: string, about: string[]): string[] {
  const conflicts: string[] = [];
  const text = excerpt.toLowerCase();
  if (/\bhand[- ]?wash/.test(text) && about.some((note) => /never hand[- ]?wash|no hand[- ]?wash|don'?t hand[- ]?wash/i.test(note))) {
    conflicts.push("She said she never hand-washes anything, but the shop's care instructions call for hand washing.");
  }
  if (/dry[- ]?clean only/.test(text) && about.some((note) => /never dry[- ]?clean|no dry[- ]?clean|don'?t dry[- ]?clean/i.test(note))) {
    conflicts.push("She said she never dry-cleans, but the shop's care instructions say dry clean only.");
  }
  return conflicts;
}

function careNote(product: ObservedProduct | undefined, productId: string, about: string[]): CareNote {
  if (!product) return { productId, found: false, excerpt: NO_CARE_INSTRUCTIONS };
  const excerpt = findCareExcerpt(product.attributes);
  if (!excerpt) return { productId, found: false, excerpt: NO_CARE_INSTRUCTIONS };
  const conflicts = careConflicts(excerpt, about);
  return { productId, found: true, excerpt, ...(conflicts.length ? { conflict: conflicts.join(" ") } : {}) };
}

type WashCategory = "hand" | "dry-clean" | "cold" | "warm-hot" | "machine" | "unknown";

function washCategory(excerpt: string | null): WashCategory {
  if (!excerpt) return "unknown";
  const text = excerpt.toLowerCase();
  if (/\bhand[- ]?wash/.test(text)) return "hand";
  if (/dry[- ]?clean/.test(text)) return "dry-clean";
  if (/cold|30\s?°?\s?c/i.test(text)) return "cold";
  if (/warm|hot|40\s?°?\s?c|60\s?°?\s?c/i.test(text)) return "warm-hot";
  if (/machine wash/.test(text)) return "machine";
  return "unknown";
}

function pairWashNote(a: ObservedProduct | undefined, b: ObservedProduct | undefined): string {
  const careA = a ? findCareExcerpt(a.attributes) : null;
  const careB = b ? findCareExcerpt(b.attributes) : null;
  if (!careA || !careB) {
    return "The shop's data doesn't say how to wash at least one of these, so I can't tell whether they can be washed together.";
  }
  const categoryA = washCategory(careA);
  const categoryB = washCategory(careB);
  if (categoryA === "unknown" || categoryB === "unknown") {
    return "The shop's data doesn't give enough wash detail to judge whether these can be washed together.";
  }
  const gentle = (category: WashCategory) => category === "hand" || category === "dry-clean";
  if (gentle(categoryA) !== gentle(categoryB)) {
    return `Wash these separately: one says "${careA}" and the other says "${careB}".`;
  }
  if ((categoryA === "cold" && categoryB === "warm-hot") || (categoryA === "warm-hot" && categoryB === "cold")) {
    return `Wash these separately: one is a cold wash ("${careA}") and the other is a warm/hot wash ("${careB}").`;
  }
  return `These can be washed together: "${careA}" / "${careB}".`;
}

/** Structured concierge reminders for the verified cart, from observed data and the about notes only. */
export function conciergeNotes(observed: Record<string, ObservedProduct>, cart: CartItemRef[], about: string[]): ConciergeNotes {
  const care = cart.map((item) => careNote(observed[item.productId], item.productId, about));
  const pairs: PairNote[] = [];
  for (let i = 0; i < cart.length; i++) {
    for (let j = i + 1; j < cart.length; j++) {
      const a = observed[cart[i]!.productId];
      const b = observed[cart[j]!.productId];
      pairs.push({ productIds: [cart[i]!.productId, cart[j]!.productId], note: pairWashNote(a, b) });
    }
  }
  return { care, pairs };
}
