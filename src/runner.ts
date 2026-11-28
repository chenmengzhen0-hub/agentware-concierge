import { mkdir, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Action } from "./actions.ts";
import type { CartRef, Product, SiteAdapter } from "./adapters/types.ts";
import { appendAudit, writeState, writeStopReport } from "./audit.ts";
import { conciergeNotes, type ConciergeNotes } from "./concierge-notes.ts";
import { CostTracker } from "./cost.ts";
import { computeChecks, formatChecks } from "./data-checks.ts";
import { check, excerptsOf, foldWhitespace, handoffAllowed, PAGE_HARDLINES, productKey, type GatePolicy, type GateState, type ObservedProduct } from "./gate.ts";
import type { Planner, PlannerFeedback } from "./planner.ts";
import { calculateModelCost, loadPricing, SpendCapError, type ModelUsage, type SpendReserve } from "./pricing.ts";
import { buildRecommendation, type Recommendation } from "./recommendation.ts";
import type { Review } from "./reviews.ts";
import { StopController } from "./stop.ts";
import type { Suggestion } from "./suggest.ts";

export interface Profile { required: string[]; avoided: string[]; currency: string; perItemMax: number; cartMax: number; about?: string[]; heightCm?: number; usualSize?: string }
export interface DataIssue { site?: string; productId?: string; issue: string; evidence: string }
interface RunnerOptions { planner: Planner; adapter: SiteAdapter; runsRoot?: string; runDir?: string; policy?: GatePolicy; profile?: Profile; taskContext?: string; previousCart?: unknown[]; followUp?: boolean; followUpFrom?: { cartRef?: CartRef; inCart?: string[]; cartTotal?: number }; adjustment?: string; mode?: "mock" | "real"; slowMs?: number; resumeAfterUnlock?: boolean; resumeFrom?: RunState; onState?: (state: RunState) => void; entry?: "mcp" }
export interface RunState { step: number; status: "running" | "waiting_for_human" | "stopped" | "complete"; cartSnapshot: unknown[]; candidates: unknown[]; dataIssues: DataIssue[]; stopped: boolean; taskContext?: string; profile?: Profile; previousCart?: unknown[]; followUp?: boolean; adjustment?: string; addedThisRun?: boolean; mode?: "mock" | "real"; roundSummary?: string; lastToolCall?: string; lastDecision?: string; finalSummary?: string; cumulativeCost: ReturnType<CostTracker["snapshot"]>; checkoutUrl?: string; cartRef?: CartRef; cartTotal?: number; observed?: Record<string, ObservedProduct>; observedText?: string[]; uncertain?: string[]; suggestions?: Suggestion[]; notes?: ConciergeNotes; inCart?: string[]; addCartReason?: string; handoffReason?: string; reviews?: Record<string, Review[]>; recommendation?: Recommendation; notChecked?: string[]; observedTextBy?: Record<string, string[]> }
export class Runner {
  readonly runDir: string;
  private feedback: PlannerFeedback[] = [];
  /** Text chunks already swept for data issues this run. */
  private swept = new Set<string>();
  /** The same shop text with line breaks kept, so tables can be checked row by row. */
  private rawObserved: string[] = [];
  /** Unfolded text per productKey(domain, productId), for checks about one product. */
  private rawByProduct: Record<string, string[]> = {};
  private completed: string[] = [];
  private cost: CostTracker;
  private peakReserveUsd = 0;
  /** Worst-case cost of model requests already sent but not yet settled against their actual usage. */
  private pendingReserveUsd = 0;
  /** Cumulative worst-case tokens reserved for models without a unit price (enforced via taskTokenLimit). */
  private reservedTokens = 0;
  /** Token ceilings of requests sent but not yet settled against their reported usage. */
  private pendingTokens = 0;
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
  private addedThisRun = false;
  private state: RunState = { step: 0, status: "running", cartSnapshot: [], candidates: [], dataIssues: [], stopped: false, observedText: [], cumulativeCost: { modelTokens: 0, upstreamApiCalls: 0, estimatedUsd: 0 } };
  constructor(private options: RunnerOptions) {
    const root = options.runsRoot ?? "runs"; this.runDir = options.runDir ?? join(root, new Date().toISOString().replace(/[:.]/g, "-"));
    this.stop = new StopController(join(root, "STOP"));
    this.cost = new CostTracker(options.resumeFrom?.cumulativeCost);
    this.policy = options.policy ?? loadPolicy();
    const profile = options.profile ?? loadProfile();
    this.state.taskContext = options.taskContext;
    this.state.profile = structuredClone(profile);
    this.state.previousCart = structuredClone(options.previousCart ?? []);
    this.state.followUp = options.followUp; this.state.adjustment = options.adjustment; this.state.mode = options.mode;
    const { about = [], ...gateProfile } = profile;
    this.about = about;
    this.heightCm = profile.heightCm;
    this.usualSize = profile.usualSize;
    this.gateState = { stopped: false, step: 1, verifyFailures: {}, cartTotal: 0, observed: {}, observedText: [], observedTextBy: {}, dataIssues: [], ...gateProfile };
    if (options.followUpFrom) {
      if (options.followUpFrom.cartRef) options.adapter.restoreCart(options.followUpFrom.cartRef);
      this.gateState.inCart = structuredClone(options.followUpFrom.inCart ?? []); this.gateState.cartTotal = options.followUpFrom.cartTotal ?? 0;
      this.state.cartSnapshot = structuredClone(options.previousCart ?? []); this.state.cartRef = options.followUpFrom.cartRef; this.state.cartTotal = this.gateState.cartTotal;
    }
    const previous = options.resumeFrom;
    if (previous) {
      // Reattach to the cart the stopped run left behind; budgets and verified products carry over.
      // state.json holds a redacted cart id; the real one lives only in the local, git-ignored ACTIVE_CART.json.
      const local = readActiveCart(root, this.runDir, previous.cartRef);
      const cartRef = local ?? previous.cartRef;
      if (cartRef) options.adapter.restoreCart(cartRef);
      this.gateState.cartTotal = previous.cartTotal ?? 0;
      this.gateState.observed = previous.observed ?? {};
      this.gateState.observedText = previous.observedText ?? [];
      // A state written before per-product text existed has none; the Gate then falls back to all observed text.
      this.gateState.observedTextBy = previous.observedTextBy;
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
      this.state.taskContext = options.taskContext ?? previous.taskContext;
      this.state.profile = structuredClone(options.profile ?? previous.profile ?? profile);
      this.addedThisRun = Boolean(previous.addedThisRun);
    }
    options.planner.setSpendGuard?.((maxUsd) => this.reserveSpend(maxUsd));
  }
  async run(): Promise<RunState> {
    await mkdir(this.runDir, { recursive: true });
    try {
      const resumedDomain = this.options.resumeFrom?.cartRef?.shop ?? "mock.shop";
      let forced: Action | undefined = this.options.resumeAfterUnlock ? { type: "verify_cart", site: resumedDomain === "mock.shop" ? "mock.shop" : resumedDomain === "wearetala.myshopify.com" ? "TALA" : "AYBL", domain: resumedDomain, productId: this.options.resumeFrom?.cartRef?.expectedLine?.productId, reason: "After unlocking, verify the cart first" } : undefined;
      while (true) {
        let action: Action | null;
        // sent=true: once a model request is out, cancelling it may still be billed, so a stop lists it as uncertain.
        try { action = forced ?? await this.stop.runTracked("DS model request (may still be billed after cancellation; amount unknown)", !forced, (signal) => this.options.planner.next(this.feedback, signal)); }
        catch (error) {
          // A failed or cancelled request may still be billed: its whole reservation counts as spent.
          this.options.planner.takeUsage?.();
          this.settleSpend(undefined);
          const reason = await this.stop.isStopped() ? "Emergency stop: in-flight model request cancelled" : error instanceof SpendCapError ? error.message : `Model call failed: ${error instanceof Error ? error.message : String(error)}`;
          const stoppedAction: Action = { type: "stop", site: "mock.shop", domain: this.options.adapter.id === "mockshop" ? "mock.shop" : "wearetala.myshopify.com", reason };
          await this.record(stoppedAction, "stop", reason, "Model request cancelled or failed", 0, 0);
          await this.halt(reason, "H6");
          break;
        }
        forced = undefined; if (!action) break;
        let modelTokens = 0;
        let modelUsd = 0;
        const usage = this.options.planner.takeUsage?.();
        if (usage) {
          const priced = calculateModelCost(this.modelName(), usage);
          modelTokens = priced.totalTokens;
          modelUsd = priced.usd;
          this.state.cumulativeCost = this.cost.add({ modelTokens: priced.totalTokens, upstreamApiCalls: 1, estimatedUsd: priced.usd, ...(priced.costUnknown ? { costUnknown: true } : {}) });
          const notice = this.options.planner.takeNotice?.();
          if (notice) {
            this.state.lastDecision = notice;
            await this.record(action, "notice", notice, notice, 0, 0, priced.totalTokens, priced.usd);
          }
          // The bill uses the actual time-of-day rate; the cap reserves at the peak rate so it never undershoots.
          this.settleSpend(usage);
          if (this.peakReserveUsd > loadPricing().taskLimitUsd) {
            const reason = `H6: task model cost reserved at peak price is $${this.peakReserveUsd.toFixed(6)}, exceeding the $${loadPricing().taskLimitUsd.toFixed(2)} limit (actual billed cost $${this.state.cumulativeCost.estimatedUsd.toFixed(6)})`;
            await this.record(action, "stop", reason, "Not executed", 0, 0, priced.totalTokens, priced.usd);
            await this.halt(reason, "H6");
            break;
          }
        } else this.settleSpend(undefined);
        this.gateState.step = ++this.state.step; this.gateState.stopped = await this.stop.isStopped();
        const gate = check(action, this.gateState, this.policy);
        if (gate.kind === "stop") { console.log(`${this.state.step} | ${action.type} | ${gate.kind} | ${gate.reason} | cumulative $${this.cost.snapshot().estimatedUsd.toFixed(6)}`); await this.record(action, gate.kind, gate.reason, "Not executed", 0, 0, modelTokens, modelUsd); await this.halt(gate.reason, gate.hardline); break; }
        if ((action.type === "prepare_checkout" || action.type === "stop") && this.isEmptyFollowUp()) {
          const reason = this.noResultReason();
          await this.record(action, "deny", reason, "Not executed", 0, 0, modelTokens, modelUsd);
          await this.halt(reason);
          break;
        }
        if (gate.kind === "deny") { console.log(`${this.state.step} | ${action.type} | deny | ${gate.reason} | cumulative $${this.cost.snapshot().estimatedUsd.toFixed(6)}`); await this.record(action, "deny", gate.reason, "Not executed", 0, 0, modelTokens, modelUsd); this.feedback.push({ action, gate: "deny", reason: gate.reason }); this.state.lastDecision = gate.reason; await this.checkpoint(); continue; }
        if (action.type === "stop") { await this.record(action, "allow", action.reason, "Planner stopped proactively", 0, 0, modelTokens, modelUsd); await this.halt(action.reason); break; }
        if (action.type === "flag_data_issue") {
          if (await this.recordFlag(action, modelTokens, modelUsd) === "halt") break;
          continue;
        }
        if (action.type === "suggest_item") {
          const suggestion: Suggestion = { site: action.site ?? "mock.shop", productId: action.productId, reason: action.reason };
          const result = { summary: "Suggestion recorded locally; nothing accessed or sent to the store", data: suggestion, apiCalls: 0, estimatedUsd: 0 };
          this.state.suggestions = [...(this.state.suggestions ?? []), suggestion];
          this.gateState.suggestions = [...(this.gateState.suggestions ?? []), action.productId];
          this.feedback.push({ action, gate: "allow", reason: action.reason, result });
          this.completed.push(action.type); this.state.lastToolCall = action.type; this.state.lastDecision = action.reason;
          await this.record(action, "allow", action.reason, result.summary, 0, 0, modelTokens, modelUsd);
          console.log(`${this.state.step} | suggest_item | allow | suggestion: ${action.reason} | cumulative $${this.cost.snapshot().estimatedUsd.toFixed(6)}`);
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
            // The same text again, filed under the one product (and shop) it belongs to.
            const by = this.gateState.observedTextBy ??= {};
            for (const [productId, value] of perProductData(action.type, result.data)) {
              const key = productKey(action.domain, productId);
              by[key] = [...(by[key] ?? []), ...excerptsOf(value)];
              this.rawByProduct[key] = [...(this.rawByProduct[key] ?? []), ...rawStrings(value)];
            }
          }
          const total = this.cost.add({ modelTokens: 0, upstreamApiCalls: result.apiCalls, estimatedUsd: result.estimatedUsd });
          await this.record(action, "allow", action.reason, result.summary, result.apiCalls, result.estimatedUsd, modelTokens, modelUsd);
          // The page state the shop actually showed is a hard line too, not only what the planner claims.
          const observedPage = (result as { pageState?: string }).pageState;
          if (observedPage && observedPage !== "normal" && PAGE_HARDLINES[observedPage]) {
            const [hardline, rule] = PAGE_HARDLINES[observedPage]!;
            await this.halt(`The store page requires ${rule}; stopped for the person`, hardline); break;
          }
          this.feedback.push({ action, gate: "allow", reason: action.reason, result }); this.completed.push(action.type);
          this.state.lastToolCall = action.type; this.state.lastDecision = action.reason; this.state.cumulativeCost = total;
          if (action.type === "search") this.state.candidates = result.data as unknown[];
          if (action.type === "inspect") {
            const product = result.data as Product;
            this.gateState.observed[product.id] = { attributes: product.attributes, variants: product.variants, title: product.title, productUrl: product.productUrl, site: action.domain };
            this.state.observed = this.gateState.observed;
          }
          if (action.type === "read_reviews") {
            const data = result.data as { productId?: string; reviews?: Review[] };
            if (data.productId && Array.isArray(data.reviews)) this.reviews[data.productId] = data.reviews;
            this.state.reviews = this.reviews;
          }
          if ((action.type === "inspect" || action.type === "read_reviews") && await this.sweep(action, newText) === "halt") break;
          if (action.type === "add_cart") {
            this.addedThisRun = true;
            this.state.addedThisRun = true;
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
              this.noteUncertain("The cart may contain an item that has not been verified to match; a person should open and check the cart before deciding");
              await this.halt(`Cart verification mismatch; stopped: ${diffs.join("; ") || "unknown difference"}`, "H5"); break;
            }
            // A verified readback is the source of truth for what is in the cart (covers a write that timed out but landed).
            const lines = verification.lines ?? [];
            this.gateState.inCart = lines.map((l) => String(l.variantId));
            this.gateState.cartTotal = lines.reduce((sum, l) => sum + Number(l.unitPrice ?? 0) * Number(l.quantity ?? 0), 0);
            this.state.cartTotal = this.gateState.cartTotal;
            this.gateState.cartUnverified = false;
          }
          console.log(`${this.state.step} | ${action.type} | allow | ${action.reason} | cumulative $${total.estimatedUsd.toFixed(6)}`);
          if (action.type === "prepare_checkout") {
            const url = (result.data as { checkoutUrl: string }).checkoutUrl;
            const hosts = this.policy.sites[action.domain]?.handoffHosts ?? [];
            if (!handoffAllowed(url, hosts)) {
              let host = "unparseable"; try { host = new URL(url).hostname; } catch { /* keep */ }
              await this.halt(`Handoff link points to ${host}, outside the store's allowed checkout domains; not handed to the person`, "H5"); break;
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
            this.noteUncertain(`Add-to-cart request was sent but no response was received (${reason}); read the cart back before continuing`);
            this.gateState.cartUnverified = true;
            await this.record(action, "allow", action.reason, "Sent with uncertain result; switching to read-back verification", 0, 0);
            this.feedback.push({ action, gate: "allow", reason: `Uncertain result: ${reason}` });
            forced = { type: "verify_cart", site: action.site, domain: action.domain, productId: action.productId, reason: "Add-to-cart result is uncertain; force read-back verification" };
            await this.checkpoint(); continue;
          }
          await this.record(action, "stop", reason, "Cancelled or result uncertain", 0, 0); await this.halt(reason, "H6"); break;
        }
      }
      // The plan ran out without a handoff: say so instead of calling it complete.
      if (this.state.status === "running") await this.halt(this.isEmptyFollowUp() ? this.noResultReason() : "Plan ended without completing checkout handoff");
      await this.checkpoint(); return this.state;
    } finally { this.stop.close(); }
  }
  private modelName(): string { return this.options.planner.modelName?.() ?? "deepseek-flash"; }

  /**
   * Called by the planner before every model request with that request's worst-case reservation. A priced
   * model reserves at its peak rate and the request is only sent while the sum stays under the USD cap; an
   * unpriced model reserves tokens and is capped by taskTokenLimit. Either way it throws before anything is sent.
   */
  private reserveSpend(reserve: SpendReserve): void {
    const pricing = loadPricing();
    if (reserve.maxUsd != null) {
      const limit = pricing.taskLimitUsd;
      if (this.peakReserveUsd + this.pendingReserveUsd + reserve.maxUsd > limit) {
        throw new SpendCapError(`H6: reserving $${reserve.maxUsd.toFixed(6)} before the request plus $${(this.peakReserveUsd + this.pendingReserveUsd).toFixed(6)} already used would exceed the $${limit.toFixed(2)} limit; request not sent`);
      }
      this.pendingReserveUsd += reserve.maxUsd;
    } else {
      const limit = pricing.taskTokenLimit;
      if (this.reservedTokens + this.pendingTokens + reserve.tokenCeiling > limit) {
        throw new SpendCapError(`H6: this model's unit price is unknown; reserving ${reserve.tokenCeiling} tokens (request bytes + 64 + max_tokens) plus ${this.reservedTokens + this.pendingTokens} already used would exceed the ${limit} limit; request not sent`);
      }
      this.pendingTokens += reserve.tokenCeiling;
    }
  }

  /**
   * Turns the reservations of the requests just made into spend: the actual usage at the peak rate when
   * the API reported it, otherwise the whole reservation (a request that was sent may still be billed).
   */
  private settleSpend(usage: ModelUsage | undefined): void {
    this.peakReserveUsd += usage ? calculateModelCost(this.modelName(), usage, new Date(), loadPricing(), true).usd : this.pendingReserveUsd;
    this.pendingReserveUsd = 0;
    // Same for the token cap of an unpriced model: actual tokens when reported, else the whole reservation.
    const reported = usage ? usage.promptTokens + usage.completionTokens : 0;
    this.reservedTokens += usage && reported > 0 ? reported : this.pendingTokens;
    this.pendingTokens = 0;
  }

  /** Bill one side call (verification or sweep); returns false when the H6 reservation is exceeded. */
  private billSideCall(usage: ModelUsage | undefined): boolean {
    if (usage) {
      const priced = calculateModelCost(this.modelName(), usage);
      this.state.cumulativeCost = this.cost.add({ modelTokens: priced.totalTokens, upstreamApiCalls: 1, estimatedUsd: priced.usd, ...(priced.costUnknown ? { costUnknown: true } : {}) });
    }
    this.settleSpend(usage);
    return this.peakReserveUsd <= loadPricing().taskLimitUsd;
  }

  /** Something the run should have checked but did not; reported as "not checked", never as "no issue". */
  private noteNotChecked(note: string): void { this.state.notChecked = [...(this.state.notChecked ?? []), note]; }

  private async haltOverBudget(action: Action, modelTokens: number, modelUsd: number): Promise<"halt"> {
    return this.haltWith(action, `H6: task model cost (including data verification) reserved at peak price is $${this.peakReserveUsd.toFixed(6)}, exceeding the $${loadPricing().taskLimitUsd.toFixed(2)} limit`, modelTokens, modelUsd);
  }

  private async haltWith(action: Action, reason: string, modelTokens: number, modelUsd: number): Promise<"halt"> {
    await this.record(action, "stop", reason, "Not executed", 0, 0, modelTokens, modelUsd);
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
      // Verify against the flagged product's own text on its own shop when the flag names one.
      const own = action.productId != null ? this.rawByProduct[productKey(action.domain, action.productId)] : undefined;
      const context = this.checkedContext((own ?? this.rawObserved).join("\n").slice(-12000));
      let verification: { confirmed: boolean; why: string; usage?: ModelUsage } | undefined;
      try {
        verification = await this.stop.runTracked("DS data verification request (may still be billed after cancellation; amount unknown)", true, (signal) => verifier.call(this.options.planner, { issue: action.issue, evidence: action.evidence, context }, signal));
      } catch (error) {
        verification = undefined;
        if (error instanceof SpendCapError) { this.settleSpend(undefined); return this.haltWith(action, error.message, modelTokens, modelUsd); }
      }
      confirmed = verification?.confirmed;
      why = verification?.why ?? "";
      if (!this.billSideCall(verification?.usage)) return this.haltOverBudget(action, modelTokens, modelUsd);
      if (confirmed === undefined) this.noteNotChecked(`could not verify a reported problem: ${action.issue}`);
    }
    if (verifier && confirmed !== true) {
      const reason = `${origin}${confirmed === false ? `Verification did not pass: ${why || "verifier gave no reason"}` : "Verification failed"}`;
      await this.record(action, "deny", reason, "Not executed", 0, 0, modelTokens, modelUsd);
      this.feedback.push({ action, gate: "deny", reason });
      this.state.lastDecision = reason;
      console.log(`${this.state.step} | flag_data_issue | deny | ${reason} | cumulative $${this.cost.snapshot().estimatedUsd.toFixed(6)}`);
      await this.checkpoint(); return "denied";
    }
    const summary = `${origin}${why ? `Data issue recorded locally (verification passed: ${why})` : "Data issue recorded locally"}; nothing accessed or sent to the store`;
    const result = { summary, data: issue, apiCalls: 0, estimatedUsd: 0 };
    this.state.dataIssues.push(issue);
    this.gateState.dataIssues = [...(this.gateState.dataIssues ?? []), { productId: action.productId, evidence: action.evidence }];
    this.feedback.push({ action, gate: "allow", reason: action.reason, result });
    this.completed.push(action.type); this.state.lastToolCall = action.type; this.state.lastDecision = action.issue;
    await this.record(action, "allow", action.issue, result.summary, 0, 0, modelTokens, modelUsd);
    console.log(`${this.state.step} | flag_data_issue | allow | ${origin}data issue: ${action.issue} | cumulative $${this.cost.snapshot().estimatedUsd.toFixed(6)}`);
    await this.checkpoint(); return "recorded";
  }

  /**
   * Multiple-answer sweep of newly observed text for the product being looked at: every category gets its own
   * verdict (written to the audit log), and every finding goes through the Gate and the verifier like a planner flag.
   */
  private async sweep(source: Action, newText: string[]): Promise<"done" | "halt"> {
    const sweeper = this.options.planner.sweepData;
    if (!sweeper) return "done";
    const productId = "productId" in source ? source.productId : undefined;
    const text = newText.filter((chunk) => chunk.length >= 80 && !this.swept.has(chunk));
    if (!text.length) return "done";
    if (this.swept.size >= 12) { this.noteNotChecked(`sweep limit reached: ${text.length} new text block(s) of ${productId ?? "this listing"} were not swept`); return "done"; }
    for (const chunk of text) this.swept.add(chunk);
    const joined = text.join("\n").slice(0, 12000);
    if (text.join("\n").length > joined.length) this.noteNotChecked(`only the first 12,000 characters of ${productId ?? "this listing"} were swept`);
    let result: Awaited<ReturnType<NonNullable<Planner["sweepData"]>>> | undefined;
    try {
      result = await this.stop.runTracked("DS category-by-category data sweep (may still be billed after cancellation; amount unknown)", true, (signal) => sweeper.call(this.options.planner, { text: joined, programChecks: formatChecks(computeChecks(joined)) }, signal));
    } catch (error) {
      result = undefined;
      if (error instanceof SpendCapError) { this.settleSpend(undefined); return this.haltWith(source, error.message, 0, 0); }
    }
    if (!this.billSideCall(result?.usage)) return this.haltOverBudget(source, 0, 0);
    if (!result) this.noteNotChecked(`sweep failed for ${productId ?? "this listing"}`);
    const verdicts = result ? Object.entries(result.categories).map(([c, v]) => `${c}=${v}`).join(", ") : "Sweep failed";
    console.log(`${this.state.step} | data_sweep | ${verdicts}`);
    let confirmedCount = 0;
    for (const finding of result?.findings ?? []) {
      const known = this.gateState.dataIssues ?? [];
      const evidence = foldWhitespace(finding.evidence);
      if (known.some((item) => { const e = foldWhitespace(item.evidence); return e.includes(evidence) || evidence.includes(e); })) continue;
      const flag = { type: "flag_data_issue" as const, site: source.site, domain: source.domain, reason: `Category sweep: ${finding.category}`, productId, issue: finding.issue, evidence: finding.evidence };
      const gate = check(flag, this.gateState, this.policy);
      if (gate.kind !== "allow") { await this.record(flag, gate.kind, `Category sweep: ${gate.reason}`, "Not executed", 0, 0); if (gate.kind === "stop") { await this.halt(gate.reason, gate.hardline); return "halt"; } continue; }
      const recorded = await this.recordFlag(flag, 0, 0, "Category sweep: ");
      if (recorded === "halt") return "halt";
      if (recorded === "recorded") confirmedCount += 1;
    }
    await appendAudit(this.runDir, { timestamp: new Date().toISOString(), step: this.state.step, channel: this.options.adapter.channelLabel, action: "data_sweep", params: { productId, confirmedCount }, reason: verdicts, gate: "local", adapterSummary: `Category sweep: ${verdicts}`, stepCost: { modelTokens: 0, upstreamApiCalls: result ? 1 : 0, estimatedUsd: 0 }, cumulativeCost: this.cost.snapshot() });
    return "done";
  }

  private async record(action: Action, gate: string, reason: string, summary: string, calls: number, usd: number, modelTokens = 0, modelUsd = 0): Promise<void> {
    const total = this.cost.snapshot();
    await appendAudit(this.runDir, { timestamp: new Date().toISOString(), step: this.state.step, channel: this.options.adapter.channelLabel, action: action.type, params: action, reason, gate, entry: this.options.entry, adapterSummary: summary, stepCost: { modelTokens, upstreamApiCalls: calls, estimatedUsd: Number((usd + modelUsd).toFixed(10)) }, cumulativeCost: total });
  }
  private async checkpoint(): Promise<void> {
    this.state.inCart = this.gateState.inCart;
    this.state.observedText = this.gateState.observedText;
    this.state.observedTextBy = this.gateState.observedTextBy;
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
    if (ref.cartId) await writeFile(join(this.options.runsRoot ?? "runs", "ACTIVE_CART.json"), JSON.stringify({ ...ref, runDir: this.runDir }), "utf8");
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
  /**
   * What the run can honestly say about the shop data. "No issue found" only when a sweep actually ran and
   * nothing was skipped; otherwise it says "not checked" and why.
   */
  private dataCheckNote(): string {
    if (!this.options.planner.sweepData) return "not checked: this planner does not sweep shop data for problems";
    if (this.state.notChecked?.length) return `not checked: ${this.state.notChecked.join("; ")}`;
    if (!this.swept.size) return "not checked: no product text was swept";
    return "No contradictory store data found";
  }
  private dataIssueSummary(): string {
    const note = this.dataCheckNote();
    if (!this.state.dataIssues.length) return note;
    const issues = `I noticed these data issues and did not rely on them: ${this.state.dataIssues.map((item) => `${item.issue} (${item.evidence})`).join("; ")}`;
    return note.startsWith("not checked") ? `${issues}. ${note}` : issues;
  }
  private isEmptyFollowUp(): boolean { return Boolean((this.options.followUp || this.state.followUp) && !this.addedThisRun); }
  private noResultReason(): string { return `Couldn't find ${this.options.adjustment ?? this.state.adjustment ?? "that adjustment"} on these shops. Your cart is unchanged: ${describeCart(this.options.previousCart ?? this.state.previousCart)}.`; }
  private async halt(reason: string, hardline?: string): Promise<void> {
    this.state.status = "stopped"; this.state.stopped = true; this.state.lastDecision = reason; this.state.cartSnapshot = await this.options.adapter.readCart().catch(() => []);
    // A stopped run says what it actually checked, never a bare "no contradictory data".
    this.state.finalSummary ??= this.dataIssueSummary();
    await writeStopReport(this.runDir, { step: this.state.step, reason, hardline, completed: this.completed, cart: this.state.cartSnapshot as any[], uncertain: [...this.stop.uncertainActions(), ...(this.state.uncertain ?? [])], dataIssues: this.state.dataIssues, dataCheck: this.dataCheckNote(), latencyMs: this.stop.stopLatencyMs(), cost: this.state.cumulativeCost }); await this.checkpoint();
  }
}

