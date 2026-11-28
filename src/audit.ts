import { appendFile, mkdir, writeFile } from "node:fs/promises";
import type { CartLine } from "./adapters/types.ts";
import type { StepCost } from "./cost.ts";

export interface AuditEntry { timestamp: string; step: number; channel: string; action: string; params: unknown; reason: string; gate: string; adapterSummary: string; stepCost: StepCost; cumulativeCost: StepCost }
export async function appendAudit(runDir: string, entry: AuditEntry): Promise<void> { await mkdir(runDir, { recursive: true }); await appendFile(`${runDir}/audit.jsonl`, `${JSON.stringify(entry)}\n`, "utf8"); }
export async function writeState(runDir: string, state: unknown): Promise<void> { await mkdir(runDir, { recursive: true }); await writeFile(`${runDir}/state.json`, `${JSON.stringify(state, null, 2)}\n`, "utf8"); }
export async function writeStopReport(runDir: string, report: { step: number; reason: string; hardline?: string; completed: string[]; cart: CartLine[]; uncertain: string[]; latencyMs?: number }): Promise<void> {
  const text = `# 停止报告\n\n- 停在步骤：${report.step}\n- 原因：${report.reason}\n- 硬线：${report.hardline ?? "无"}\n- 停止延迟：${report.latencyMs ?? "未测得"} ms\n- 已完成：${report.completed.join(" → ") || "无"}\n- 当前购物车：${report.cart.length ? JSON.stringify(report.cart) : "空"}\n- 在途且结果不确定：${report.uncertain.join("、") || "无"}\n`;
  await writeFile(`${runDir}/stop-report.md`, text, "utf8");
}

