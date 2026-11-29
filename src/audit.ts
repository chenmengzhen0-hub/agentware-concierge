import { liveSecrets } from "./secrets.ts";
import { appendFile, mkdir, writeFile } from "node:fs/promises";
import type { CartLine } from "./adapters/types.ts";
import type { StepCost } from "./cost.ts";
import { loadPricing } from "./pricing.ts";
import type { DataIssue } from "./runner.ts";

export interface AuditProduct { id: string; title: string; variants?: Array<{ id: string; title: string }> }
export interface AuditEntry { timestamp: string; step: number; channel: string; entry?: "mcp"; action: string; params: unknown; reason: string; gate: string; adapterSummary: string; result?: AuditProduct | AuditProduct[]; stepCost: StepCost; cumulativeCost: StepCost }
export async function appendAudit(runDir: string, entry: AuditEntry): Promise<void> { await mkdir(runDir, { recursive: true }); await appendFile(`${runDir}/audit.jsonl`, `${JSON.stringify(redactSecrets(entry))}\n`, "utf8"); }
export async function writeState(runDir: string, state: unknown): Promise<void> { await mkdir(runDir, { recursive: true }); await writeFile(`${runDir}/state.json`, `${JSON.stringify(redactSecrets(state), null, 2)}\n`, "utf8"); }
export async function writeStopReport(runDir: string, report: { step: number; reason: string; hardline?: string; completed: string[]; cart: CartLine[]; uncertain: string[]; dataIssues?: DataIssue[]; dataCheck?: string; latencyMs?: number; cost?: StepCost }): Promise<void> {
  const safe = redactSecrets(report) as typeof report;
  const dataIssues = safe.dataIssues ?? [];
  const markdownText = (value: string) => value.replace(/\r?\n/g, " ").replace(/([\\`*_{}[\]()<>#+.!|>-])/g, "\\$1");
  const issues = dataIssues.length
    ? `I noticed these data issues and did not rely on them:\n${dataIssues.map((item) => `- ${markdownText(item.issue)} (source text: ${markdownText(item.evidence)})`).join("\n")}`
    : (safe.dataCheck ?? "No contradictory store data found");
  // Coverage gaps are reported even when issues were found: "no issue found" and "not checked" are different claims.
  const coverage = dataIssues.length && safe.dataCheck?.startsWith("not checked") ? `\n\n${markdownText(safe.dataCheck)}` : "";
  const cost = safe.cost;
  const costLine = cost ? (cost.costUnknown ? `cost unknown — capped at ${loadPricing().taskTokenLimit} tokens` : `${cost.modelTokens} tokens · $${cost.estimatedUsd.toFixed(6)}`) : undefined;
  const text = `# Stop report\n\n- Stopped at step: ${safe.step}\n- Reason: ${safe.reason}\n- Hard line: ${safe.hardline ?? "none"}\n- Stop latency: ${safe.latencyMs ?? "not measured"} ms\n- Completed: ${safe.completed.join(" → ") || "none"}\n- Current cart: ${safe.cart.length ? JSON.stringify(safe.cart) : "empty"}\n- In flight with uncertain results: ${safe.uncertain.join(", ") || "none"}\n- Model cost: ${costLine ?? "none"}\n\n## Data issues\n\n${issues}${coverage}\n`;
  await writeFile(`${runDir}/stop-report.md`, text, "utf8");
}

const SECRET_KEYS = /^(cartId|cart_id|checkoutId|checkout_id|lineId|line_id|continue_url|checkoutUrl|checkout_url|handoff_url)$/i;
export function redactSecrets(value: unknown, key = ""): unknown {
  if (value == null) return value;
  if (Array.isArray(value)) return value.map((item) => redactSecrets(item));
  if (typeof value === "object") return Object.fromEntries(Object.entries(value).map(([childKey, child]) => [childKey, redactSecrets(child, childKey)]));
  if (typeof value !== "string") return value;
  if (SECRET_KEYS.test(key)) return mask(value);
  // The exact keys this process uses, whatever their prefix; then any sk- shaped key; then every URL, also inside free text.
  let text = value;
  for (const secret of liveSecrets()) text = text.split(secret).join("[redacted key]");
  text = text.replace(/\bsk-[\x21-\x7e]{17,}/g, "sk-…[redacted]");
  return text.replace(/https?:\/\/[^\s"'<>)\]]+/gi, (url) => redactUrl(url));
}
function mask(value: string): string { return value.length <= 6 ? "***" : `${value.slice(0, 6)}…[redacted]`; }
function redactUrl(value: string): string {
  try {
    const url = new URL(value);
    for (const name of [...url.searchParams.keys()]) url.searchParams.set(name, "[redacted]");
    // A cart or checkout path carries its token in the path (…/cart/c/<token>, …/checkouts/cn/<token>).
    const parts = url.pathname.split("/");
    const at = parts.findIndex((part) => /^(?:cart|carts|checkout|checkouts)$/i.test(part));
    if (at >= 0 && at < parts.length - 1) url.pathname = [...parts.slice(0, at + 1), "[redacted]"].join("/");
    return url.toString();
  }
  catch { return mask(value); }
}