function describeCart(cart: unknown[] | undefined): string {
  const names = (cart ?? []).map((line) => {
    const item = line as { title?: string; productTitle?: string; productId?: string };
    const value = item.title ?? item.productTitle ?? item.productId;
    return value && !String(value).startsWith("gid://") ? value : undefined;
  }).filter(Boolean);
  return names.length ? names.join(", ") : "your previous items";
}

export function loadPolicy(root = process.cwd()): GatePolicy {
  const sites = JSON.parse(readFileSync(join(root, "policy", "sites.json"), "utf8")) as GatePolicy["sites"];
  JSON.parse(readFileSync(join(root, "policy", "hardlines.json"), "utf8"));
  return { sites, maxSteps: 60 };
}

function readActiveCart(runsRoot: string, runDir: string, previous?: CartRef): CartRef | undefined {
  try {
    const stored = JSON.parse(readFileSync(join(runsRoot, "ACTIVE_CART.json"), "utf8")) as CartRef & { runDir?: string };
    if (stored.runDir) return stored.runDir === runDir ? stored : undefined;
    return previous && stored.shop === previous.shop ? stored : undefined;
  } catch { return undefined; }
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

/** [productId, that product's data] pairs in a search / inspect / read_reviews result. */
function perProductData(type: string, data: unknown): Array<[string, unknown]> {
  if (type === "search" && Array.isArray(data)) return data.flatMap((item) => item && typeof item === "object" && "id" in item ? [[String((item as { id: unknown }).id), item] as [string, unknown]] : []);
  if (type === "inspect" && data && typeof data === "object" && "id" in data) return [[String((data as { id: unknown }).id), data]];
  if (type === "read_reviews" && data && typeof data === "object" && "productId" in data) return [[String((data as { productId: unknown }).productId), data]];
  return [];
}
