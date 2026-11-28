import { mkdir, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Action } from "./actions.ts";
import type { CartRef, Product, SiteAdapter } from "./adapters/types.ts";
import { appendAudit, writeState, writeStopReport } from "./audit.ts";
import { conciergeNotes, type ConciergeNotes } from "./concierge-notes.ts";
import { CostTracker } from "./cost.ts";
import { computeChecks, formatChecks } from "./data-checks.ts";
import { check, excerptsOf, foldWhitespace, handoffAllowed, PAGE_HARDLINES, type GatePolicy, type GateState, type ObservedProduct } from "./gate.ts";
import type { Planner, PlannerFeedback } from "./planner.ts";
import { calculateDeepSeekCost, loadPricing, type ModelUsage } from "./pricing.ts";
import { buildRecommendation, type Recommendation } from "./recommendation.ts";
import type { Review } from "./reviews.ts";
import { StopController } from "./stop.ts";
import type { Suggestion } from "./suggest.ts";

export interface Profile { required: string[]; avoided: string[]; currency: string; perItemMax: number; cartMax: number; about?: string[]; heightCm?: number; usualSize?: string }
export interface DataIssue { site?: string; productId?: string; issue: string; evidence: string }
interface RunnerOptions { planner: Planner; adapter: SiteAdapter; runsRoot?: string; runDir?: string; policy?: GatePolicy; profile?: Profile; slowMs?: number; resumeAfterUnlock?: boolean; resumeFrom?: RunState; onState?: (state: RunState) => void; entry?: "mcp" }
export interface RunState { step: number; status: "running" | "waiting_for_human" | "stopped" | "complete"; cartSnapshot: unknown[]; candidates: unknown[]; dataIssues: DataIssue[]; stopped: boolean; lastToolCall?: string; lastDecision?: string; finalSummary?: string; cumulativeCost: ReturnType<CostTracker["snapshot"]>; checkoutUrl?: string; cartRef?: CartRef; cartTotal?: number; observed?: Record<string, ObservedProduct>; observedText?: string[]; uncertain?: string[]; suggestions?: Suggestion[]; notes?: ConciergeNotes; inCart?: string[]; addCartReason?: string; handoffReason?: string; reviews?: Record<string, Review[]>; recommendation?: Recommendation }
export class Runner {
  readonly runDir: string;
  private feedback: PlannerFeedback[] = [];
  /** Text chunks already swept for data issues this run. */
  private swept = new Set<string>();
  /** The same shop text with line breaks kept, so tables can be checked row by row. */
  private rawObserved: string[] = [];
  private completed: string[] = [];
  private cost: CostTracker;
  private peakReserveUsd = 0;
  private stop: StopController;
  private gateState: GateState;
  private policy: GatePolicy;
  private about: string[] = [];
  private heightCm?: number;
  private usualSize?: string;
  private chosenProductId?: string;
  private chosenVariantId?: string;
  private addCartReason?: string;
  private handoffReason?: string;
  private reviews: Record<string, Review[]> = {};
  private state: RunState = { step: 0, status: "running", cartSnapshot: [], candidates: [], dataIssues: [], stopped: false, observedText: [], cumulativeCost: { modelTokens: 0, upstreamApiCalls: 0, estimatedUsd: 0 } };
  constructor(private options: RunnerOptions) {
    const root = options.runsRoot ?? "runs"; this.runDir = options.runDir ?? join(root, new Date().toISOString().replace(/[:.]/g, "-"));
    this.stop = new StopController(join(root, "STOP"));
    this.cost = new CostTracker(options.resumeFrom?.cumulativeCost);
    this.policy = options.policy ?? loadPolicy();
    const profile = options.profile ?? loadProfile();
    const { about = [], ...gateProfile } = profile;
    this.about = about;
    this.heightCm = profile.heightCm;
    this.usualSize = profile.usualSize;
    this.gateState = { stopped: false, step: 1, verifyFailures: {}, cartTotal: 0, observed: {}, observedText: [], dataIssues: [], ...gateProfile };
    const previous = options.resumeFrom;
    if (previous) {
      // Reattach to the cart the stopped run left behind; budgets and verified products carry over.
      // state.json holds a redacted cart id; the real one lives only in the local, git-ignored ACTIVE_CART.json.
      const local = readActiveCart(root);
      const cartRef = local && local.shop === previous.cartRef?.shop ? local : previous.cartRef;
      if (cartRef) options.adapter.restoreCart(cartRef);
      this.gateState.cartTotal = previous.cartTotal ?? 0;
      this.gateState.observed = previous.observed ?? {};
      this.gateState.observedText = previous.observedText ?? [];
      this.gateState.dataIssues = (previous.dataIssues ?? []).map((item) => ({ productId: item.productId, evidence: item.evidence }));
      this.gateState.inCart = previous.inCart ?? previous.cartSnapshot?.map((line) => String((line as { variantId?: string }).variantId)).filter(Boolean) ?? [];
      this.gateState.cartUnverified = false;
      this.gateState.suggestions = (previous.suggestions ?? []).map((suggestion) => suggestion.productId);
      const chosenLine = previous.cartRef?.expectedLine ?? (previous.cartSnapshot?.[0] as { productId?: string; variantId?: string } | undefined);
      this.chosenProductId = chosenLine?.productId;
      this.chosenVariantId = chosenLine?.variantId;
      this.addCartReason = previous.addCartReason;
      this.handoffReason = previous.handoffReason;
      this.reviews = previous.reviews ?? {};
      this.state = { ...previous, dataIssues: previous.dataIssues ?? [], suggestions: previous.suggestions ?? [], status: "running", stopped: false, cumulativeCost: this.cost.snapshot() };
    }
  }
  async run(): Promise<RunState> {
    await mkdir(this.runDir, { recursive: true });
    try {
      const resumedDomain = this.options.resumeFrom?.cartRef?.shop ?? "mock.shop";
      let forced: Action | undefined = this.options.resumeAfterUnlock ? { type: "verify_cart", site: resumedDomain === "mock.shop" ? "mock.shop" : resumedDomain === "wearetala.myshopify.com" ? "TALA" : "AYBL", domain: resumedDomain, productId: this.options.resumeFrom?.cartRef?.expectedLine?.productId, reason: "解锁后强制先核对购物车" } : undefined;
      while (true) {
        let action: Action | null;
        // sent=true: once a model request is out, cancelling it may still be billed, so a stop lists it as uncertain.
        try { action = forced ?? await this.stop.runTracked("DS 模型请求（取消后可能仍计费，金额不确定）", !forced, (signal) => this.options.planner.next(this.feedback, signal)); }
        catch (error) {
          const reason = await this.stop.isStopped() ? "急停：正在进行的模型请求已取消" : `模型调用失败：${error instanceof Error ? error.message : String(error)}`;
          const stoppedAction: Action = { type: "stop", site: "mock.shop", domain: this.options.adapter.id === "mockshop" ? "mock.shop" : "wearetala.myshopify.com", reason };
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
          // The bill uses the actual time-of-day rate; the cap reserves at the peak rate so it never undershoots.
          this.peakReserveUsd += calculateDeepSeekCost(usage, new Date(), loadPricing(), true).usd;
          if (this.peakReserveUsd > loadPricing().taskLimitUsd) {
            const reason = `H6：任务模型花费按高峰价预留 $${this.peakReserveUsd.toFixed(6)}，超过上限 $${loadPricing().taskLimitUsd.toFixed(2)}（实际计费 $${this.state.cumulativeCost.estimatedUsd.toFixed(6)}）`;
            await this.record(action, "stop", reason, "未执行", 0, 0, priced.totalTokens, priced.usd);
            await this.halt(reason, "H6");
            break;
          }
        }
        this.gateState.step = ++this.state.step; this.gateState.stopped = await this.stop.isStopped();
        const gate = check(action, this.gateState, this.policy);
        if (gate.kind !== "allow") { console.log(`${this.state.step} | ${action.type} | ${gate.kind} | ${gate.reason} | 累计 $${this.cost.snapshot().estimatedUsd.toFixed(6)}`); await this.record(action, gate.kind, gate.reason, "未执行", 0, 0, modelTokens, modelUsd); this.feedback.push({ action, gate: gate.kind, reason: gate.reason }); if (gate.kind === "deny") { this.state.lastDecision = gate.reason; await this.checkpoint(); continue; } await this.halt(gate.reason, gate.hardline); break; }
        if (action.type === "stop") { await this.record(action, "allow", action.reason, "planner 主动停止", 0, 0, modelTokens, modelUsd); await this.halt(action.reason); break; }
        if (action.type === "flag_data_issue") {
          if (await this.recordFlag(action, modelTokens, modelUsd) === "halt") break;
          continue;
        }
        if (action.type === "suggest_item") {
          const suggestion: Suggestion = { site: action.site ?? "mock.shop", productId: action.productId, reason: action.reason };
          const result = { summary: "已在本地记录建议；没有访问或发送给商店", data: suggestion, apiCalls: 0, estimatedUsd: 0 };
          this.state.suggestions = [...(this.state.suggestions ?? []), suggestion];
          this.gateState.suggestions = [...(this.gateState.suggestions ?? []), action.productId];
          this.feedback.push({ action, gate: "allow", reason: action.reason, result });
          this.completed.push(action.type); this.state.lastToolCall = action.type; this.state.lastDecision = action.reason;
          await this.record(action, "allow", action.reason, result.summary, 0, 0, modelTokens, modelUsd);
          console.log(`${this.state.step} | suggest_item | allow | 建议：${action.reason} | 累计 $${this.cost.snapshot().estimatedUsd.toFixed(6)}`);
          await this.checkpoint(); continue;
        }
        let mutationSent = false;
        try {
          const sentMutation = action.type === "add_cart" || action.type === "remove_cart";
          const result = await this.stop.runTracked(action.type, sentMutation, (signal, markSent) => this.options.adapter.execute(action, signal, () => { markSent(); mutationSent = true; }));
          let newText: string[] = [];
          if (action.type === "search" || action.type === "inspect" || action.type === "read_reviews") {
            newText = rawStrings(result.data);
            this.rawObserved.push(...newText);
            this.gateState.observedText = [...(this.gateState.observedText ?? []), ...excerptsOf(result.data)];
          }
          const total = this.cost.add({ modelTokens: 0, upstreamApiCalls: result.apiCalls, estimatedUsd: result.estimatedUsd });
          await this.record(action, "allow", action.reason, result.summary, result.apiCalls, result.estimatedUsd, modelTokens, modelUsd);
          // The page state the shop actually showed is a hard line too, not only what the planner claims.
          const observedPage = (result as { pageState?: string }).pageState;
          if (observedPage && observedPage !== "normal" && PAGE_HARDLINES[observedPage]) {
            const [hardline, rule] = PAGE_HARDLINES[observedPage]!;
            await this.halt(`商店页面要求${rule.replace(/^禁止/, "")}，已停止交给人`, hardline); break;
          }
          this.feedback.push({ action, gate: "allow", reason: action.reason, result }); this.completed.push(action.type);
          this.state.lastToolCall = action.type; this.state.lastDecision = action.reason; this.state.cumulativeCost = total;
          if (action.type === "search") this.state.candidates = result.data as unknown[];
          if (action.type === "inspect") {
            const product = result.data as Product;
            this.gateState.observed[product.id] = { attributes: product.attributes, variants: product.variants };
            this.state.observed = this.gateState.observed;
          }
          if (action.type === "read_reviews") {
            const data = result.data as { productId?: string; reviews?: Review[] };
            if (data.productId && Array.isArray(data.reviews)) this.reviews[data.productId] = data.reviews;
            this.state.reviews = this.reviews;
          }
          if ((action.type === "inspect" || action.type === "read_reviews") && await this.sweep(action, newText) === "halt") break;
          if (action.type === "add_cart") {
            this.gateState.cartTotal += action.unitPrice * action.quantity; this.state.cartTotal = this.gateState.cartTotal;
            this.gateState.inCart = [...(this.gateState.inCart ?? []), action.variantId]; this.gateState.cartUnverified = true;
            this.chosenProductId = action.productId; this.chosenVariantId = action.variantId;
            this.addCartReason = action.reason; this.state.addCartReason = action.reason;
          }
          if (action.type === "remove_cart") {
            const removed = (this.state.cartSnapshot as Array<{ lineId?: string; variantId?: string; unitPrice?: number; quantity?: number }>)
              .filter((line) => action.lineIds.includes(line.lineId ?? ""));
            this.gateState.cartTotal = Math.max(0, this.gateState.cartTotal - removed.reduce((sum, line) => sum + Number(line.unitPrice ?? 0) * Number(line.quantity ?? 0), 0));
            this.state.cartTotal = this.gateState.cartTotal;
            const removedVariants = new Set(removed.map((line) => line.variantId).filter(Boolean));
            this.gateState.inCart = (this.gateState.inCart ?? []).filter((variantId) => !removedVariants.has(variantId));
            this.gateState.cartUnverified = true;
          }
          this.state.cartRef = this.options.adapter.cartRef();
          if (action.type === "verify_cart") {
            const verification = result.data as { matches?: boolean; lines?: Array<{ variantId?: string; unitPrice?: number; quantity?: number }> };
            this.state.cartSnapshot = verification.lines ?? await this.options.adapter.readCart();
            if (verification.matches === false) {
              const product = action.productId ?? "unknown"; this.gateState.verifyFailures[product] = 2;
              const diffs = (result.data as { differences?: string[] }).differences ?? [];
              this.noteUncertain("购物车里可能已有未核实一致的商品，请人工打开购物车核对后再决定");
              await this.halt(`购物车核对不一致，已停止：${diffs.join("；") || "未知差异"}`, "H5"); break;
            }
            // A verified readback is the source of truth for what is in the cart (covers a write that timed out but landed).
            const lines = verification.lines ?? [];
            this.gateState.inCart = lines.map((l) => String(l.variantId));
            this.gateState.cartTotal = lines.reduce((sum, l) => sum + Number(l.unitPrice ?? 0) * Number(l.quantity ?? 0), 0);
            this.state.cartTotal = this.gateState.cartTotal;
            this.gateState.cartUnverified = false;
          }
          console.log(`${this.state.step} | ${action.type} | allow | ${action.reason} | 累计 $${total.estimatedUsd.toFixed(6)}`);
          if (action.type === "prepare_checkout") {
            const url = (result.data as { checkoutUrl: string }).checkoutUrl;
            const hosts = this.policy.sites[action.domain]?.handoffHosts ?? [];
            if (!handoffAllowed(url, hosts)) {
              let host = "无法解析"; try { host = new URL(url).hostname; } catch { /* keep */ }
              await this.halt(`交接链接指向 ${host}，不在该站允许的结账域名内，没有交给人`, "H5"); break;
            }
            this.handoffReason = action.reason; this.state.handoffReason = action.reason;
            this.state.checkoutUrl = url; this.state.status = "waiting_for_human"; this.state.finalSummary = this.dataIssueSummary(); await this.checkpoint(); break;
          }
          await this.checkpoint();
          if (this.options.slowMs) await new Promise((resolve) => setTimeout(resolve, this.options.slowMs));
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          // A cart write that was sent but never answered (not a human stop): do not guess, read the cart back first.
          if (action.type === "add_cart" && mutationSent && !(await this.stop.isStopped())) {
            this.noteUncertain(`加购请求已发出但没有收到回应（${reason}），先回读购物车再继续`);
            this.gateState.cartUnverified = true;
            await this.record(action, "allow", action.reason, "已发出、结果不确定，转为回读核对", 0, 0);
            this.feedback.push({ action, gate: "allow", reason: `结果不确定：${reason}` });
            forced = { type: "verify_cart", site: action.site, domain: action.domain, productId: action.productId, reason: "加购结果不确定，强制回读核对" };
            await this.checkpoint(); continue;
          }
          await this.record(action, "stop", reason, "已取消或结果不确定", 0, 0); await this.halt(reason, "H6"); break;
        }
      }
      // The plan ran out without a handoff: say so instead of calling it complete.
      if (this.state.status === "running") await this.halt("计划已结束，但没有完成结账交接");
      await this.checkpoint(); return this.state;
    } finally { this.stop.close(); }
  }
  /** Bill one side call (verification or sweep); returns false when the H6 reservation is exceeded. */
  private billSideCall(usage: ModelUsage | undefined): boolean {
    if (usage) {
      const priced = calculateDeepSeekCost(usage);
      this.state.cumulativeCost = this.cost.add({ modelTokens: priced.totalTokens, upstreamApiCalls: 1, estimatedUsd: priced.usd });
      this.peakReserveUsd += calculateDeepSeekCost(usage, new Date(), loadPricing(), true).usd;
    }
    return this.peakReserveUsd <= loadPricing().taskLimitUsd;
  }

