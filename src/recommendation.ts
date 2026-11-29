/**
 * Recommendation-card data, computed purely from the reasons the planner wrote and the product
 * data the Gate already trusts. The numbers (review counts, options, ruled-out reasons) are all
 * derived here — the model never estimates them.
 */

import { candidateVerdict, hasTerm, sizeProblem, type ObservedProduct } from "./gate.ts";
import { descriptiveTasteScore, ecoEvidence, styleScore, withoutUnbackedEco } from "./styles.ts";
import { requiredTermVerdict } from "./terms.ts";
import { summariseReviews, type Review, type ReviewSummary } from "./reviews.ts";
import { addBudget, budgetMoney } from "./add-budget.ts";
import { pairingChoices, pairingExplanation, productMatch, type MatchKind, type PairingContext } from "./pairing.ts";
import { styleDenial, styleEvidence, isUnisex } from "./product-gender.ts";
import { isDifferentAccessoryCategory, isSizeFree, shoppingCategory, usesNumericSizes } from "./knowledge/categories.ts";
import { taskTerms, isMaterial, hasColour } from "./preferences.ts";
import type { Product } from "./adapters/types.ts";
import type { Profile } from "./runner.ts";
import type { StyleDirection } from "./styles.ts";

export function candidateRanking(task: string, profile: Profile & { soft?: string[]; styles?: StyleDirection[] }, catalogOrder = false) {
  const category = shoppingCategory(task);
  const numericShoeSize = usesNumericSizes(category) ? profile.size : undefined;
  const budget = Math.min(profile.perItemMax, profile.cartMax);
  type Variant = Product["variants"][number];
  const fitsSize = (variant: Variant) => numericShoeSize
    ? variant.title.split("/")[0]?.trim() === numericShoeSize
    : isSizeFree(category) || !profile.size || !sizeProblem(variant.title, profile.size);
  const terms = taskTerms(task);
  const liked = [...new Set([...terms.liked, ...taskTerms(profile.soft?.join(" ") ?? "").liked])];
  const avoided = terms.avoided;
  const productPreferences = (product: Product) => {
    const wrongCategory = isDifferentAccessoryCategory(category, product.title) ? "the listing is not in the requested category" : undefined;
    const evidence = styleEvidence(product.title, product.description, product.attributes);
    const gender = profile.gender;
    const unisex = isUnisex([product.title, ...product.attributes].join(" "));
    const genderDenial = gender ? styleDenial(gender, evidence, undefined, unisex) : undefined;
    const verdict = candidateVerdict(product, profile);
    const genderScore = gender && evidence.some(item => item.gender === gender && !item.weak) ? 2 : 0;
    const texts = [product.title, product.description, ...product.attributes];
    const style = styleScore(profile.styles ?? [], texts) + descriptiveTasteScore(profile.soft ?? [], texts);
    const variantPreferences = (variant: Variant) => {
      const matches = (term: string) => isMaterial(term)
        ? requiredTermVerdict(product.attributes, term).status === "yes"
        : hasTerm(variant.title, term) || hasTerm(product.title, term) ||
          (!/[/|]/.test(variant.title) && !hasColour(variant.title) && hasTerm(product.description, term));
      const avoidedTerm = avoided.find(term => isMaterial(term)
        ? product.attributes.some(attr => hasTerm(attr, term))
        : matches(term));
      return { avoidedTerm, score: catalogOrder ? 0 : genderScore + liked.filter(matches).length + style };
    };
    return { wrongCategory, genderDenial, verdict, variantPreferences };
  };
  const rank = (product: Product) => {
    const { wrongCategory, genderDenial, verdict, variantPreferences } = productPreferences(product);
    if (wrongCategory || genderDenial || !verdict.pass) return [];
    return product.variants.flatMap(variant => {
      if (!variant.available || variant.currency !== profile.currency || variant.price > budget || !fitsSize(variant)) return [];
      const { avoidedTerm, score } = variantPreferences(variant);
      return avoidedTerm ? [] : [{ variant, score }];
    }).sort((a, b) => b.score - a.score || a.variant.price - b.variant.price);
  };
  return { rank, fitsSize, budget, exclusion(product: Product, variant: Variant) {
    const { wrongCategory, genderDenial, verdict, variantPreferences } = productPreferences(product);
    const term = variantPreferences(variant).avoidedTerm;
    return wrongCategory ?? genderDenial ?? (!verdict.pass ? verdict.reason : term ? `you avoid ${term}` : undefined);
  } };
}

