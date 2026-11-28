import { readFileSync } from "node:fs";
import { join } from "node:path";

export interface ModelUsage { promptTokens: number; cacheHitTokens: number; cacheMissTokens: number; completionTokens: number }
export interface PricedUsage extends ModelUsage { totalTokens: number; usd: number; rate: "peak" | "offPeak"; costUnknown: boolean }
/** What one request must reserve before it is sent: its worst-case USD (when the model is priced) and its token ceiling. */
export interface SpendReserve { maxUsd?: number; tokenCeiling: number }

interface PerTokenPrice { inputCacheHit: number; inputCacheMiss: number; output: number }
interface PricingFile {
  perMillionTokens: Record<string, Record<"peak" | "offPeak", PerTokenPrice>>;
  peakUtc: { weekdaysOnly: boolean; ranges: [number, number][] };
  taskLimitUsd: number;
  taskTokenLimit: number;
}

export function loadPricing(root = process.cwd()): PricingFile {
  return JSON.parse(readFileSync(join(root, "policy", "pricing.json"), "utf8")) as PricingFile;
}

export function priceForModel(model: string, pricing = loadPricing()): Record<"peak" | "offPeak", PerTokenPrice> | undefined {
  return pricing.perMillionTokens[model];
}

/**
 * Prices one model response. A model without a unit price in pricing.json is reported with
 * `costUnknown: true` and `usd: 0` — its spend is still capped, but by tokens (see `requestReserve`).
 * `forcePeak` prices at the peak rate regardless of time, used for the conservative spend-cap reserve.
 */
export function calculateModelCost(model: string, usage: ModelUsage, at = new Date(), pricing = loadPricing(), forcePeak = false): PricedUsage {
  const totalTokens = usage.promptTokens + usage.completionTokens;
  const day = at.getUTCDay();
  const hour = at.getUTCHours();
  const weekday = day >= 1 && day <= 5;
  const peak = forcePeak || ((!pricing.peakUtc.weekdaysOnly || weekday) && pricing.peakUtc.ranges.some(([start, end]) => hour >= start && hour < end));
  const rate = peak ? "peak" : "offPeak";
  const p = pricing.perMillionTokens[model];
  if (!p) return { ...usage, totalTokens, usd: 0, rate, costUnknown: true };
  const usd = (usage.cacheHitTokens * p[rate].inputCacheHit + usage.cacheMissTokens * p[rate].inputCacheMiss + usage.completionTokens * p[rate].output) / 1_000_000;
  return { ...usage, totalTokens, usd: Number(usd.toFixed(10)), rate, costUnknown: false };
}

/** Back-compat alias: price as DeepSeek Flash, the previous single model. */
export function calculateDeepSeekCost(usage: ModelUsage, at = new Date(), pricing = loadPricing(), forcePeak = false): PricedUsage {
  return calculateModelCost("deepseek-flash", usage, at, pricing, forcePeak);
}

/** Worst-case token count for one request, known before it is sent: every request byte (+64 chat template) plus max_tokens. */
export function tokenCeilingFor(requestBytes: number, maxCompletionTokens: number): number {
  return requestBytes + 64 + maxCompletionTokens;
}

/**
 * Upper bound on what one request can cost, known before it is sent. At the peak rate every request byte is
 * counted as an uncached prompt token (a token is never shorter than one byte; +64 for the chat template) plus
 * max_tokens of output. When the model has no unit price, only the token ceiling is returned and the runner
 * enforces `taskTokenLimit` instead of the USD cap.
 */
export function requestReserve(model: string, requestBytes: number, maxCompletionTokens: number, pricing = loadPricing()): SpendReserve {
  const tokenCeiling = tokenCeilingFor(requestBytes, maxCompletionTokens);
  const p = pricing.perMillionTokens[model]?.peak;
  if (!p) return { tokenCeiling };
  return { maxUsd: ((requestBytes + 64) * p.inputCacheMiss + maxCompletionTokens * p.output) / 1_000_000, tokenCeiling };
}

/** Thrown before a model request that could push the task over its spend cap. The request is not sent. */
export class SpendCapError extends Error {}