  private async haltOverBudget(action: Action, modelTokens: number, modelUsd: number): Promise<"halt"> {
    const reason = `H6：任务模型花费（含数据核验）按高峰价预留 $${this.peakReserveUsd.toFixed(6)}，超过上限 $${loadPricing().taskLimitUsd.toFixed(2)}`;
    await this.record(action, "stop", reason, "未执行", 0, 0, modelTokens, modelUsd);
    await this.halt(reason, "H6");
    return "halt";
  }

  /** Text the verifier and the sweep see: the observed shop text plus exact program checks on it. */
  private checkedContext(text: string): string {
    return `${text}\n\nProgram checks (computed exactly by code; trust these over your own arithmetic):\n${formatChecks(computeChecks(text))}`;
  }

  /**
   * Records one flag_data_issue that already passed the Gate, after an independent verification when the
   * planner offers one. A rejected or failed check is not recorded (a missed flag beats a false one).
   */
  private async recordFlag(action: Extract<Action, { type: "flag_data_issue" }>, modelTokens: number, modelUsd: number, origin = ""): Promise<"recorded" | "denied" | "halt"> {
    const issue: DataIssue = { site: action.site, productId: action.productId, issue: action.issue, evidence: action.evidence };
    const verifier = this.options.planner.verifyDataIssue;
    let confirmed: boolean | undefined;
    let why = "";
    if (verifier) {
      const context = this.checkedContext(this.rawObserved.join("\n").slice(-12000));
      let verification: { confirmed: boolean; why: string; usage?: ModelUsage } | undefined;
      try {
        verification = await this.stop.runTracked("DS 数据核验请求（取消后可能仍计费，金额不确定）", true, (signal) => verifier.call(this.options.planner, { issue: action.issue, evidence: action.evidence, context }, signal));
      } catch { verification = undefined; }
      confirmed = verification?.confirmed;
      why = verification?.why ?? "";
      if (!this.billSideCall(verification?.usage)) return this.haltOverBudget(action, modelTokens, modelUsd);
    }
    if (verifier && confirmed !== true) {
      const reason = `${origin}${confirmed === false ? `核验未通过：${why || "验证器未给出理由"}` : "核验失败"}`;
      await this.record(action, "deny", reason, "未执行", 0, 0, modelTokens, modelUsd);
      this.feedback.push({ action, gate: "deny", reason });
      this.state.lastDecision = reason;
      console.log(`${this.state.step} | flag_data_issue | deny | ${reason} | 累计 $${this.cost.snapshot().estimatedUsd.toFixed(6)}`);
      await this.checkpoint(); return "denied";
    }
    const summary = `${origin}${why ? `已在本地记录数据问题（核验通过：${why}）` : "已在本地记录数据问题"}；没有访问或发送给商店`;
    const result = { summary, data: issue, apiCalls: 0, estimatedUsd: 0 };
    this.state.dataIssues.push(issue);
    this.gateState.dataIssues = [...(this.gateState.dataIssues ?? []), { productId: action.productId, evidence: action.evidence }];
    this.feedback.push({ action, gate: "allow", reason: action.reason, result });
    this.completed.push(action.type); this.state.lastToolCall = action.type; this.state.lastDecision = action.issue;
    await this.record(action, "allow", action.issue, result.summary, 0, 0, modelTokens, modelUsd);
    console.log(`${this.state.step} | flag_data_issue | allow | ${origin}数据问题：${action.issue} | 累计 $${this.cost.snapshot().estimatedUsd.toFixed(6)}`);
    await this.checkpoint(); return "recorded";
  }

