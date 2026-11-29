import type { Action } from "./actions.ts";
import type { AdapterResult } from "./adapters/types.ts";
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

/** Fixed actions for offline tests; no shopping decisions. */
export class ScriptedPlanner implements Planner {
  private index = 0;
  constructor(private actions: Action[]) {}
  async next(_history?: PlannerFeedback[]): Promise<Action | null> { return this.actions[this.index++] ?? null; }
}

export { RulePlanner } from "./rule-planner.ts";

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
