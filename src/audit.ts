import { appendFile, mkdir, writeFile } from "node:fs/promises";
import type { CartLine } from "./adapters/types.ts";
import type { StepCost } from "./cost.ts";

export interface AuditEntry { timestamp: string; step: number; channel: string; action: string; params: unknown; reason: string; gate: string; adapterSummary: string; stepCost: StepCost; cumulativeCost: StepCost }
export async function appendAudit(runDir: string, entry: AuditEntry): Promise<void> { await mkdir(runDir, { recursive: true }); await appendFile(`${runDir}/audit.jsonl`, `${JSON.stringify(redactSecrets(entry))}\n`, "utf8"); }
export async function writeState(runDir: string, state: unknown): Promise<void> { await mkdir(runDir, { recursive: true }); await writeFile(`${runDir}/state.json`, `${JSON.stringify(redactSecrets(state), null, 2)}\n`, "utf8"); }
export async function writeStopReport(runDir: string, report: { step: number; reason: string; hardline?: string; completed: string[]; cart: CartLine[]; uncertain: string[]; latencyMs?: number }): Promise<void> {
  const safe = redactSecrets(report) as typeof report;
  const text = `# 停止报告\n\n- 停在步骤：${safe.step}\n- 原因：${safe.reason}\n- 硬线：${safe.hardline ?? "无"}\n- 停止延迟：${safe.latencyMs ?? "未测得"} ms\n- 已完成：${safe.completed.join(" → ") || "无"}\n- 当前购物车：${safe.cart.length ? JSON.stringify(safe.cart) : "空"}\n- 在途且结果不确定：${safe.uncertain.join("、") || "无"}\n`;
  await writeFile(`${runDir}/stop-report.md`, text, "utf8");
}

const SECRET_KEYS = /^(cartId|cart_id|checkoutId|checkout_id|lineId|line_id|continue_url|checkoutUrl|checkout_url|handoff_url)$/i;
export function redactSecrets(value: unknown, key = ""): unknown {
  if (value == null) return value;
  if (Array.isArray(value)) return value.map((item) => redactSecrets(item));
  if (typeof value === "object") return Object.fromEntries(Object.entries(value).map(([childKey, child]) => [childKey, redactSecrets(child, childKey)]));
  if (typeof value !== "string") return value;
  if (SECRET_KEYS.test(key)) return mask(value);
  if (/^https?:\/\//i.test(value)) return redactUrl(value);
  return value;
}
function mask(value: string): string { return value.length <= 6 ? "***" : `${value.slice(0, 6)}…[redacted]`; }
function redactUrl(value: string): string {
  try { const url = new URL(value); for (const name of [...url.searchParams.keys()]) url.searchParams.set(name, "[redacted]"); return url.toString(); }
  catch { return mask(value); }
}

