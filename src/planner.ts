import type { Action } from "./actions.ts";
import type { AdapterResult, Product } from "./adapters/types.ts";
import { hasTerm } from "./gate.ts";
import { requiredTermVerdict } from "./terms.ts";
import type { ModelUsage, SpendReserve } from "./pricing.ts";
import type { WornBy } from "./product-gender.ts";

export interface PlannerFeedback { action: Action; gate: "allow" | "deny" | "stop"; reason: string; result?: AdapterResult }
export interface Planner {
  next(history: PlannerFeedback[], signal?: AbortSignal): Promise<Action | null>;
  takeUsage?(): { promptTokens: number; cacheHitTokens: number; cacheMissTokens: number; completionTokens: number };
  takeNotice?(): string | undefined;
  /**
   * The runner's spend guard. A model-backed planner calls it with the request's worst-case reservation
   * before every request; it throws (SpendCapError) when that could exceed the cap, and the request is not
   * sent. `maxUsd` is present when the model has a unit price; `tokenCeiling` is always present.
   */
  setSpendGuard?(guard: (reserve: SpendReserve) => void): void;
  /** The model name the planner bills against, when it is model-backed. */
  modelName?(): string;
  /** Undefined wornBy means the provider couldn't classify the photo. */
  inspectPhoto?(url: string, signal?: AbortSignal, markSent?: () => void): Promise<{ wornBy?: WornBy; usage?: ModelUsage }>;
  /** When the plan ends without stop or handoff: one plain-English sentence or three for her on why nothing was added. */
  closingReason?(history: PlannerFeedback[], signal?: AbortSignal): Promise<string | undefined>;
  /** Independent second look at a flag_data_issue claim before the runner records it. */
  verifyDataIssue?(input: { issue: string; evidence: string; context: string }, signal?: AbortSignal): Promise<{ confirmed: boolean; why: string; usage?: ModelUsage }>;
  /** Category-by-category sweep of one block of newly observed shop text (multiple answers, not one). */
  sweepData?(input: { text: string; programChecks: string }, signal?: AbortSignal): Promise<{ categories: Record<string, "issue" | "none">; findings: Array<{ category: string; issue: string; evidence: string }>; usage?: ModelUsage }>;
}

const BUDGET = 80;
const REQUIRED = ["cotton"];
const AVOIDED = ["final sale", "men's"];

/** Cheapest in-stock, budget-currency variant at or under the per-item budget, if any. */
function budgetVariant(product: Product) {
  const candidates = product.variants.filter((variant) => variant.available && variant.currency === "CAD" && variant.price <= BUDGET);
  return candidates.reduce<(typeof candidates)[number] | undefined>((best, variant) => (!best || variant.price < best.price ? variant : best), undefined);
}

function passesHard(product: Product): boolean {
  if (REQUIRED.some((value) => requiredTermVerdict(product.attributes, value).status !== "yes")) return false;
  if (AVOIDED.some((value) => product.attributes.some((attr) => hasTerm(attr, value)))) return false;
  return budgetVariant(product) !== undefined;
}

function addCartAction(product: Product): Action {
  const variant = budgetVariant(product)!;
  return {
    type: "add_cart", domain: "mock.shop", productId: product.id, variantId: variant.id, quantity: 1,
    unitPrice: variant.price, currency: variant.currency,
    reason: `${product.title}, ${variant.currency} ${variant.price}, within budget`,
  };
}

/**
 * Fixed plan for step 1 (no model). It inspects up to three candidates before deciding, reads the
 * demo reviews for each, compares them, then adds the first one that passes the hard constraints.
 * When the Gate denies add_cart it moves to the next passing candidate.
 */