export interface NotMetItem { preference: string; reason: string }

export interface CandidateOption {
  productId: string;
  variantId: string;
  price: number;
  currency: string;
  /** One sentence: how this option compares to the chosen one, from observed data only. */
  tradeoff: string;
  reviewSummary: ReviewSummary;
  match?: MatchKind;
  viewOnly?: boolean;
}

export interface RuledOutItem { productId: string; reason: string }

/** A step-up card may exceed the per-item budget by at most this fraction. */
export const STEP_UP_MAX_OVER = 0.10;

/**
 * One "other way to choose" card. Budget consent is computed from the current cart.
 */
export interface OtherWay {
  kind: "step_up" | "cheaper";
  productId: string;
  /** Adapter-returned display name and store page; absent when the adapter returned none. */
  title?: string;
  productUrl?: string;
  variantId: string;
  price: number;
  currency: string;
  /** One sentence: what changed, e.g. "+CAD 6 → 100% cotton" or "−CAD 8 → last season, 2 fewer colours". */
  delta: string;
  /** Data facts (English short sentences) backing `delta`; at least one. */
  evidence: string[];
  /** price > perItemMax */
  overBudget: boolean;
}

export interface Recommendation {
  chosenProductId?: string;
  chosenVariantId?: string;
  match?: MatchKind;
  pairingNotes?: string[];
  whyThisOne: string;
  notMet: NotMetItem[];
  reviewSummary?: ReviewSummary;
  options: CandidateOption[];
  ruledOut: RuledOutItem[];
  otherWays: OtherWay[];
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
  holdBack?: boolean;
  pairing?: PairingContext;
  cart?: { total: number; max: number; shop: string; inCart: string[] };
}

/**
 * Build the recommendation card: the one-line "why", the deduplicated unmet-preference list,
 * up to two switchable options (inspected + passed every hard constraint) and the ruled-out list.
 */
