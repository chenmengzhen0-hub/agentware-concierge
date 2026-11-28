import * as z from "zod/v4";
import { actionSchemas, SITE_DOMAINS, type Action, type ActionType, type SiteName } from "./actions.ts";
import type { SiteAdapter } from "./adapters/types.ts";
import type { GatePolicy } from "./gate.ts";
import type { Planner, PlannerFeedback } from "./planner.ts";
import { Runner, type Profile, type RunState } from "./runner.ts";
import { descriptions } from "./tools.ts";

export const MCP_TOOL_PREFIX = "concierge_";

/** The actions the model may drive. remove_cart is human-only, exactly like openAiTools(). */
const MODEL_FACING_ACTIONS = Object.keys(actionSchemas).filter((name) => name !== "remove_cart") as ActionType[];

/** MCP tool name with the concierge_ prefix, e.g. `concierge_search`. */
export function mcpToolName(action: string): string { return `${MCP_TOOL_PREFIX}${action}`; }

/** The action-derived MCP tool names WITHOUT the prefix (same set as openAiTools()). */
export function mcpActionToolNames(): ActionType[] { return [...MODEL_FACING_ACTIONS]; }

/**
 * The model-facing zod schema for one action. Mirrors openAiTools(): the runner-owned
 * internal fields (`type`, `domain`, `pageState`) are stripped, and `flag_data_issue` also
 * drops `reason` (it has a default). No JSON is hand-written here.
 */
export function mcpInputSchema(action: ActionType): z.ZodObject<any> {
  const schema = actionSchemas[action] as z.ZodObject<any>;
  const base = schema.omit({ type: true, domain: true, pageState: true });
  return action === "flag_data_issue" ? base.omit({ reason: true }) : base;
}

/** Tool annotations: hints only, the server-side Gate stays authoritative. */
export function mcpAnnotations(action: ActionType): ToolAnnotations {
  const readOnly = { readOnlyHint: true, idempotentHint: true, openWorldHint: true };
  const local = { readOnlyHint: true, idempotentHint: true, openWorldHint: false };
  const mutating = { readOnlyHint: false, idempotentHint: false, openWorldHint: true };
  const stop = { readOnlyHint: false, idempotentHint: true, openWorldHint: false };
  switch (action) {
    case "search": case "inspect": case "read_reviews": case "verify_cart": return readOnly;
    case "compare": case "flag_data_issue": case "suggest_item": return local;
    case "add_cart": case "prepare_checkout": return mutating;
    case "stop": return stop;
    default: return mutating; // remove_cart is human-only and never exposed
  }
}

export interface ToolAnnotations {
  readOnlyHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
  destructiveHint?: boolean;
}

/** Rebuild a full Action from the model-facing tool arguments (site/domain are derived). */
export function actionFromArgs(type: ActionType, args: Record<string, unknown>): Action {
  const site = (args.site as SiteName | undefined) ?? "mock.shop";
  const reason = type === "flag_data_issue" ? (args.reason as string | undefined) ?? "记录矛盾数据" : String(args.reason);
  return { ...args, type, site, domain: SITE_DOMAINS[site], reason } as Action;
}

export function descriptionsFor(action: ActionType): string {
  return descriptions[action];
}

interface Job { action: Action; resolve: (feedback: PlannerFeedback) => void; reject: (error: Error) => void }

export interface McpBridgeOptions {
  runsRoot?: string;
  /** A fresh adapter (or factory) per run, so a run after stop/handoff starts a clean cart. */
  adapter: SiteAdapter | (() => SiteAdapter);
  profile?: Profile;
  policy?: GatePolicy;
  slowMs?: number;
}

export interface McpStatus { running: boolean; runDir?: string; state?: RunState }

/**
 * A Planner that hands each MCP tool call to the currently-running Runner, then returns the
 * Runner's PlannerFeedback back to the MCP handler. It owns the Runner lifecycle: one run stays
 * alive across tool calls, and a new run (new runs/ dir, fresh adapter) starts after the previous
 * one ends (stop, handoff, emergency stop, or error).
 *
 * It deliberately does NOT implement verifyDataIssue: flags from the external agent are recorded
 * directly (still gated on verbatim evidence), without the model re-verifier.
 */
export class McpBridgePlanner implements Planner {
  private jobs: Job[] = [];
  private current?: Job;
  private wake?: () => void;
  private running = false;
  private latestState?: RunState;
  private runDir?: string;
  private lastHistory?: PlannerFeedback[];

