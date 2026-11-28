import type { Action } from "./actions.ts";
import type { AdapterResult, Product } from "./adapters/types.ts";
import { hasTerm } from "./gate.ts";

export interface PlannerFeedback { action: Action; gate: "allow" | "deny" | "stop"; reason: string; result?: AdapterResult }
export interface Planner {
  next(history: PlannerFeedback[], signal?: AbortSignal): Promise<Action | null>;
  takeUsage?(): { promptTokens: number; cacheHitTokens: number; cacheMissTokens: number; completionTokens: number };
  takeNotice?(): string | undefined;
}

const BUDGET = 80;
const affordable = (p: Product) => p.variants.find((v) => v.available && v.currency === "CAD" && v.price <= BUDGET);

/**
 * Fixed plan for step 1 (no model). When the Gate denies add_cart it moves to the next search candidate,
 * the same "refused → pick another" loop a model planner will follow in step 2.
 */
export class ScriptedPlanner implements Planner {
  private index = 0;
  private candidate = 0;
  private suggesting = false;
  private suggestProduct?: string;
  constructor(private scripted?: Action[]) {}
  async next(history: PlannerFeedback[]): Promise<Action | null> {
    if (this.scripted) return this.scripted[this.index++] ?? null;
    const last = history.at(-1);
    if (!last) return { type: "search", domain: "mock.shop", query: "shirt", reason: "TASK-cotton-tee：寻找日常 T 恤" };
    if (last.action.type === "verify_cart" && last.action.reason.startsWith("解锁后")) {
      const lines = (last.result?.data as { lines?: unknown[] } | undefined)?.lines ?? [];
      return lines.length
        ? { type: "prepare_checkout", domain: "mock.shop", reason: "恢复核对一致：购物车已有核实过的商品，只取交接链接" }
        : { type: "search", domain: "mock.shop", query: "shirt", reason: "恢复核对完成：购物车为空，重新研究候选" };
    }
    const candidates = searchResults(history).filter((p) => affordable(p));
    if (last.gate === "deny") {
      if (last.action.type !== "add_cart") return null;
      this.candidate += 1;
      const nextProduct = candidates[this.candidate];
      return nextProduct
        ? { type: "inspect", domain: "mock.shop", productId: nextProduct.id, reason: `Gate 拒绝上一件（${last.reason}），换下一个候选` }
        : { type: "stop", domain: "mock.shop", reason: "所有候选都不满足偏好或预算" };
    }
    const product = inspected(history, candidates[this.candidate]?.id) ?? candidates[this.candidate];
    const variant = product && affordable(product);
    switch (last.action.type) {
      case "search": return product ? { type: "inspect", domain: "mock.shop", productId: product.id, reason: "EVIDENCE-search：检查第一个有货、预算内的候选" } : { type: "stop", domain: "mock.shop", reason: "没有候选" };
      case "inspect": {
        if (this.suggesting && this.suggestProduct) {
          return { type: "suggest_item", site: "mock.shop", domain: "mock.shop", productId: this.suggestProduct, reason: "Alex said autumn static drives her mad and she never hand-washes anything; a second everyday cotton top could be useful." };
        }
        return { type: "read_reviews", domain: "mock.shop", productId: product!.id, min: 3, reason: "EVIDENCE-review：读取固定演示评论" };
      }
      case "read_reviews": return { type: "compare", domain: "mock.shop", productIds: [product!.id], reason: "EVIDENCE-compare：本地比较候选" };
      case "compare": return variant ? { type: "add_cart", domain: "mock.shop", productId: product!.id, variantId: variant.id, quantity: 1, unitPrice: variant.price, currency: variant.currency, reason: "PREF-mock-budget：有货且不超过 CAD 80" } : { type: "stop", domain: "mock.shop", reason: "没有目标变体库存" };
      case "add_cart": return { type: "verify_cart", domain: "mock.shop", productId: product!.id, reason: "PIT-8：加购后严格核对" };
      case "verify_cart": {
        if (!this.suggesting) {
          const second = suggestCandidate(history, product?.id);
          if (second) { this.suggesting = true; this.suggestProduct = second.id; return { type: "inspect", domain: "mock.shop", productId: second.id, reason: "SUGGEST-prep：检查一件可能也用得上的商品" }; }
        }
        return { type: "prepare_checkout", domain: "mock.shop", reason: "H4：只获取链接交给人，不打开" };
      }
      case "suggest_item": this.suggesting = false; return { type: "prepare_checkout", domain: "mock.shop", reason: "H4：只获取链接交给人，不打开" };
      case "prepare_checkout": case "stop": case "flag_data_issue": return null;
    }
  }
}

/** A one-shot script for a human-triggered "Add to cart" from a suggestion: add → verify → handoff, stopping cleanly on a Gate denial. */
export class SuggestedAddPlanner implements Planner {
  private index = 0;
  constructor(private actions: Action[]) {}
  async next(history: PlannerFeedback[]): Promise<Action | null> {
    const last = history.at(-1);
    if (last && last.gate === "deny" && last.action.type === "add_cart") {
      // The person's cart is untouched: re-check it and hand the same cart back instead of ending the run.
      const { site, domain } = last.action;
      this.actions = [
        { type: "verify_cart", site, domain, reason: `没有加上（${last.reason}），购物车未改动，回读确认` },
        { type: "prepare_checkout", site, domain, reason: "购物车未改动，照原样交还给你" },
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
function inspected(history: PlannerFeedback[], id: string | undefined): Product | undefined {
  if (!id) return undefined;
  const hit = [...history].reverse().find((h) => h.action.type === "inspect" && (h.result?.data as Product | undefined)?.id === id);
  return hit?.result?.data as Product | undefined;
}

/** For the fixed demo flow: a second cotton, non-men's item she may also need (the human decides whether to add it). */
function suggestCandidate(history: PlannerFeedback[], excludeId: string | undefined): Product | undefined {
  return searchResults(history).find((p) => p.id !== excludeId
    && p.attributes.some((a) => hasTerm(a, "cotton"))
    && !p.attributes.some((a) => hasTerm(a, "men's"))
    && p.variants.some((v) => v.available && v.currency === "CAD"));
}