export function buildRecommendation(input: RecommendationInput): Recommendation {
  const notMet = notMetList([input.addCartReason ?? "", input.handoffReason ?? ""]);

  const chosen = input.observed[input.chosenProductId];
  // No greenwashing on our side: a "why" may call the pick eco only if the store's own text makes that claim.
  const why = withoutUnbackedEco(whyThisOne(input.addCartReason ?? ""), ecoEvidence(chosen?.attributes ?? []));
  const chosenVariant = chosen?.variants.find((variant) => variant.id === input.chosenVariantId);
  const chosenPrice = chosenVariant?.price ?? 0;
  const wantedColour = chosenVariant?.title ? colourFromTitle(chosenVariant.title) : undefined;

  const person = { heightCm: input.profile.heightCm, usualSize: input.profile.usualSize, wantedColour };
  const reviewSummary = summariseReviews(input.reviews[input.chosenProductId], person, { demoData: input.demoData });

  const options: CandidateOption[] = [];
  const ruledOut: RuledOutItem[] = [];
  // These are alternatives to the top pick, not extra items in addition to it.
  const alternativeMax = input.holdBack && input.cart
    ? Math.min(input.profile.perItemMax, Math.max(0, Number((input.cart.max - input.cart.total +
      (input.cart.inCart.includes(input.chosenVariantId) ? chosenPrice : 0)).toFixed(2))))
    : input.profile.perItemMax;
  // A product that only may be the other style (a tall model) is offered last, with the hint on the card.
  const hinted = (product: ObservedProduct) => Number(Boolean(product.genderNote?.startsWith("May be")));
  for (const [productId, product] of Object.entries(input.observed).sort(([, a], [, b]) => hinted(a) - hinted(b))) {
    if (productId === input.chosenProductId) continue;
    const verdict = candidateVerdict(product, { ...input.profile, perItemMax: alternativeMax });
    if (verdict.pass) {
      if (options.length >= 2) continue;
      options.push({
        productId,
        variantId: verdict.variant.id,
        price: verdict.variant.price,
        currency: verdict.variant.currency,
        tradeoff: tradeoff(verdict.variant.price, chosenPrice, input.profile.currency) + (product.genderNote ? ` ${product.genderNote}.` : ""),
        reviewSummary: summariseReviews(input.reviews[productId], person, { demoData: input.demoData }),
      });
    } else if (!input.holdBack || !verdict.reason.includes("per-item budget")) {
      ruledOut.push({ productId, reason: verdict.reason });
    }
  }

  const otherWays = otherWaysToChoose(input, { holdBack: input.holdBack }).map(way => {
    const note = input.observed[way.productId]?.genderNote;
    if (note) way = { ...way, evidence: [...(way.evidence ?? []), `${note}.`] };
    if (!input.cart) return way;
    const budget = addBudget({ ...input.profile, cartMax: input.cart.max }, input.cart.total, way.price);
    return { ...way, overBudget: budget.over > 0 };
  }).filter(way => !input.holdBack || !way.overBudget)
    .sort((a, b) => Number(Boolean(input.observed[a.productId]?.genderNote?.startsWith("May be"))) - Number(Boolean(input.observed[b.productId]?.genderNote?.startsWith("May be"))));
  const selected = { chosenProductId: input.chosenProductId || undefined, chosenVariantId: input.chosenVariantId || undefined };
  if (!input.pairing || !input.cart) {
    if (!input.holdBack && input.cart && !otherWays.some(way => addBudget(
      { ...input.profile, cartMax: input.cart!.max }, input.cart!.total, way.price).confirmable)) {
      const { cart, profile } = input;
      const budgetProfile = { ...profile, cartMax: cart.max };
      const choice = Object.entries(input.observed).flatMap(([productId, product]) => {
        if (productId === input.chosenProductId || (product.site && product.site !== cart.shop)) return [];
        return product.variants.flatMap(variant => {
          const budget = addBudget(budgetProfile, cart.total, variant.price);
          if (!budget.confirmable || cart.inCart.includes(variant.id) ||
            !candidateVerdict({ ...product, variants: [variant] }, { ...profile, perItemMax: budget.perItemMax }).pass) return [];
          return [{ productId, product, variant, over: budget.over }];
        });
      }).sort((a, b) => a.over - b.over)[0];
      if (choice && !options.some(p => p.productId === choice.productId && p.variantId === choice.variant.id)) {
        const { productId, product, variant, over } = choice;
        otherWays.push({ kind: "step_up", productId, title: product.title, productUrl: product.productUrl,
          variantId: variant.id, price: variant.price, currency: variant.currency, overBudget: true,
          delta: `${budgetMoney(variant.currency, over)} over your budget`, evidence: ["Stock and item price checked."] });
      }
    }
    // One card per product: an item already shown above, or already in the cart, is not repeated under "Other ways".
    const shown = new Set([input.chosenProductId, ...options.map((option) => option.productId)]);
    const inCart = new Set(input.cart?.inCart ?? []);
    const distinctWays = otherWays.filter((way) => !shown.has(way.productId) && !(input.observed[way.productId]?.variants ?? []).some((variant) => inCart.has(variant.id)));
    return { ...selected, whyThisOne: why, notMet, reviewSummary, options, ruledOut, otherWays: distinctWays };
  }

  const pair = input.pairing;
  const profile = { ...input.profile, cartMax: input.cart.max };
  const choices = pairingChoices(pair, input.observed, profile, input.cart.inCart);
  const official = choices.find(p => p.match === "same_series");
  const match = chosen && productMatch(pair, chosen, input.chosenVariantId);
  const pairingNotes: string[] = [];
  if (match === "colour_match" && (!official || official.over))
    pairingNotes.push(pairingExplanation(pair, official?.over));
  if (match === "category_match")
    pairingNotes.push("I found a complementary piece in the Demo shop, but not an exact colour match.");
  const alternatives = choices.filter(p => p.productId !== input.chosenProductId && (!p.over ||
    (!input.holdBack && addBudget(profile, profile.cartMax - pair.remaining, p.variant.price).confirmable)));
  // A self-match is the first comparison card even if an over-budget official match is also shown.
  if (chosen) alternatives.sort((a, b) => Number(a.match !== "colour_match") - Number(b.match !== "colour_match"));
  const seen = new Set<string>();
  const pairOptions = alternatives.flatMap(p => {
    if (seen.has(p.productId) || seen.size >= 2) return [];
    seen.add(p.productId);
    const price = budgetMoney(p.variant.currency, p.variant.price);
    const kind = p.match === "same_series" ? "Same series and colour" : p.match === "colour_match" ? "Matches the colour" : "Complementary piece";
    const separate = !p.sameShop ? `This is at another shop and needs a separate cart.` : "";
    const comparisonOnly = Boolean(input.holdBack && addBudget(profile, input.cart!.total, p.variant.price).over);
    if (separate && !pairingNotes.includes(separate)) pairingNotes.push(separate);
    return [{ productId: p.productId, variantId: p.variant.id, match: p.match, price: p.variant.price, currency: p.variant.currency,
      viewOnly: !p.sameShop || comparisonOnly, reviewSummary: summariseReviews(input.reviews[p.productId], person, { demoData: input.demoData }),
      tradeoff: `${kind}, ${price}.${chosenVariant ? ` ${tradeoff(p.variant.price, chosenPrice, p.variant.currency)}` : ""}${separate ? " " + separate : comparisonOnly ? " Compare only; adding both would exceed your budget." : ""}` }];
  });
  return { ...selected, whyThisOne: why, notMet, reviewSummary, match, pairingNotes, options: pairOptions, ruledOut: ruledOut.filter(item => input.observed[item.productId]?.genderDenial), otherWays: [] };
}