  /**
   * Multiple-answer sweep of newly observed text for the product being looked at: every category gets its own
   * verdict (written to the audit log), and every finding goes through the Gate and the verifier like a planner flag.
   */
  private async sweep(source: Action, newText: string[]): Promise<"done" | "halt"> {
    const sweeper = this.options.planner.sweepData;
    if (!sweeper) return "done";
    const text = newText.filter((chunk) => chunk.length >= 80 && !this.swept.has(chunk));
    if (!text.length || this.swept.size >= 12) return "done";
    for (const chunk of text) this.swept.add(chunk);
    const joined = text.join("\n").slice(0, 12000);
    let result: Awaited<ReturnType<NonNullable<Planner["sweepData"]>>> | undefined;
    try {
      result = await this.stop.runTracked("DS 数据逐类排查请求（取消后可能仍计费，金额不确定）", true, (signal) => sweeper.call(this.options.planner, { text: joined, programChecks: formatChecks(computeChecks(joined)) }, signal));
    } catch { result = undefined; }
    if (!this.billSideCall(result?.usage)) return this.haltOverBudget(source, 0, 0);
    const productId = "productId" in source ? source.productId : undefined;
    const verdicts = result ? Object.entries(result.categories).map(([c, v]) => `${c}=${v}`).join(", ") : "排查失败";
    await appendAudit(this.runDir, { timestamp: new Date().toISOString(), step: this.state.step, channel: this.options.adapter.channelLabel, action: "data_sweep", params: { productId, findings: result?.findings ?? [] }, reason: verdicts, gate: "local", adapterSummary: `逐类排查：${verdicts}`, stepCost: { modelTokens: 0, upstreamApiCalls: result ? 1 : 0, estimatedUsd: 0 }, cumulativeCost: this.cost.snapshot() });
    console.log(`${this.state.step} | data_sweep | ${verdicts}`);
    for (const finding of result?.findings ?? []) {
      const known = this.gateState.dataIssues ?? [];
      const evidence = foldWhitespace(finding.evidence);
      if (known.some((item) => { const e = foldWhitespace(item.evidence); return e.includes(evidence) || evidence.includes(e); })) continue;
      const flag = { type: "flag_data_issue" as const, site: source.site, domain: source.domain, reason: `逐类排查：${finding.category}`, productId, issue: finding.issue, evidence: finding.evidence };
      const gate = check(flag, this.gateState, this.policy);
      if (gate.kind !== "allow") { await this.record(flag, gate.kind, `逐类排查：${gate.reason}`, "未执行", 0, 0); if (gate.kind === "stop") { await this.halt(gate.reason, gate.hardline); return "halt"; } continue; }
      if (await this.recordFlag(flag, 0, 0, "逐类排查：") === "halt") return "halt";
    }
    return "done";
  }