export class ScriptedPlanner implements Planner {
  private index = 0;
  private chosenIndex = 0;
  constructor(private scripted?: Action[]) {}
  async next(history: PlannerFeedback[]): Promise<Action | null> {
    if (this.scripted) return this.scripted[this.index++] ?? null;
    const last = history.at(-1);
    if (!last) return { type: "search", domain: "mock.shop", query: "shirt", reason: "TASK-cotton-tee: find an everyday T-shirt" };
    if (last.action.type === "verify_cart" && last.action.reason.startsWith("After unlocking")) {
      const lines = (last.result?.data as { lines?: unknown[] } | undefined)?.lines ?? [];
      return lines.length
        ? { type: "prepare_checkout", domain: "mock.shop", reason: "Resume check matched: the cart contains a verified product; obtain only the handoff link" }
        : { type: "search", domain: "mock.shop", query: "shirt", reason: "Resume check completed: the cart is empty; research candidates again" };
    }
    // Look first at the results whose search data already seems to meet the must-haves; inspect still verifies.
    const results = searchResults(history);
    const candidates = [...results.filter(passesHard), ...results.filter((p) => !passesHard(p))];
    const inspected = inspectedProducts(history);
    if (last.gate === "deny" && last.action.type === "add_cart") {
      this.chosenIndex += 1;
      const remaining = inspected.filter(passesHard).slice(this.chosenIndex);
      return remaining[0]
        ? addCartAction(remaining[0]!)
        : { type: "stop", domain: "mock.shop", reason: "No candidate meets the preferences and budget" };
    }
    switch (last.action.type) {
      case "search": return candidates[0]
        ? { type: "inspect", domain: "mock.shop", productId: candidates[0].id, reason: "EVIDENCE-search: inspect the first candidate" }
        : { type: "stop", domain: "mock.shop", reason: `No matching items at mock.shop for the search '${last.action.query}'. Nothing could be checked against the must-haves. Try another shop or relax one must-have.` };
      case "inspect": {
        const product = inspected.at(-1);
        return product
          ? { type: "read_reviews", domain: "mock.shop", productId: product.id, min: 3, reason: "EVIDENCE-review: read fixed demo reviews" }
          : { type: "stop", domain: "mock.shop", reason: "Candidate inspection failed" };
      }
      case "read_reviews": {
        const nextCandidate = candidates.find((candidate) => !inspected.some((product) => product.id === candidate.id));
        // Look at 2–3 candidates, but keep going (up to 8) until at least one meets the hard constraints.
        const needMore = inspected.length < 3 || (!inspected.some(passesHard) && inspected.length < 8);
        if (needMore && nextCandidate) {
          return { type: "inspect", domain: "mock.shop", productId: nextCandidate.id, reason: "EVIDENCE-search: inspect at least 2–3 candidates before deciding" };
        }
        return { type: "compare", domain: "mock.shop", productIds: inspected.map((product) => product.id), reason: "EVIDENCE-compare: compare inspected candidates locally" };
      }
      case "compare": {
        const passing = inspected.filter(passesHard);
        this.chosenIndex = 0;
        return passing[0]
          ? addCartAction(passing[0]!)
          : { type: "stop", domain: "mock.shop", reason: "No candidate meets both preferences and budget" };
      }
      case "add_cart": return { type: "verify_cart", domain: "mock.shop", productId: last.action.productId, reason: "PIT-8: verify strictly after adding to cart" };
      case "verify_cart": return { type: "prepare_checkout", domain: "mock.shop", reason: "H4: obtain only the link for the person; do not open it" };
      case "prepare_checkout": case "stop": case "flag_data_issue": case "suggest_item": case "remove_cart": return null;
    }
  }
}

/** A one-shot script for a human-triggered change (add a suggestion, or switch the chosen option): add → verify → handoff, stopping cleanly on a Gate denial. */
export class SuggestedAddPlanner implements Planner {
  private index = 0;
  constructor(private actions: Action[]) {}
  async next(history: PlannerFeedback[]): Promise<Action | null> {
    const last = history.at(-1);
    if (last && last.gate === "deny" && last.action.type === "add_cart") {
      // The person's cart is untouched: re-check it and hand the same cart back instead of ending the run.
      const { site, domain } = last.action;
      this.actions = [
        { type: "verify_cart", site, domain, reason: `Item was not added (${last.reason}); read the unchanged cart back to confirm` },
        { type: "prepare_checkout", site, domain, reason: "Cart is unchanged; hand it back as-is" },
      ];
      this.index = 0;
    }
    return this.actions[this.index++] ?? null;
  }
}

function searchResults(history: PlannerFeedback[]): Product[] {
  const search = [...history].reverse().find((h) => h.action.type === "search" && Array.isArray(h.result?.data));
  return (search?.result?.data as Product[] | undefined) ?? [];
}
function inspectedProducts(history: PlannerFeedback[]): Product[] {
  return history.filter((h) => h.action.type === "inspect" && h.result?.data).map((h) => h.result!.data as Product);
}