/** Whole-word, case-insensitive check for a literal "100% <term>" (or "100 percent <term>") claim. */
function hasHundredPercent(texts: string[], term: string): boolean {
  const escaped = term.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`(?<![0-9])100\\s*(?:%|percent)\\s*${escaped}(?![a-z])`, "i");
  return texts.some((text) => re.test(text));
}

function averageRating(reviews: Review[] | undefined): { count: number; rating: number } {
  const list = (reviews ?? []).filter((review) => review && typeof review.rating === "number");
  if (!list.length) return { count: 0, rating: 0 };
  return { count: list.length, rating: list.reduce((sum, review) => sum + review.rating, 0) / list.length };
}

function colourCount(variants: ObservedProduct["variants"]): number {
  const colours = new Set<string>();
  for (const variant of variants) {
    const colour = variant.title ? colourFromTitle(variant.title) : undefined;
    if (colour) colours.add(colour);
  }
  return colours.size;
}

function sizeCount(variants: ObservedProduct["variants"]): number {
  const sizes = new Set<string>();
  for (const variant of variants) {
    const size = variant.title?.split("/")[0]?.trim().toLowerCase();
    if (size) sizes.add(size);
  }
  return sizes.size;
}

const OLD_SEASON_MARKERS = ["last season", "previous season", "archive", "discontinued", "final sale"] as const;

function oldSeasonMarker(attributes: string[]): string | undefined {
  return OLD_SEASON_MARKERS.find((marker) => attributes.some((attribute) => hasTerm(attribute, marker)));
}

function amountText(n: number): string {
  return Number.isInteger(n) ? String(n) : n.toFixed(2);
}

/** Tolerant ≤ so a boundary like 40 × 0.85 (34.0) is not lost to floating-point noise. */
function notAbove(value: number, limit: number): boolean {
  return value <= limit + 1e-6;
}