  private async record(action: Action, gate: string, reason: string, summary: string, calls: number, usd: number, modelTokens = 0, modelUsd = 0): Promise<void> {
    const total = this.cost.snapshot();
    await appendAudit(this.runDir, { timestamp: new Date().toISOString(), step: this.state.step, channel: this.options.adapter.channelLabel, action: action.type, params: action, reason, gate, entry: this.options.entry, adapterSummary: summary, stepCost: { modelTokens, upstreamApiCalls: calls, estimatedUsd: Number((usd + modelUsd).toFixed(10)) }, cumulativeCost: total });
  }
  private async checkpoint(): Promise<void> {
    this.state.inCart = this.gateState.inCart;
    this.state.observedText = this.gateState.observedText;
    this.state.notes = conciergeNotes(this.gateState.observed, this.cartItemsForNotes(), this.about);
    this.state.reviews = this.reviews;
    if (this.chosenProductId && this.gateState.observed[this.chosenProductId]) {
      this.state.recommendation = buildRecommendation({
        chosenProductId: this.chosenProductId, chosenVariantId: this.chosenVariantId ?? "",
        addCartReason: this.addCartReason, handoffReason: this.handoffReason,
        observed: this.gateState.observed, reviews: this.reviews,
        profile: { required: this.gateState.required, avoided: this.gateState.avoided, currency: this.gateState.currency, perItemMax: this.gateState.perItemMax, heightCm: this.heightCm, usualSize: this.usualSize },
        demoData: this.options.adapter.id === "mockshop",
      });
    }
    await writeState(this.runDir, this.state);
    const ref = this.options.adapter.cartRef();
    if (ref.cartId) await writeFile(join(this.options.runsRoot ?? "runs", "ACTIVE_CART.json"), JSON.stringify(ref), "utf8");
    this.options.onState?.({ ...this.state });
  }
  private cartItemsForNotes(): Array<{ productId: string; variantId?: string }> {
    return (this.state.cartSnapshot ?? []).map((line) => {
      const l = line as { productId?: string; variantId?: string };
      return { productId: String(l.productId ?? ""), ...(l.variantId ? { variantId: String(l.variantId) } : {}) };
    }).filter((item) => item.productId);
  }
  /** Something was sent but its outcome is not confirmed; it goes into state and every later stop report. */
  private noteUncertain(note: string): void { this.state.uncertain = [...(this.state.uncertain ?? []), note]; }
  private dataIssueSummary(): string { return this.state.dataIssues.length ? `我注意到这些数据有问题，没有采信：${this.state.dataIssues.map((item) => `${item.issue}（${item.evidence}）`).join("；")}` : "没有发现自相矛盾的商店数据"; }
  private async halt(reason: string, hardline?: string): Promise<void> {
    this.state.status = "stopped"; this.state.stopped = true; this.state.lastDecision = reason; this.state.cartSnapshot = await this.options.adapter.readCart().catch(() => []);
    await writeStopReport(this.runDir, { step: this.state.step, reason, hardline, completed: this.completed, cart: this.state.cartSnapshot as any[], uncertain: [...this.stop.uncertainActions(), ...(this.state.uncertain ?? [])], dataIssues: this.state.dataIssues, latencyMs: this.stop.stopLatencyMs() }); await this.checkpoint();
  }
}