  constructor(private options: McpBridgeOptions) {}

  /** Hand one action to the running Runner and await its PlannerFeedback. */
  async submit(action: Action): Promise<PlannerFeedback> {
    const feedback = new Promise<PlannerFeedback>((resolve, reject) => {
      this.jobs.push({ action, resolve, reject });
    });
    this.wake?.();
    this.ensureRun();
    return feedback;
  }

  /** Snapshot for concierge_status. Never touches the Runner's next(). */
  status(): McpStatus { return { running: this.running, runDir: this.runDir, state: this.latestState }; }

  async next(history: PlannerFeedback[], signal?: AbortSignal): Promise<Action | null> {
    this.lastHistory = history;
    // The previous action was processed and the run continued: its feedback is the newest entry.
    if (this.current) this.resolveCurrent();
    const job = await this.waitForJob(signal);
    this.current = job;
    return job.action;
  }

  private resolveCurrent(state?: RunState): void {
    if (!this.current) return;
    const job = this.current;
    this.current = undefined;
    const fromHistory = this.lastHistory?.at(-1);
    if (fromHistory && fromHistory.action === job.action) job.resolve(fromHistory);
    else job.resolve(synthesize(job.action, state ?? this.latestState));
  }

  private waitForJob(signal?: AbortSignal): Promise<Job> {
    const ready = this.jobs.shift();
    if (ready) return Promise.resolve(ready);
    return new Promise<Job>((resolve, reject) => {
      const cleanup = () => { this.wake = undefined; signal?.removeEventListener("abort", onAbort); };
      const onAbort = () => { cleanup(); reject(signal?.reason ?? new Error("急停")); };
      if (signal?.aborted) { onAbort(); return; }
      signal?.addEventListener("abort", onAbort, { once: true });
      this.wake = () => {
        cleanup();
        const job = this.jobs.shift();
        if (job) resolve(job);
        else reject(new Error("bridge wake with no pending job"));
      };
    });
  }

  private ensureRun(): void {
    if (this.running) return;
    this.running = true;
    const adapter = typeof this.options.adapter === "function" ? this.options.adapter() : this.options.adapter;
    const runner = new Runner({
      planner: this,
      adapter,
      runsRoot: this.options.runsRoot ?? "runs",
      profile: this.options.profile,
      policy: this.options.policy,
      slowMs: this.options.slowMs,
      entry: "mcp",
      onState: (state) => { this.latestState = state; },
    });
    this.runDir = runner.runDir;
    runner.run()
      .then((state) => { this.latestState = state; this.onRunSettled(state); })
      .catch((error) => { this.onRunSettled(undefined, error instanceof Error ? error : new Error(String(error))); });
  }

  private onRunSettled(state?: RunState, error?: Error): void {
    this.running = false;
    if (error) {
      if (this.current) {
        const job = this.current; this.current = undefined;
        job.resolve({ action: job.action, gate: "stop", reason: error.message });
      }
    } else if (this.current) {
      this.resolveCurrent(state);
    }
    if (this.jobs.length) this.ensureRun();
  }
}

function synthesize(action: Action, state?: RunState): PlannerFeedback {
  if (action.type === "stop") return { action, gate: "allow", reason: state?.lastDecision ?? action.reason };
  if (state?.status === "waiting_for_human") {
    return { action, gate: "allow", reason: action.reason, result: { summary: "已取得交给人的结账链接（未打开）", data: state.checkoutUrl ? { checkoutUrl: state.checkoutUrl } : undefined, apiCalls: 0, estimatedUsd: 0 } };
  }
  return { action, gate: "stop", reason: state?.lastDecision ?? "运行已停止" };
}