function deltaPrefix(price: number, chosenPrice: number, currency: string): string {
  const diff = price - chosenPrice;
  const sign = diff > 0 ? "+" : "−";
  return `${sign}${currency} ${amountText(Math.abs(diff))}`;
}

interface Pick {
  product: ObservedProduct;
  variant: { id: string; price: number; currency: string };
}

/** The hard constraints an add_cart would face, minus the per-item budget (other-way cards may exceed it). */
function eligiblePick(product: ObservedProduct, profile: RecommendationInput["profile"]): Pick | undefined {
  if (product.genderDenial || product.injectionDenial) return undefined;
  for (const term of profile.required) {
    if (requiredTermVerdict(product.attributes, term).status !== "yes") return undefined;
  }
  const attrs = product.attributes.map((value) => value.toLowerCase());
  if (profile.avoided.some((value) => attrs.some((attribute) => hasTerm(attribute, value)))) return undefined;
  const inStock = product.variants.filter((variant) => variant.available && variant.currency === profile.currency);
  if (inStock.length === 0) return undefined;
  const variant = inStock.reduce((a, b) => (a.price <= b.price ? a : b));
  return { product, variant: { id: variant.id, price: variant.price, currency: variant.currency } };
}

function buildStepUp(productId: string, pick: Pick, chosen: ObservedProduct | undefined, chosenPrice: number, input: RecommendationInput): OtherWay | undefined {
  const changes: string[] = [];
  const evidence: string[] = [];

  for (const term of input.profile.required) {
    if (hasHundredPercent(pick.product.attributes, term) && !hasHundredPercent(chosen?.attributes ?? [], term)) {
      evidence.push(`its verified listing states "100% ${term}"`);
      evidence.push(`your pick's listing does not state "100% ${term}"`);
      changes.push(`100% ${term}`);
    }
  }

  const chosenRating = averageRating(input.reviews[input.chosenProductId]);
  const candidateRating = averageRating(input.reviews[productId]);
  if (chosenRating.count >= 3 && candidateRating.count >= 3 && candidateRating.rating >= chosenRating.rating + 0.3 - 1e-9) {
    evidence.push(`rated ${candidateRating.rating.toFixed(1)} from ${candidateRating.count} reviews`);
    evidence.push(`your pick rated ${chosenRating.rating.toFixed(1)} from ${chosenRating.count} reviews`);
    changes.push(`rated ${candidateRating.rating.toFixed(1)} vs ${chosenRating.rating.toFixed(1)} (${candidateRating.count} and ${chosenRating.count} reviews)`);
  }

  const chosenSummary = summariseReviews(input.reviews[input.chosenProductId], {}, { demoData: input.demoData });
  const candidateSummary = summariseReviews(input.reviews[productId], {}, { demoData: input.demoData });
  if (chosenSummary.count >= 5 && candidateSummary.count >= 5) {
    for (const topic of chosenSummary.topics) {
      if (topic.sentiment !== "negative") continue;
      const chosenPct = Math.round((topic.count / chosenSummary.count) * 100);
      const candidateTopic = candidateSummary.topics.find((candidate) => candidate.key === topic.key);
      const candidatePct = candidateTopic ? Math.round((candidateTopic.count / candidateSummary.count) * 100) : 0;
      if (chosenPct - candidatePct >= 20) {
        evidence.push(`"${topic.label}" complaints: ${candidatePct}% of reviews vs ${chosenPct}% for your pick`);
        changes.push(`fewer "${topic.label}" complaints (${candidatePct}% vs ${chosenPct}%)`);
      }
    }
  }

  if (!evidence.length) return undefined;
  return {
    kind: "step_up",
    productId,
    title: pick.product.title,
    productUrl: pick.product.productUrl,
    variantId: pick.variant.id,
    price: pick.variant.price,
    currency: pick.variant.currency,
    delta: `${deltaPrefix(pick.variant.price, chosenPrice, input.profile.currency)} → ${changes.join("; ")}`,
    evidence,
    overBudget: pick.variant.price > input.profile.perItemMax,
  };
}

