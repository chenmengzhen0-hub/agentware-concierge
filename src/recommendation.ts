/**
 * Recommendation-card data, computed purely from the reasons the planner wrote and the product
 * data the Gate already trusts. The numbers (review counts, options, ruled-out reasons) are all
 * derived here — the model never estimates them.
 */

import { candidateVerdict, type ObservedProduct } from "./gate.ts";
import { summariseReviews, type Review, type ReviewSummary } from "./reviews.ts";

export interface NotMetItem { preference: string; reason: string }

export interface CandidateOption {
  productId: string;
  variantId: string;
  price: number;
  currency: string;
  /** One sentence: how this option compares to the chosen one, from observed data only. */
  tradeoff: string;
  reviewSummary: ReviewSummary;
}

export interface RuledOutItem { productId: string; reason: string }

export interface Recommendation {
  whyThisOne: string;
  notMet: NotMetItem[];
  reviewSummary?: ReviewSummary;
  options: CandidateOption[];
  ruledOut: RuledOutItem[];
}

const MARKER = /soft preference (?:not met|unmet)\s*[:：]\s*/gi;

interface Fragment { start: number; end: number; preference: string; reason: string }

/** Locate every "soft preference not met: X (reason)" fragment and parse X and the parenthesised reason. */
function fragments(reason: string): Fragment[] {
  const out: Fragment[] = [];
  for (const match of reason.matchAll(new RegExp(MARKER.source, "gi"))) {
    const start = match.index! + match[0].length;
    const rest = reason.slice(start);
    const open = rest.indexOf("(");
    let preference = "";
    let detail = "";
    let end = start;
    if (open >= 0) {
      preference = rest.slice(0, open);
      const close = rest.indexOf(")", open);
      if (close >= 0) {
        detail = rest.slice(open + 1, close);
        end = start + close + 1;
        let cursor = end;
        if (/[.!?;]/.test(reason[cursor] ?? "")) cursor++;
        while (reason[cursor] === " " || reason[cursor] === ",") cursor++;
        end = cursor;
      } else {
        end = start + rest.length;
      }
    } else {
      const terminator = rest.search(/[.!?;]/);
      preference = terminator >= 0 ? rest.slice(0, terminator) : rest;
      end = terminator >= 0 ? start + terminator + 1 : start + rest.length;
    }
    preference = preference.trim().replace(/[.,;:]+$/, "");
    if (preference) out.push({ start, end, preference, reason: detail.trim() });
  }
  return out;
}

/** Every "soft preference not met: X (reason)" fragment in one reason string. */
export function extractNotMet(reason: string): NotMetItem[] {
  return fragments(reason).map(({ preference, reason: detail }) => ({ preference, reason: detail }));
}

/** The same unmet preference is shown once even when it appears in several steps' reasons. */
export function notMetList(reasons: string[]): NotMetItem[] {
  const seen = new Set<string>();
  const items: NotMetItem[] = [];
  for (const reason of reasons) {
    for (const item of extractNotMet(reason ?? "")) {
      const key = item.preference.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      items.push(item);
    }
  }
  return items;
}

/** Remove the "soft preference not met: …" fragments from a reason, leaving the recommendation itself. */
export function stripSoftNotMet(reason: string): string {
  let out = reason;
  for (const fragment of [...fragments(reason)].reverse()) {
    out = out.slice(0, fragment.start) + out.slice(fragment.end);
  }
  return out.replace(/\s{2,}/g, " ").replace(/,\s*,/g, ",").replace(/^\s*[,.;]\s*/, "").trim();
}

/** The first sentence (or the whole text when there is no sentence break). */
export function firstSentence(text: string): string {
  const cleaned = text.trim();
  const match = cleaned.match(/^.*?[.!?](?=\s|$)/);
  return match ? match[0].trim() : cleaned;
}

/** "Why this one" is one sentence of the add_cart reason, without the unmet-preference fragments. */
export function whyThisOne(reason: string): string {
  return firstSentence(stripSoftNotMet(reason ?? ""));
}

const COLOUR_WORDS = ["green", "olive", "ocean", "purple", "red", "white", "black", "blue", "grey", "gray", "pink", "beige", "cream", "navy", "teal", "brown", "yellow", "orange", "ivory"];

function colourFromTitle(title: string): string | undefined {
  const lower = title.toLowerCase();
  return COLOUR_WORDS.find((colour) => new RegExp(`(^|[^a-z])${colour}($|[^a-z])`).test(lower));
}

function tradeoff(optionPrice: number, chosenPrice: number, currency: string): string {
  const diff = optionPrice - chosenPrice;
  if (Math.abs(diff) < 0.005) return `Same price as your pick (${currency} ${optionPrice.toFixed(2)}).`;
  return diff < 0
    ? `${currency} ${Math.abs(diff).toFixed(2)} less than your pick.`
    : `${currency} ${diff.toFixed(2)} more than your pick.`;
}

export interface RecommendationInput {
  chosenProductId: string;
  chosenVariantId: string;
  addCartReason?: string;
  handoffReason?: string;
  observed: Record<string, ObservedProduct>;
  reviews: Record<string, Review[]>;
  profile: { required: string[]; avoided: string[]; currency: string; perItemMax: number; heightCm?: number; usualSize?: string };
  demoData?: boolean;
}

/**
 * Build the recommendation card: the one-line "why", the deduplicated unmet-preference list,
 * up to two switchable options (inspected + passed every hard constraint) and the ruled-out list.
 */
export function buildRecommendation(input: RecommendationInput): Recommendation {
  const why = whyThisOne(input.addCartReason ?? "");
  const notMet = notMetList([input.addCartReason ?? "", input.handoffReason ?? ""]);

  const chosen = input.observed[input.chosenProductId];
  const chosenVariant = chosen?.variants.find((variant) => variant.id === input.chosenVariantId);
  const chosenPrice = chosenVariant?.price ?? 0;
  const wantedColour = chosenVariant?.title ? colourFromTitle(chosenVariant.title) : undefined;

  const person = { heightCm: input.profile.heightCm, usualSize: input.profile.usualSize, wantedColour };
  const reviewSummary = summariseReviews(input.reviews[input.chosenProductId], person, { demoData: input.demoData });

  const options: CandidateOption[] = [];
  const ruledOut: RuledOutItem[] = [];
  for (const [productId, product] of Object.entries(input.observed)) {
    if (productId === input.chosenProductId) continue;
    const verdict = candidateVerdict(product, input.profile);
    if (verdict.pass) {
      if (options.length >= 2) continue;
      options.push({
        productId,
        variantId: verdict.variant.id,
        price: verdict.variant.price,
        currency: verdict.variant.currency,
        tradeoff: tradeoff(verdict.variant.price, chosenPrice, input.profile.currency),
        reviewSummary: summariseReviews(input.reviews[productId], person, { demoData: input.demoData }),
      });
    } else {
      ruledOut.push({ productId, reason: verdict.reason });
    }
  }

  return { whyThisOne: why, notMet, reviewSummary, options, ruledOut };
}