/** Map a PlannerFeedback to an MCP tool result: Markdown text plus isError for deny/stop. */
export function feedbackToResult(feedback: PlannerFeedback): { isError: boolean; text: string } {
  const isError = feedback.gate === "deny" || feedback.gate === "stop";
  if (isError) {
    return { isError: true, text: `## ${feedback.gate === "deny" ? "被 Gate 拒绝" : "已停止"}\n\n- 动作：\`${feedback.action.type}\`\n- gate：${feedback.gate}\n- 原因：${feedback.reason}\n- 下一步：${nextStepFor(feedback)}` };
  }
  const data = feedback.result?.data;
  const lines = [
    "## 执行完成",
    "",
    `- 动作：\`${feedback.action.type}\``,
    `- gate：${feedback.gate}`,
    `- 原因：${feedback.reason}`,
  ];
  if (feedback.result?.summary) lines.push(`- 摘要：${feedback.result.summary}`);
  if (data !== undefined) {
    // Search lists are compact (inspect returns the full product), so a whole result page fits.
    const { json, omitted } = fitJson(feedback.action.type === "search" && Array.isArray(data) ? data.map(compactProduct) : data);
    lines.push("", "### 数据", "", "```json", json, "```");
    if (omitted) lines.push("", `（还有 ${omitted} 条结果太长没有显示：换一个更具体的搜索词。）`);
  }
  return { isError: false, text: lines.join("\n") };
}

export function statusMarkdown(status: McpStatus): string {
  const state = status.state;
  const lines = ["## 当前运行状态", "", `- 运行中：${status.running ? "是" : "否"}`];
  if (!state) { lines.push("- 状态：还没有运行记录"); return lines.join("\n"); }
  lines.push(`- 状态：${state.status}`);
  lines.push(`- 步骤：${state.step}`);
  if (state.lastToolCall) lines.push(`- 最近工具：${state.lastToolCall}`);
  if (state.lastDecision) lines.push(`- 最近决策：${state.lastDecision}`);
  lines.push(`- 累计花费：$${state.cumulativeCost?.estimatedUsd?.toFixed?.(6) ?? "0"}`);
  lines.push(`- 购物车：${(state.cartSnapshot ?? []).length ? JSON.stringify(state.cartSnapshot) : "空"}`);
  if (state.dataIssues?.length) lines.push(`- 数据问题：${state.dataIssues.map((item) => item.issue).join("；")}`);
  if (state.suggestions?.length) lines.push(`- 本地建议：${state.suggestions.map((s) => s.productId).join("、")}`);
  if (state.checkoutUrl) lines.push(`- 交接链接：${state.checkoutUrl}`);
  return lines.join("\n");
}

function nextStepFor(feedback: PlannerFeedback): string {
  const reason = feedback.reason ?? "";
  if (reason.includes("域名不在白名单") || reason.includes("站点未授权")) return "站点不在白名单，改用 mock.shop（site=mock.shop）";
  if (reason.includes("还没有 inspect 核实") || reason.includes("还没有 search/inspect 核实")) return "先 concierge_search + concierge_inspect 核实商品，再 concierge_add_cart";
  if (reason.includes("已经在购物车")) return "该变体已在购物车，直接 concierge_verify_cart 或 concierge_prepare_checkout";
  if (reason.includes("超过预算")) return "换一个价格更低的变体或商品，或用 concierge_status 查看预算";
  if (reason.includes("还没有 verify_cart") || reason.includes("核对不一致")) return "先 concierge_verify_cart 核对购物车，再 concierge_prepare_checkout";
  if (reason.includes("急停")) return "先由人解除急停再恢复";
  return "调用 concierge_status 查看当前状态后再决定下一步";
}

function compactProduct(item: unknown): unknown {
  if (!item || typeof item !== "object") return item;
  const p = item as { id?: unknown; title?: unknown; attributes?: unknown; seller?: unknown; variants?: unknown };
  const variants = Array.isArray(p.variants) ? p.variants.map((v: any) => ({ id: v?.id, title: v?.title, available: v?.available, price: v?.price, currency: v?.currency })) : p.variants;
  return { id: p.id, title: p.title, attributes: p.attributes, seller: p.seller, variants };
}

/**
 * Valid JSON within the size limit. A list keeps as many whole items as fit instead of being cut mid-item:
 * a cut JSON block is unreadable and would hide shop text the agent needs verbatim.
 */
function fitJson(data: unknown, max = 20000): { json: string; omitted: number } {
  const pretty = JSON.stringify(data, null, 2);
  if (pretty.length <= max) return { json: pretty, omitted: 0 };
  if (!Array.isArray(data)) return { json: JSON.stringify(data), omitted: 0 };
  const kept: unknown[] = [];
  for (const item of data) {
    if (JSON.stringify([...kept, item]).length > max) break;
    kept.push(item);
  }
  return { json: JSON.stringify(kept), omitted: data.length - kept.length };
}