function buildCheaper(productId: string, pick: Pick, chosen: ObservedProduct | undefined, chosenPrice: number, input: RecommendationInput): OtherWay {
  const downsides: string[] = [];
  const evidence: string[] = [];

  const marker = oldSeasonMarker(pick.product.attributes);
  if (marker) {
    downsides.push(marker);
    evidence.push(`listed as "${marker}"`);
  }

  const chosenColours = colourCount(chosen?.variants ?? []);
  const candidateColours = colourCount(pick.product.variants);
  if (candidateColours < chosenColours) {
    downsides.push(`${chosenColours - candidateColours} fewer colours`);
    evidence.push(`${chosenColours} colours for your pick, ${candidateColours} for this one`);
  }

  const chosenSizes = sizeCount(chosen?.variants ?? []);
  const candidateSizes = sizeCount(pick.product.variants);
  if (candidateSizes < chosenSizes) {
    downsides.push(`${chosenSizes - candidateSizes} fewer sizes`);
    evidence.push(`${chosenSizes} sizes for your pick, ${candidateSizes} for this one`);
  }

  const chosenRating = averageRating(input.reviews[input.chosenProductId]);
  const candidateRating = averageRating(input.reviews[productId]);
  if (chosenRating.count >= 1 && candidateRating.count >= 1 && candidateRating.rating < chosenRating.rating) {
    downsides.push(`rated ${candidateRating.rating.toFixed(1)} vs ${chosenRating.rating.toFixed(1)}`);
    evidence.push(`rated ${candidateRating.rating.toFixed(1)} from ${candidateRating.count} reviews vs ${chosenRating.rating.toFixed(1)} from ${chosenRating.count} for your pick`);
  }

  if (!evidence.length) {
    evidence.push("no downside found in the shop data");
    downsides.push("no downside found in the shop data");
  }

  return {
    kind: "cheaper",
    productId,
    title: pick.product.title,
    productUrl: pick.product.productUrl,
    variantId: pick.variant.id,
    price: pick.variant.price,
    currency: pick.variant.currency,
    delta: `${deltaPrefix(pick.variant.price, chosenPrice, input.profile.currency)} → ${downsides.join(", ")}`,
    evidence,
    overBudget: pick.variant.price > input.profile.perItemMax,
  };
}

/**
 * Up to two alternative cards: one "step up" (a bit more, provably better) and one "cheaper"
 * (clearly less, with the trade-offs written out). These are information only — the Gate never
 * adds an over-budget item to the cart, and nothing here touches the cart.
 */
export function otherWaysToChoose(input: RecommendationInput, opts?: { holdBack?: boolean }): OtherWay[] {
  const chosen = input.observed[input.chosenProductId];
  const chosenVariant = chosen?.variants.find((variant) => variant.id === input.chosenVariantId);
  const chosenPrice = chosenVariant?.price ?? 0;
  const chosenSite = chosen?.site;

  const stepUps: OtherWay[] = [];
  let cheaper: OtherWay | undefined;

  for (const [productId, product] of Object.entries(input.observed)) {
    if (productId === input.chosenProductId) continue;
    if (chosenSite !== undefined && product.site !== chosenSite) continue;
    const pick = eligiblePick(product, input.profile);
    if (!pick) continue;

    if (pick.variant.price > chosenPrice && notAbove(pick.variant.price, input.profile.perItemMax * (1 + STEP_UP_MAX_OVER))) {
      const way = buildStepUp(productId, pick, chosen, chosenPrice, input);
      if (way) stepUps.push(way);
    }
    if (notAbove(pick.variant.price, chosenPrice * 0.85)) {
      const way = buildCheaper(productId, pick, chosen, chosenPrice, input);
      if (!cheaper || way.price < cheaper.price) cheaper = way;
    }
  }

  stepUps.sort((a, b) => (b.evidence.length - a.evidence.length) || (a.price - b.price));
  const out: OtherWay[] = [];
  if (stepUps.length) out.push(stepUps[0]!);
  if (cheaper) out.push(cheaper);

  return opts?.holdBack === true ? out.filter((way) => !way.overBudget) : out;
}
