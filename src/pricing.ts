import { readFileSync } from "node:fs";
import { join } from "node:path";

export interface ModelUsage { promptTokens: number; cacheHitTokens: number; cacheMissTokens: number; completionTokens: number }
export interface PricedUsage extends ModelUsage { totalTokens: number; usd: number; rate: "peak" | "offPeak" }

interface PricingFile {
  perMillionTokens: { "deepseek-flash": Record<"peak" | "offPeak", { inputCacheHit: number; inputCacheMiss: number; output: number }> };
  peakUtc: { weekdaysOnly: boolean; ranges: [number, number][] };
  taskLimitUsd: number;
}

export function loadPricing(root = process.cwd()): PricingFile {
  return JSON.parse(readFileSync(join(root, "policy", "pricing.json"), "utf8")) as PricingFile;
}

/** forcePeak: price at the peak rate regardless of time, used for the conservative spend-cap reserve. */
export function calculateDeepSeekCost(usage: ModelUsage, at = new Date(), pricing = loadPricing(), forcePeak = false): PricedUsage {
  const day = at.getUTCDay();
  const hour = at.getUTCHours();
  const weekday = day >= 1 && day <= 5;
  const peak = forcePeak || ((!pricing.peakUtc.weekdaysOnly || weekday) && pricing.peakUtc.ranges.some(([start, end]) => hour >= start && hour < end));
  const rate = peak ? "peak" : "offPeak";
  const p = pricing.perMillionTokens["deepseek-flash"][rate];
  const usd = (usage.cacheHitTokens * p.inputCacheHit + usage.cacheMissTokens * p.inputCacheMiss + usage.completionTokens * p.output) / 1_000_000;
  return { ...usage, totalTokens: usage.promptTokens + usage.completionTokens, usd: Number(usd.toFixed(10)), rate };
}