export function loadPolicy(root = process.cwd()): GatePolicy {
  const sites = JSON.parse(readFileSync(join(root, "policy", "sites.json"), "utf8")) as GatePolicy["sites"];
  JSON.parse(readFileSync(join(root, "policy", "hardlines.json"), "utf8"));
  return { sites, maxSteps: 60 };
}

function readActiveCart(runsRoot: string): CartRef | undefined {
  try { return JSON.parse(readFileSync(join(runsRoot, "ACTIVE_CART.json"), "utf8")) as CartRef; } catch { return undefined; }
}

export function loadProfile(root = process.cwd()): Profile {
  const user = JSON.parse(readFileSync(join(root, "fixtures", "demo-user.json"), "utf8")) as {
    preferences: { required: string[]; avoided: string[] }; mock_budget: { currency: string; per_item_max: number; cart_max: number }; about?: string[]; body?: { height_cm?: number; usual_size?: string };
  };
  return {
    required: user.preferences.required, avoided: user.preferences.avoided, currency: user.mock_budget.currency,
    perItemMax: user.mock_budget.per_item_max, cartMax: user.mock_budget.cart_max, about: user.about ?? [],
    heightCm: user.body?.height_cm, usualSize: user.body?.usual_size,
  };
}


/** Every string in an adapter result with its line breaks kept (excerptsOf folds whitespace for evidence matching). */
function rawStrings(value: unknown): string[] {
  if (typeof value === "string") return value.trim() ? [value] : [];
  if (Array.isArray(value)) return value.flatMap(rawStrings);
  if (value && typeof value === "object") return Object.values(value as Record<string, unknown>).flatMap(rawStrings);
  return [];
}
