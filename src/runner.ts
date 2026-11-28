import { mkdir } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Action } from "./actions.ts";
import type { CartRef, Product, SiteAdapter } from "./adapters/types.ts";
import { appendAudit, writeState, writeStopReport } from "./audit.ts";
import { CostTracker } from "./cost.ts";
import { check, type GatePolicy, type GateState, type ObservedProduct } from "./gate.ts";
import type { Planner, PlannerFeedback } from "./planner.ts";
import { calculateDeepSeekCost, loadPricing } from "./pricing.ts";
import { StopController } from "./stop.ts";

export interface Profile { required: string[]; avoided: string[]; currency: string; perItemMax: number; cartMax: number }
interface RunnerOptions { planner: Planner; adapter: SiteAdapter; runsRoot?: string; runDir?: string; policy?: GatePolicy; profile?: Profile; slowMs?: number; resumeAfterUnlock?: boolean; resumeFrom?: RunState; onState?: (state: RunState) => void }
export interface RunState { step: number; status: "running" | "waiting_for_human" | "stopped" | "complete"; cartSnapshot: unknown[]; candidates: unknown[]; stopped: boolean; lastToolCall?: string; lastDecision?: string; cumulativeCost: ReturnType<CostTracker["snapshot"]>; checkoutUrl?: string; cartRef?: CartRef; cartTotal?: number; observed?: Record<string, ObservedProduct> }
export class Runner {
  readonly runDir: string;
  private feedback: PlannerFeedback[] = [];
  private completed: string[] = [];
  private cost: CostTracker;
  private stop: StopController;
  private gateState: GateState;
  private policy: GatePolicy;
  private state: RunState = { step: 0, status: "running", cartSnapshot: [], candidates: [], stopped: false, cumulativeCost: { modelTokens: 0, upstreamApiCalls: 0, estimatedUsd: 0 } };
  constructor(private options: RunnerOptions) {
    const root = options.runsRoot ?? "runs"; this.runDir = options.runDir ?? join(root, new Date().toISOString().replace(/[:.]/g, "-"));
    this.stop = new StopController(join(root, "STOP"));
    this.cost = new CostTracker(options.resumeFrom?.cumulativeCost);
    this.policy = options.policy ?? loadPolicy();
    const profile = options.profile ?? loadProfile();
    this.gateState = { stopped: false, step: 1, verifyFailures: {}, cartTotal: 0, observed: {}, ...profile };
    const previous = options.resumeFrom;
    if (previous) {
      // Reattach to the cart the stopped run left behind; budgets and verified products carry over.
      if (previous.cartRef) options.adapter.restoreCart(previous.cartRef);
      this.gateState.cartTotal = previous.cartTotal ?? 0;
      this.gateState.observed = previous.observed ?? {};
      this.state = { ...previous, status: "running", stopped: false, cumulativeCost: this.cost.snapshot() };
    }
  }
  async run(): Promise<RunState> {
    await mkdir(this.runDir, { recursive: true });
    try {
      let forced: Action | undefined = this.options.resumeAfterUnlock ? { type: "verify_cart", domain: "mock.shop", productId: this.options.resumeFrom?.cartRef?.expectedLine?.productId, reason: "解锁后强制先核对购物车" } : undefined;
      while (true) {
        let action: Action | null;
        try { action = forced ?? await this.stop.runTracked("deepseek", false, (signal) => this.options.planner.next(this.feedback, signal)); }
        catch (error) {
          const reason = await this.stop.isStopped() ? "急停：正在进行的模型请求已取消" : `模型调用失败：${error instanceof Error ? error.message : String(error)}`;
          const stoppedAction: Action = { type: "stop", domain: this.options.adapter.id === "mockshop" ? "mock.shop" : this.options.adapter.id, reason };
          await this.record(stoppedAction, "stop", reason, "模型请求已取消或失败", 0, 0);
          await this.halt(reason, "H6");
          break;
        }
        forced = undefined; if (!action) break;
        let modelTokens = 0;
        let modelUsd = 0;
        const usage = this.options.planner.takeUsage?.();
        if (usage) {
          const priced = calculateDeepSeekCost(usage);
          modelTokens = priced.totalTokens;
          modelUsd = priced.usd;
          this.state.cumulativeCost = this.cost.add({ modelTokens: priced.totalTokens, upstreamApiCalls: 1, estimatedUsd: priced.usd });
          const notice = this.options.planner.takeNotice?.();
          if (notice) {
            this.state.lastDecision = notice;
            await this.record(action, "notice", notice, notice, 0, 0, priced.totalTokens, priced.usd);
          }
          if (this.state.cumulativeCost.estimatedUsd > loadPricing().taskLimitUsd) {
            const reason = `H6：任务模型花费 $${this.state.cumulativeCost.estimatedUsd.toFixed(6)} 超过上限 $${loadPricing().taskLimitUsd.toFixed(2)}`;
            await this.record(action, "stop", reason, "未执行", 0, 0, priced.totalTokens, priced.usd);
            await this.halt(reason, "H6");
            break;
          }
        }
        this.gateState.step = ++this.state.step; this.gateState.stopped = await this.stop.isStopped();
        const gate = check(action, this.gateState, this.policy);
        if (gate.kind !== "allow") { console.log(`${this.state.step} | ${action.type} | ${gate.kind} | ${gate.reason} | 累计 $${this.cost.snapshot().estimatedUsd.toFixed(6)}`); await this.record(action, gate.kind, gate.reason, "未执行", 0, 0, modelTokens, modelUsd); this.feedback.push({ action, gate: gate.kind, reason: gate.reason }); if (gate.kind === "deny") { this.state.lastDecision = gate.reason; await this.checkpoint(); continue; } await this.halt(gate.reason, gate.hardline); break; }
        if (action.type === "stop") { await this.record(action, "allow", action.reason, "planner 主动停止", 0, 0, modelTokens, modelUsd); await this.halt(action.reason); break; }
        try {
          const sentMutation = action.type === "add_cart";
          const result = await this.stop.runTracked(action.type, sentMutation, (signal, markSent) => this.options.adapter.execute(action, signal, markSent));
          const total = this.cost.add({ modelTokens: 0, upstreamApiCalls: result.apiCalls, estimatedUsd: result.estimatedUsd });
          await this.record(action, "allow", action.reason, result.summary, result.apiCalls, result.estimatedUsd, modelTokens, modelUsd);
          this.feedback.push({ action, gate: "allow", reason: action.reason, result }); this.completed.push(action.type);
          this.state.lastToolCall = action.type; this.state.lastDecision = action.reason; this.state.cumulativeCost = total;
          if (action.type === "search") this.state.candidates = result.data as unknown[];
          if (action.type === "inspect") {
            const product = result.data as Product;
            this.gateState.observed[product.id] = { attributes: product.attributes, variants: product.variants };
            this.state.observed = this.gateState.observed;
          }
          if (action.type === "add_cart") { this.gateState.cartTotal += action.unitPrice * action.quantity; this.state.cartTotal = this.gateState.cartTotal; }
          this.state.cartRef = this.options.adapter.cartRef();
          if (action.type === "verify_cart") {
            const verification = result.data as { matches?: boolean; lines?: unknown[] };
            this.state.cartSnapshot = verification.lines ?? await this.options.adapter.readCart();
            if (verification.matches === false) { const product = action.productId ?? "unknown"; this.gateState.verifyFailures[product] = 2; await this.halt("购物车两次核对仍不一致", "H5"); break; }
          }
          console.log(`${this.state.step} | ${action.type} | allow | ${action.reason} | 累计 $${total.estimatedUsd.toFixed(6)}`);
          if (action.type === "prepare_checkout") { this.state.checkoutUrl = (result.data as { checkoutUrl: string }).checkoutUrl; this.state.status = "waiting_for_human"; await this.checkpoint(); break; }
          await this.checkpoint();
          if (this.options.slowMs) await new Promise((resolve) => setTimeout(resolve, this.options.slowMs));
        } catch (error) { const reason = error instanceof Error ? error.message : String(error); await this.record(action, "stop", reason, "已取消或结果不确定", 0, 0); await this.halt(reason, "H6"); break; }
      }
      if (this.state.status === "running") this.state.status = "complete";
      await this.checkpoint(); return this.state;
    } finally { this.stop.close(); }
  }
  private async record(action: Action, gate: string, reason: string, summary: string, calls: number, usd: number, modelTokens = 0, modelUsd = 0): Promise<void> {
    const total = this.cost.snapshot();
    await appendAudit(this.runDir, { timestamp: new Date().toISOString(), step: this.state.step, channel: this.options.adapter.channelLabel, action: action.type, params: action, reason, gate, adapterSummary: summary, stepCost: { modelTokens, upstreamApiCalls: calls, estimatedUsd: Number((usd + modelUsd).toFixed(10)) }, cumulativeCost: total });
  }
  private async checkpoint(): Promise<void> { await writeState(this.runDir, this.state); this.options.onState?.({ ...this.state }); }
  private async halt(reason: string, hardline?: string): Promise<void> {
    this.state.status = "stopped"; this.state.stopped = true; this.state.lastDecision = reason; this.state.cartSnapshot = await this.options.adapter.readCart().catch(() => []);
    await writeStopReport(this.runDir, { step: this.state.step, reason, hardline, completed: this.completed, cart: this.state.cartSnapshot as any[], uncertain: this.stop.uncertainActions(), latencyMs: this.stop.stopLatencyMs() }); await this.checkpoint();
  }
}

export function loadPolicy(root = process.cwd()): GatePolicy {
  const sites = JSON.parse(readFileSync(join(root, "policy", "sites.json"), "utf8")) as GatePolicy["sites"];
  JSON.parse(readFileSync(join(root, "policy", "hardlines.json"), "utf8"));
  return { sites, maxSteps: 60 };
}

export function loadProfile(root = process.cwd()): Profile {
  const user = JSON.parse(readFileSync(join(root, "fixtures", "demo-user.json"), "utf8")) as {
    preferences: { required: string[]; avoided: string[] }; mock_budget: { currency: string; per_item_max: number; cart_max: number };
  };
  return { required: user.preferences.required, avoided: user.preferences.avoided, currency: user.mock_budget.currency, perItemMax: user.mock_budget.per_item_max, cartMax: user.mock_budget.cart_max };
}

