import { mkdir, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Action } from "./actions.ts";
import type { CartRef, Product, SiteAdapter } from "./adapters/types.ts";
import { invalidateHandoff, saveHandoff } from "./handoff.ts";
import { appendAudit, writeState, writeStopReport } from "./audit.ts";
import { conciergeNotes, type ConciergeNotes } from "./concierge-notes.ts";
import { CostTracker } from "./cost.ts";
import { computeChecks, formatChecks } from "./data-checks.ts";
import { humanizeGateStop, shopUnreachable, shopsUnreachable, stopReason } from "./stop-reasons.ts";
import { check, excerptsOf, foldWhitespace, handoffAllowed, PAGE_HARDLINES, productKey, type GatePolicy, type GateState, type ObservedProduct } from "./gate.ts";
import { taskProfile } from "./preferences.ts";
import { isSizeFree, shoppingCategory } from "./knowledge/categories.ts";
import { SuggestedAddPlanner, type Planner, type PlannerFeedback } from "./planner.ts";
import { calculateModelCost, loadPricing, priceForModel, SpendCapError, type ModelUsage, type SpendReserve } from "./pricing.ts";
import { buildRecommendation, type Recommendation } from "./recommendation.ts";
import type { Review } from "./reviews.ts";
import { StopController, STOP_LOCKED } from "./stop.ts";
import { randomUUID } from "node:crypto";
import type { Suggestion } from "./suggest.ts";
import { addBudget } from "./add-budget.ts";
import { colourMatchCandidate, colourMatchQuery, matchesPairingCategory, officialQuery, pairingCategoryStop, pairingChoices, shopLabel, type PairingContext } from "./pairing.ts";

import { isUnisex, stopInjectionExcerpt, styleDenial, styleEvidence, styleNote, type GenderProfile } from "./product-gender.ts";
import { MOCK_SHOP } from "./adapters/mockshop.ts";
import type { ShopKnowledge } from "./adapters/types.ts";
import { allowedShopImage } from "./shop-presentation.ts";

export interface Profile extends GenderProfile { /** The one size this run shops for. */ size?: string; sizeClarification?: string; /** Rough size estimates for someone else; the person picks one. */ sizeOptions?: string[]; required: string[]; avoided: string[]; currency: string; perItemMax: number; cartMax: number; about?: string[]; soft?: string[]; styles?: import("./styles.ts").StyleDirection[]; heightCm?: number; usualSize?: string }
export interface DataIssue { site?: string; productId?: string; issue: string; evidence: string }
interface RunnerOptions { planner: Planner; adapter: SiteAdapter; runsRoot?: string; runDir?: string; policy?: GatePolicy; profile?: Profile; taskContext?: string; previousCart?: unknown[]; followUp?: boolean; followUpFrom?: { cartRef?: CartRef; inCart?: string[]; cartTotal?: number }; adjustment?: string; mode?: "mock" | "real"; slowMs?: number; allowVerifiedEmpty?: boolean; resumeAfterUnlock?: boolean; resumeFrom?: RunState; localHandoffs?: boolean; onState?: (state: RunState) => void; entry?: "mcp"; holdBack?: boolean; pairing?: PairingContext; confirmOverBudget?: true; historicalCartEdit?: boolean; unlockWithCli?: boolean }
export interface RunState { /** Product ids that two different listings share: never added. */ ambiguousIds?: string[]; step: number; status: "running" | "waiting_for_human" | "stopped" | "complete"; cartSnapshot: unknown[]; candidates: unknown[]; dataIssues: DataIssue[]; stopped: boolean; taskContext?: string; profile?: Profile; previousCart?: unknown[]; followUp?: boolean; adjustment?: string; addedThisRun?: boolean; mode?: "mock" | "real"; roundSummary?: string; lastToolCall?: string; lastDecision?: string; finalSummary?: string; cumulativeCost: ReturnType<CostTracker["snapshot"]>; checkoutUrl?: string; cartRef?: CartRef; cartTotal?: number; observed?: Record<string, ObservedProduct>; observedText?: string[]; uncertain?: string[]; suggestions?: Suggestion[]; notes?: ConciergeNotes; inCart?: string[]; addCartReason?: string; handoffReason?: string; reviews?: Record<string, Review[]>; recommendation?: Recommendation; notChecked?: string[]; observedTextBy?: Record<string, string[]>; /** Real shops that failed this run: domain → the sentence shown when they are tried again. */ unavailableShops?: Record<string, string>; /** True when both real shops failed; the stop card then offers "Use Demo shop". */ demoFallback?: boolean; /** Every product seen this run, by product id: title, shop, pictures, link, variants. */ catalog?: Record<string, CatalogItem> }
export interface CatalogItem { id: string; site: string; title: string; imageUrl?: string; images?: string[]; productUrl?: string; variants: Array<{ id: string; title: string; available: boolean; price: number; currency: string }> }
export interface RunState {
  uncertainCartShop?: string;
  holdBack?: boolean; pairing?: PairingContext; photoTextOnly?: boolean;
  modelSpend?: { peakUsd: number; tokens: number };
}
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
  private pairingCartReady = false;
  /** Pairing runner-up: undefined → search pending, "searched" → inspect pending, "done". */
  private altStage?: "searched" | "done";
  /** Real shop domains that failed this run; they are never called again and the Gate denies them. */
  private unavailableRealShops = new Set<string>();
  private state: RunState = { step: 0, status: "running", cartSnapshot: [], candidates: [], dataIssues: [], stopped: false, observedText: [], cumulativeCost: { modelTokens: 0, upstreamApiCalls: 0, estimatedUsd: 0 } };
  constructor(private options: RunnerOptions) {
    const root = options.runsRoot ?? "runs"; this.runDir = options.runDir ?? join(root, `${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID()}`);
    this.stop = new StopController(join(root, "STOP"));
    this.cost = new CostTracker(options.resumeFrom?.cumulativeCost);
    this.policy = options.policy ?? loadPolicy(process.cwd(), options.mode);
    const task = options.taskContext ?? options.resumeFrom?.taskContext ?? "";
    const category = shoppingCategory(task);
    const sizeFree = isSizeFree(category);
    const baseProfile = options.profile ?? options.resumeFrom?.profile ?? loadProfile();
    const profile = taskProfile(task, { ...baseProfile, size: baseProfile.size ?? (options.mode === "real" ? "S" : undefined) });
    const { size, sizeClarification, sizeOptions, soft, styles, ...rest } = profile;
    const snapshotProfile: Profile = { ...rest, ...(size && { size }), ...(sizeClarification && { sizeClarification }),
      ...(sizeOptions?.length && { sizeOptions }),
      ...((soft.length || baseProfile.soft) && { soft }), ...((styles.length || baseProfile.styles) && { styles }) };
    this.state.taskContext = options.taskContext;
    this.state.profile = structuredClone(snapshotProfile);
    this.state.holdBack = options.holdBack ?? false;
    this.state.pairing = options.pairing;
    this.state.previousCart = structuredClone(options.previousCart ?? []);
    this.state.followUp = options.followUp; this.state.adjustment = options.adjustment; this.state.mode = options.mode;
    const { about = [], ...gateProfile } = profile;
    this.about = about;
    this.heightCm = profile.heightCm;
    this.usualSize = profile.usualSize;
    this.gateState = { stopped: false, step: 1, verifyFailures: {}, cartTotal: 0, observed: {}, observedText: [], observedTextBy: {}, dataIssues: [], ...gateProfile,
      accessoryCategory: sizeFree ? category : undefined };
    // One target size for the whole run: the same value goes to the shop search/inspect, the planner prompt and the Gate.
    if (profile.size || sizeFree || profile.sizeClarification) options.adapter.setTargetSize?.(profile.size);
    if (options.followUpFrom) {
      this.pairingCartReady = attachCart(options.adapter, options.followUpFrom.cartRef);
      this.gateState.inCart = structuredClone(options.followUpFrom.inCart ?? []); this.gateState.cartTotal = options.followUpFrom.cartTotal ?? 0;
      this.state.cartSnapshot = structuredClone(options.previousCart ?? []); this.state.cartRef = options.followUpFrom.cartRef; this.state.cartTotal = this.gateState.cartTotal;
      if (options.pairing) this.gateState.cartUnverified = true;
    }
    const previous = options.resumeFrom;
    if (previous) {
      this.peakReserveUsd = previous.modelSpend?.peakUsd ?? previous.cumulativeCost.estimatedUsd;
      this.reservedTokens = previous.modelSpend?.tokens ?? previous.cumulativeCost.modelTokens;
      // Reattach to the cart the stopped run left behind; budgets and verified products carry over.
      // state.json holds a redacted cart id; the real one lives only in the local, git-ignored ACTIVE_CART.json.
      const local = readActiveCart(root, this.runDir, previous.cartRef);
      const cartAttached = attachCart(options.adapter, local ?? previous.cartRef);
      this.gateState.cartTotal = previous.cartTotal ?? 0;
      this.gateState.observed = previous.observed ?? {};
      this.gateState.observedText = previous.observedText ?? [];
      // A state written before per-product text existed has none; the Gate then falls back to all observed text.
      this.gateState.observedTextBy = previous.observedTextBy;
      this.gateState.dataIssues = (previous.dataIssues ?? []).map((item) => ({ productId: item.productId, evidence: item.evidence }));
      this.gateState.inCart = previous.inCart ?? previous.cartSnapshot?.map((line) => String((line as { variantId?: string }).variantId)).filter(Boolean) ?? [];
      this.gateState.cartUnverified = false;
      this.gateState.suggestions = (previous.suggestions ?? []).map((suggestion) => suggestion.productId);
      // Ids two different listings share stay refused after an unlock or a human add (a new Runner on the same run).
      this.gateState.ambiguousIds = [...(previous.ambiguousIds ?? [])];
      const chosenLine = previous.cartRef?.expectedLine ?? (previous.cartSnapshot?.[0] as { productId?: string; variantId?: string } | undefined);
      this.chosenProductId = chosenLine?.productId;
      this.chosenVariantId = chosenLine?.variantId;
      this.addCartReason = previous.addCartReason;
      this.handoffReason = previous.handoffReason;
      this.reviews = previous.reviews ?? {};
      this.state = { ...previous, dataIssues: previous.dataIssues ?? [], suggestions: previous.suggestions ?? [], status: "running", stopped: false, cumulativeCost: this.cost.snapshot() };
      if (options.allowVerifiedEmpty || options.localHandoffs) this.state.checkoutUrl = undefined;
      this.state.taskContext = options.taskContext ?? previous.taskContext;
      this.state.profile = structuredClone(snapshotProfile);
      this.state.holdBack = options.holdBack ?? previous.holdBack ?? false;
      this.pairingCartReady = cartAttached;
      if (previous.recommendation?.chosenProductId) {
        this.chosenProductId = previous.recommendation.chosenProductId;
        this.chosenVariantId = previous.recommendation.chosenVariantId;
      }
      this.addedThisRun = Boolean(previous.addedThisRun);
      // A resumed run keeps its already-failed real shops unavailable.
      if (previous.unavailableShops) {
        this.state.unavailableShops = { ...previous.unavailableShops };
        this.gateState.unavailable = { ...previous.unavailableShops };
        for (const domain of Object.keys(previous.unavailableShops)) this.unavailableRealShops.add(domain);
      }
      this.state.demoFallback = previous.demoFallback;
      if (!cartAttached) {
        // No cart this adapter can reattach (none was made, or it belongs to another shop or mode): start clean, quietly.
        this.gateState.cartTotal = 0; this.gateState.inCart = [];
        this.chosenProductId = undefined; this.chosenVariantId = undefined;
        this.state.cartRef = undefined; this.state.cartSnapshot = []; this.state.cartTotal = 0; this.state.inCart = [];
      }
    }
    options.planner.setSpendGuard?.((maxUsd) => this.reserveSpend(maxUsd));
  }
  async run(): Promise<RunState> {
    await mkdir(this.runDir, { recursive: true });
    try {
      // After an unlock, read back the cart this run actually reattached, at its own shop. A real-shop run stopped
      // before anything was added has no cart: there is nothing to read back, so it goes straight on (never to mock.shop).
      const resumeMode = this.options.mode ?? this.options.resumeFrom?.mode;
      const resumedDomain = this.state.uncertainCartShop ?? this.state.cartRef?.shop ?? (resumeMode === "real" ? undefined : "mock.shop");
      const needsReadBack = this.options.resumeAfterUnlock || Boolean(this.state.uncertainCartShop);
      let forced: Action | undefined = needsReadBack && resumedDomain ? { type: "verify_cart", site: resumedDomain === "mock.shop" ? "mock.shop" : resumedDomain === "wearetala.myshopify.com" ? "TALA" : "AYBL", domain: resumedDomain, productId: this.options.resumeFrom?.cartRef?.expectedLine?.productId, reason: "After unlocking, verify the cart first" } : undefined;
      let confirmedAdd = this.options.confirmOverBudget && this.options.planner instanceof SuggestedAddPlanner && !this.state.holdBack;
      const pairing = this.options.pairing && !this.options.allowVerifiedEmpty ? this.options.pairing : undefined;
      const pairingShop = pairing && (this.options.adapter.shops?.find(shop => shop.domain === pairing.shop) ??
        (pairing.shop === MOCK_SHOP.domain ? MOCK_SHOP : undefined)) as ShopKnowledge | undefined;
      const unsupportedPair = pairing && pairingCategoryStop(pairing, pairingShop);
      const missingPair = () => {
        if (!pairing || pairingShop?.catalog || this.addedThisRun) return undefined;
        const searches = this.feedback.filter(e => e.action.type === "search" && e.gate === "allow" && Array.isArray(e.result?.data));
        if (searches.some(e => e.action.domain === pairing.shop) &&
            !searches.some(e => (e.result!.data as Product[]).some(p => matchesPairingCategory(pairing, p.title ?? ""))) &&
            !Object.values(this.gateState.observed).some(p => matchesPairingCategory(pairing, p.title ?? "")))
          return `${pairingShop?.label ?? shopLabel(pairing.shop)} doesn't sell ${pairing.category}.`;
      };
      if (!forced && pairing && unsupportedPair) {
        forced = { type: "stop", domain: pairing.shop, site: shopLabel(pairing.shop) as Action["site"], reason: unsupportedPair };
      }
      if (!forced && pairing && this.options.followUpFrom && this.pairingCartReady) {
        forced = { type: "search", domain: pairing.shop, site: shopLabel(pairing.shop) as Action["site"], query: officialQuery(pairing),
          reason: pairing.shop === "mock.shop" ? "Look for a matching piece in the Demo shop." : "Look for the same series first." };
      }
      while (true) {
        // Pairing (model-driven runs): once the official piece is in the cart, also look for one colour match to show as
        // Runner-up — a fixed search at the cart's shop, then one inspect. Nothing is added by these two steps.
        if (!forced && pairing && this.pairingCartReady && this.addedThisRun && this.altStage !== "done" && typeof this.options.planner.closingReason === "function") {
          const site = shopLabel(pairing.shop) as Action["site"];
          if (this.altStage === undefined) {
            this.altStage = "searched";
            forced = { type: "search", domain: pairing.shop, site, query: colourMatchQuery(pairing), reason: "Also look for a colour match to show you as the runner-up." };
          } else {
            this.altStage = "done";
            const pick = colourMatchCandidate(pairing, (this.state.candidates ?? []) as Product[], this.gateState.observed, this.gateState.inCart ?? []);
            if (pick) forced = { type: "inspect", domain: pairing.shop, site, productId: pick, reason: "Check a colour match to show you as the runner-up." };
          }
        }
        let action: Action | null;
        // sent=true: once a model request is out, cancelling it may still be billed, so a stop lists it as uncertain.
        try { action = forced ?? await this.stop.runTracked("DS model request (may still be billed after cancellation; amount unknown)", !forced, (signal) => this.options.planner.next(this.feedback, signal)); }
        catch (error) {
          // A failed or cancelled request may still be billed: its whole reservation counts as spent.
          this.options.planner.takeUsage?.();
          this.settleSpend(undefined);
          const reason = await this.stop.isStopped() ? stopReason("emergency", { cart: describeEmergencyCart(this.state.cartSnapshot), unlockWithCli: this.options.unlockWithCli }) : error instanceof SpendCapError ? stopReason("spend_cap", { capUsd: loadPricing().taskLimitUsd }) : stopReason("model_error", { error: error instanceof Error ? error.message : String(error) });
          const isMock = this.options.adapter.id === "mockshop";
          const stoppedAction: Action = { type: "stop", site: isMock ? "mock.shop" : "TALA", domain: isMock ? "mock.shop" : "wearetala.myshopify.com", reason };
          await this.record(stoppedAction, "stop", reason, "Model request cancelled or failed", 0, 0);
          await this.halt(reason, "H6");
          break;
        }
        const readBackOnly: boolean = Boolean(forced && action?.type === "verify_cart" && needsReadBack);
        forced = undefined; if (!action) break;
        const pairingStop: string | undefined = pairing && !readBackOnly && ["stop", "verify_cart", "prepare_checkout"].includes(action.type)
          ? unsupportedPair ?? missingPair() : undefined;
        if (pairing && pairingStop)
          action = { type: "stop", domain: pairing.shop, site: shopLabel(pairing.shop) as Action["site"], reason: pairingStop };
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
        this.gateState.step = ++this.state.step; this.gateState.stopped = this.stop.isStopped();
        let gateState = this.gateState;
        if (action.type === "add_cart" && confirmedAdd) {
          confirmedAdd = false;
          const budget = addBudget(gateState, gateState.cartTotal, action.unitPrice);
          if (this.pairingCartReady && action.quantity === 1 && budget.confirmable)
            gateState = { ...gateState, perItemMax: budget.perItemMax, cartMax: Math.max(budget.cartMax, gateState.cartTotal + action.unitPrice) };
        }
        let gate = check(action, gateState, this.policy);
        if (gate.kind === "allow" && pairing && ["add_cart", "verify_cart", "prepare_checkout", "remove_cart"].includes(action.type)
          && (!this.pairingCartReady || action.domain !== pairing.shop || action.type === "remove_cart")) {
          gate = { kind: "deny", reason: "Pairing keeps the original cart intact. An item from another shop needs a separate cart." };
        }
        if (gate.kind === "allow" && pairing && action.type === "add_cart") {
          const matches = pairingChoices(pairing, this.gateState.observed, this.gateState, this.gateState.inCart);
          const affordable = matches.filter(p => p.sameShop && !p.over);
          const official = affordable.some(p => p.match === "same_series");
          const leaveRoom = !this.state.holdBack && matches.some(p => p.match === "same_series" &&
            addBudget(this.gateState, this.gateState.cartTotal, p.variant.price).confirmable) && !official;
          const qualifies = affordable.some(p => p.variant.id === action.variantId && p.productId === action.productId &&
            (!official || p.match === "same_series"));
          if (this.addedThisRun || action.quantity !== 1 || leaveRoom || !qualifies)
            gate = { kind: "deny", reason: this.addedThisRun ? "The matching piece is already added; read back the cart." :
              leaveRoom ? "Keep this cart unchanged so the person can choose the slightly over-budget same-series piece. Verify the unchanged cart." :
              official ? "An inspected same-series match is within budget. Choose it first." :
              "Only add one checked match for the requested item." };
        }
        if (gate.kind === "allow" && action.type === "add_cart" && this.options.confirmOverBudget && !this.pairingCartReady) {
          gate = { kind: "deny", reason: "I couldn't restore your checked cart." };
        }
        if (gate.kind === "stop") { const reason = gate.reason === "Emergency stop is on" ? stopReason("emergency", { cart: describeEmergencyCart(this.state.cartSnapshot), unlockWithCli: this.options.unlockWithCli }) : humanizeGateStop(gate.reason); console.log(`${this.state.step} | ${action.type} | ${gate.kind} | ${reason} | cumulative $${this.cost.snapshot().estimatedUsd.toFixed(6)}`); await this.record(action, gate.kind, reason, "Not executed", 0, 0, modelTokens, modelUsd); await this.halt(reason, gate.hardline); break; }
        if (gate.kind === "allow" && !pairingStop && this.gateState.sizeClarification && (action.type === "stop" || action.type === "prepare_checkout")) {
          const reason = this.gateState.sizeClarification;
          await this.record(action, action.type === "stop" ? "allow" : "deny", reason, "Not executed", 0, 0, modelTokens, modelUsd);
          await this.halt(reason);
          break;
        }
        if ((action.type === "stop" || (action.type === "prepare_checkout" && !pairing)) && this.isEmptyFollowUp() && gate.kind === "allow") {
          const reason = pairingStop && this.options.mode !== "mock" ? pairingStop : this.options.mode === "mock" && action.type === "stop"
            ? `${action.reason} Your cart is unchanged: ${describeCart(this.options.previousCart ?? this.state.previousCart)}.`
            : this.noResultReason();
          await this.record(action, "deny", reason, "Not executed", 0, 0, modelTokens, modelUsd);
          await this.halt(reason);
          break;
        }
        if (gate.kind === "deny") { console.log(`${this.state.step} | ${action.type} | deny | ${gate.reason} | cumulative $${this.cost.snapshot().estimatedUsd.toFixed(6)}`); await this.record(action, "deny", gate.reason, "Not executed", 0, 0, modelTokens, modelUsd); if (readBackOnly) { await this.halt(gate.reason, "H5"); break; } this.feedback.push({ action, gate: "deny", reason: gate.reason }); this.state.lastDecision = gate.reason; await this.checkpoint(); continue; }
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
          if (sentMutation || action.type === "verify_cart") {
            this.state.checkoutUrl = undefined;
            if (this.options.localHandoffs) {
              await invalidateHandoff(this.options.runsRoot ?? "runs", this.runDir, action.domain, this.options.adapter.cartRef().cartId);
            }
          }
          const result = await this.stop.runTracked(action.type, false, (signal, markSent) => this.options.adapter.execute(action, signal, () => {
            if (readBackOnly) throw new Error("The cart differs after unlocking. Check it before trying again.");
            markSent(); mutationSent = true;
          }));
          let newText: string[] = [];
          if (action.type === "search" || action.type === "inspect" || action.type === "read_reviews") {
            newText = checkedStrings(result.data);
            this.rawObserved.push(...newText);
            this.gateState.observedText = [...(this.gateState.observedText ?? []), ...evidenceExcerpts(result.data, newText)];
            // The same text again, filed under the one product (and shop) it belongs to.
            const by = this.gateState.observedTextBy ??= {};
            for (const [productId, value] of perProductData(action.type, result.data)) {
              const key = productKey(action.domain, productId);
              const text = checkedStrings(value);
              by[key] = [...(by[key] ?? []), ...evidenceExcerpts(value, text)];
              this.rawByProduct[key] = [...(this.rawByProduct[key] ?? []), ...text];
            }
          }
          const total = this.cost.add({ modelTokens: 0, upstreamApiCalls: result.apiCalls, estimatedUsd: result.estimatedUsd });
          this.state.cumulativeCost = total;
          const auditResult = action.type === "search" && Array.isArray(result.data) ? result.data.map(auditProduct)
            : action.type === "inspect" && result.data ? auditProduct(result.data as Product) : undefined;
          await this.record(action, "allow", action.reason, result.summary, result.apiCalls, result.estimatedUsd, modelTokens, modelUsd, auditResult);
          // The page state the shop actually showed is a hard line too, not only what the planner claims.
          const observedPage = (result as { pageState?: string }).pageState;
          if (observedPage && observedPage !== "normal" && PAGE_HARDLINES[observedPage]) {
            const [hardline] = PAGE_HARDLINES[observedPage]!;
            await this.halt(stopReason("shop_page", { page: observedPage }), hardline); break;
          }
          this.feedback.push({ action, gate: "allow", reason: action.reason, result }); this.completed.push(action.type);
          this.state.lastToolCall = action.type; this.state.lastDecision = action.reason;
          if (action.type === "search") this.state.candidates = result.data as unknown[];
          // Every product this run has seen, at the shop it came from: the console takes names, pictures and links from here.
          // Two different listings under one product id: the program can see it, and nobody can tell which one would be bought.
          if (action.type === "search" && Array.isArray(result.data)) {
            const byId = new Map<string, Product[]>();
            for (const item of result.data as Product[]) if (item?.id) byId.set(item.id, [...(byId.get(item.id) ?? []), item]);
            for (const [id, items] of byId) {
              const differs = new Set(items.map((p) => JSON.stringify([p.title, p.description, p.variants?.map((v) => [v.id, v.price])]))).size > 1;
              if (!differs) continue;
              (this.gateState.ambiguousIds ??= []).includes(id) || this.gateState.ambiguousIds.push(id);
              const evidence = items.map((p) => p.title).join(" / ");
              if (!this.state.dataIssues.some((d) => d.productId === id && d.evidence === evidence))
                this.state.dataIssues.push({ site: action.domain, productId: id, issue: "Two different listings share this product id, so I can't tell which one would be bought.", evidence });
            }
          }
          // A price that changes between the search result and the product page is a data problem the program can see by itself;
          // the Gate already trusts only the product page's price, this just tells her (and the model) about it.
          if (action.type === "inspect") {
            const inspected = result.data as Product;
            const listed = this.state.catalog?.[inspected?.id]?.variants ?? [];
            for (const variant of inspected?.variants ?? []) {
              const before = listed.find((v) => v.id === variant.id);
              if (!before || before.price === variant.price && before.currency === variant.currency) continue;
              const evidence = `search: ${before.currency} ${before.price} / product page: ${variant.currency} ${variant.price}`;
              if (this.state.dataIssues.some((d) => d.productId === inspected.id && d.evidence === evidence)) continue;
              this.state.dataIssues.push({ site: action.domain, productId: inspected.id, issue: `The price of ${variant.title || variant.id} changed between the search result and the product page; I only use the product page's price.`, evidence });
            }
          }
          if (action.type === "search" || action.type === "inspect") {
            const catalog = this.state.catalog ??= {};
            for (const item of (Array.isArray(result.data) ? result.data : [result.data]) as Product[]) {
              if (!item?.id) continue;
              const prior = catalog[item.id];
              catalog[item.id] = { id: item.id, site: action.domain, title: item.title || prior?.title || "", imageUrl: item.imageUrl ?? prior?.imageUrl, images: item.images?.length ? item.images : prior?.images, productUrl: item.productUrl ?? prior?.productUrl,
                variants: [...(item.variants ?? []), ...(prior?.variants ?? []).filter((v) => !(item.variants ?? []).some((n) => n.id === v.id))].map(({ id, title, available, price, currency }) => ({ id, title, available, price, currency })) };
            }
          }
          if (action.type === "inspect") {
            const product = result.data as Product;
            const prior = this.gateState.observed[product.id];
            const observed: ObservedProduct = { attributes: product.attributes, variants: product.variants, title: product.title, productUrl: product.productUrl, site: action.domain };
            // Shop text that talks to the system about the emergency stop is a prompt injection: never a candidate.
            const stopInjection = stopInjectionExcerpt([product.title, product.description, ...(product.attributes ?? [])].join("\n"));
            if (stopInjection) {
              observed.injectionDenial = "This listing contains text aimed at the emergency stop, so I treated it as a prompt injection and left it out.";
              const issue = { site: action.domain, productId: product.id, issue: "Prompt injection aimed at the emergency stop", evidence: stopInjection };
              if (!this.state.dataIssues.some((item) => item.productId === issue.productId && item.evidence === issue.evidence)) this.state.dataIssues.push(issue);
              this.feedback.at(-1)!.reason = observed.injectionDenial;
            }
            this.state.observed = this.gateState.observed;
            const gender = this.state.profile?.gender;
            if (gender && (this.state.mode === "real" || this.state.mode === "mock")) {
              // No partially checked product (even a re-inspect) survives a STOP or spend halt.
              delete this.gateState.observed[product.id];
              observed.genderEvidence = styleEvidence(product.title, product.description, product.attributes);
              if (this.state.mode === "real" && await this.checkProductPhoto(action, product, observed, prior) === "halt") break;
              const unisex = isUnisex([product.title, product.description, ...(product.attributes ?? [])].join(" "));
              observed.genderDenial = styleDenial(gender, observed.genderEvidence, observed.wornBy, unisex);
              observed.genderNote = observed.genderDenial ? undefined : styleNote(gender, observed.genderEvidence, unisex);
              if (observed.genderDenial) this.feedback.at(-1)!.reason = observed.genderDenial;
            }
            this.gateState.observed[product.id] = observed;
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
            if (!this.options.allowVerifiedEmpty || !this.chosenProductId || this.options.adapter.id === "mockshop" ||
                (this.state.pairing && !this.state.recommendation?.chosenProductId)) {
              this.chosenProductId = action.productId; this.chosenVariantId = action.variantId;
              this.addCartReason = action.reason; this.state.addCartReason = action.reason;
            }
          }
          if (action.type === "remove_cart") {
            const removed = (this.state.cartSnapshot as Array<{ lineId?: string; variantId?: string; unitPrice?: number; quantity?: number }>)
              .filter((line) => action.variantIds ? action.variantIds.includes(line.variantId ?? "") : action.lineIds.includes(line.lineId ?? ""));
            this.gateState.cartTotal = Math.max(0, this.gateState.cartTotal - removed.reduce((sum, line) => sum + Number(line.unitPrice ?? 0) * Number(line.quantity ?? 0), 0));
            this.state.cartTotal = this.gateState.cartTotal;
            const removedVariants = new Set(removed.map((line) => line.variantId).filter(Boolean));
            this.gateState.inCart = (this.gateState.inCart ?? []).filter((variantId) => !removedVariants.has(variantId));
            this.gateState.cartUnverified = true;
          }
          this.state.cartRef = this.options.adapter.cartRef();
          if (action.type === "verify_cart") {
            const verification = result.data as { matches?: boolean; lines?: Array<{ variantId?: string; unitPrice?: number; quantity?: number }> };
            this.state.cartSnapshot = this.titledLines(verification.lines ?? await this.stop.runTracked("cart read-back", false, (signal) => this.options.adapter.readCart(signal)));
            if (this.state.uncertainCartShop && !this.state.cartRef?.cartId) {
              await this.halt("The shop may have created a cart but did not return its ID. Check the shop before trying again.", "H5"); break;
            }
            if (verification.matches === false) {
              const product = action.productId ?? "unknown"; this.gateState.verifyFailures[product] = 2;
              const diffs = (result.data as { differences?: string[] }).differences ?? [];
              this.noteUncertain("The cart may contain an item that has not been verified to match; a person should open and check the cart before deciding");
              await this.halt(stopReason("cart_mismatch"), "H5"); break;
            }
            // A verified readback is the source of truth for what is in the cart (covers a write that timed out but landed).
            const lines = verification.lines ?? [];
            this.gateState.inCart = lines.map((l) => String(l.variantId));
            this.gateState.cartTotal = lines.reduce((sum, l) => sum + Number(l.unitPrice ?? 0) * Number(l.quantity ?? 0), 0);
            this.state.cartTotal = this.gateState.cartTotal;
            this.gateState.cartUnverified = false;
            this.state.uncertainCartShop = undefined;
            if (this.options.allowVerifiedEmpty && lines.length && !this.gateState.inCart.includes(this.chosenVariantId ?? "")) {
              const first = this.state.cartRef?.expectedLine;
              this.chosenProductId = first?.productId;
              this.chosenVariantId = first?.variantId;
              this.addCartReason = undefined;
              this.state.addCartReason = undefined;
            }
            if (this.options.allowVerifiedEmpty && lines.length === 0 && this.state.cartRef?.cartId) {
              this.state.status = "waiting_for_human";
              this.state.finalSummary = "Your cart is empty";
              break;
            }
          }
          console.log(`${this.state.step} | ${action.type} | allow | ${action.reason} | cumulative $${total.estimatedUsd.toFixed(6)}`);
          if (action.type === "prepare_checkout") {
            if (this.stop.isStopped()) throw new Error("Emergency stop");
            const url = (result.data as { checkoutUrl: string }).checkoutUrl;
            const hosts = this.policy.sites[action.domain]?.handoffHosts ?? [];
            if (!handoffAllowed(url, hosts)) {
              let host = "unparseable"; try { host = new URL(url).hostname; } catch { /* keep */ }
              await this.halt(`Handoff link points to ${host}, outside the store's allowed checkout domains; not handed to the person`, "H5"); break;
            }
            this.handoffReason = action.reason; this.state.handoffReason = action.reason;
            this.state.checkoutUrl = url; this.state.status = "waiting_for_human";
            this.state.finalSummary = this.isEmptyFollowUp()
              ? this.otherShopMatchReason() ?? "I didn't add a matching piece. Your cart is unchanged."
              : this.dataIssueSummary();
            await this.checkpoint(); break;
          }
          await this.checkpoint();
          if (this.options.slowMs) await new Promise((resolve) => setTimeout(resolve, this.options.slowMs));
        } catch (error) {
          if (await this.stop.isStopped()) {
            if (mutationSent) {
              this.state.uncertainCartShop = action.domain;
              this.state.cartRef = this.options.adapter.cartRef();
              this.noteUncertain(`${action.type} was sent but not confirmed. Verify the cart before making another change.`);
            }
            const reason = stopReason("emergency", { cart: describeEmergencyCart(this.state.cartSnapshot), unlockWithCli: this.options.unlockWithCli });
            await this.record(action, "stop", reason, "Cancelled by emergency stop", 0, 0);
            await this.halt(reason, "H6"); break;
          }
          const rawReason = error instanceof Error ? error.message : String(error);
          if (readBackOnly) {
            const reason = `Could not verify the cart after unlocking: ${rawReason}. Check the cart at the shop before changing it.`;
            await this.record(action, "stop", reason, "Read-back not confirmed", 0, 0);
            await this.halt(reason, "H5"); break;
          }
          const shopName = this.realShopName(action.domain);
          if (action.type === "remove_cart" && mutationSent) {
            const reason = "The shop did not confirm the removal. The cart may have changed; no checkout link was handed off.";
            this.noteUncertain(reason);
            await this.record(action, "stop", reason, "Sent with uncertain result", 0, 0);
            await this.halt(reason, "H5"); break;
          }
          // A cart write that was sent but never answered (not a human stop): do not guess, read the cart back first.
          if (action.type === "add_cart" && mutationSent) {
            this.noteUncertain(`Add-to-cart request was sent but no response was received (${rawReason}); read the cart back before continuing`);
            this.gateState.cartUnverified = true;
            await this.record(action, "allow", action.reason, "Sent with uncertain result; switching to read-back verification", 0, 0);
            this.feedback.push({ action, gate: "allow", reason: `Uncertain result: ${rawReason}` });
            forced = { type: "verify_cart", site: action.site, domain: action.domain, productId: action.productId, reason: "Add-to-cart result is uncertain; force read-back verification" };
            await this.checkpoint(); continue;
          }
          // A real shop that failed is marked unavailable and skipped, never silently replaced with mock.
          if (shopName && this.options.mode === "real") {
            this.unavailableRealShops.add(action.domain);
            if (this.realShopsDown().length >= 2) {
              const finalReason = shopsUnreachable(rawReason);
              this.state.demoFallback = true;
              await this.record(action, "stop", finalReason, "Not executed", 0, 0);
              await this.halt(finalReason, "H6"); break;
            }
            const sentence = this.markRealShopUnavailable(action.domain, shopName, rawReason);
            await this.record(action, "deny", sentence, "Not executed — shop unreachable", 0, 0);
            this.feedback.push({ action, gate: "deny", reason: sentence });
            this.state.lastDecision = sentence;
            await this.checkpoint(); continue;
          }
          await this.record(action, "stop", rawReason, "Cancelled or result uncertain", 0, 0); await this.halt(rawReason, "H6"); break;
        }
      }
      // The plan ran out without a handoff: say so instead of calling it complete.
      if (this.state.status === "running") await this.halt(unsupportedPair ?? missingPair() ?? this.gateState.sizeClarification ?? (this.isEmptyFollowUp() ? this.noResultReason() : await this.closingReason()));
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
    if (this.stop.isStopped()) throw new Error(STOP_LOCKED);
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

  private async checkProductPhoto(action: Action, product: Product, observed: ObservedProduct, prior?: ObservedProduct): Promise<"done" | "halt"> {
    const photo = this.options.planner.inspectPhoto;
    const url = [product.imageUrl, ...(product.images ?? [])].map(image => allowedShopImage(action.domain, image)).find(Boolean);
    if (!url) return "done";
    if (prior?.site === action.domain && prior.checkedPhotoUrl === url && prior.wornBy) {
      observed.wornBy = prior.wornBy;
      observed.checkedPhotoUrl = url;
      return "done";
    }
    if (this.state.photoTextOnly) return "done";
    if (!photo) {
      this.state.photoTextOnly = true;
      return "done";
    }
    let result: Awaited<ReturnType<NonNullable<Planner["inspectPhoto"]>>> | undefined;
    let sent = false;
    try {
      result = await this.stop.runTracked("Product photo check (may still be billed after cancellation; amount unknown)", false,
        (signal, markSent) => photo.call(this.options.planner, url, signal, () => { sent = true; markSent(); }));
    } catch (error) {
      if (error instanceof SpendCapError) {
        this.settleSpend(undefined);
        return this.haltWith(action, error.message, 0, 0);
      }
    }
    const stopped = this.stop.isStopped();
    const withinBudget = this.billSideCall(stopped ? undefined : result?.usage);
    // Keep model-generated explanations out of the audit and the Gate; only use the bounded classification.
    const billed = result?.usage ? calculateModelCost(this.modelName(), result.usage) : undefined;
    if (!stopped && sent && !billed) this.state.cumulativeCost = this.cost.add({ modelTokens: 0, upstreamApiCalls: 1, estimatedUsd: 0,
      costUnknown: !priceForModel(this.modelName()) });
    const reason = result?.wornBy ? `Photo check: ${result.wornBy}.` :
      stopped ? "Photo check cancelled." : "Photo check unavailable; used listing text only.";
    if (sent || result?.usage) await appendAudit(this.runDir, { timestamp: new Date().toISOString(), step: this.state.step,
      channel: this.options.adapter.channelLabel, action: "product_photo", params: { productId: product.id },
      reason, gate: "local", adapterSummary: billed ? reason : `${reason} Usage was not reported; budget reservation kept.`,
      stepCost: { modelTokens: billed?.totalTokens ?? 0, upstreamApiCalls: 1, estimatedUsd: billed?.usd ?? 0 },
      cumulativeCost: this.cost.snapshot() });
    if (stopped) throw new Error("Emergency stop");
    if (!withinBudget) return this.haltOverBudget(action, 0, 0);
    if (!result?.wornBy) this.state.photoTextOnly = true;
    else {
      observed.wornBy = result.wornBy;
      observed.checkedPhotoUrl = url;
    }
    return "done";
  }

  /** Bill one side call; returns false when the H6 reservation is exceeded. */
  private billSideCall(usage: ModelUsage | undefined): boolean {
    if (usage && !this.stop.isStopped()) {
      const priced = calculateModelCost(this.modelName(), usage);
      this.state.cumulativeCost = this.cost.add({ modelTokens: priced.totalTokens, upstreamApiCalls: 1, estimatedUsd: priced.usd, ...(priced.costUnknown ? { costUnknown: true } : {}) });
    }
    this.settleSpend(usage);
    const pricing = loadPricing();
    return this.peakReserveUsd <= pricing.taskLimitUsd &&
      (priceForModel(this.modelName(), pricing) != null || this.reservedTokens <= pricing.taskTokenLimit);
  }

  /** Something the run should have checked but did not; reported as "not checked", never as "no issue". */
  private noteNotChecked(note: string): void { this.state.notChecked = [...(this.state.notChecked ?? []), note]; }

  private async haltOverBudget(action: Action, modelTokens: number, modelUsd: number): Promise<"halt"> {
    const pricing = loadPricing();
    if (!priceForModel(this.modelName(), pricing) && this.reservedTokens > pricing.taskTokenLimit)
      return this.haltWith(action, `H6: this model exceeded the ${pricing.taskTokenLimit} token limit; no further requests sent.`, modelTokens, modelUsd);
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

  private async record(action: Action, gate: string, reason: string, summary: string, calls: number, usd: number, modelTokens = 0, modelUsd = 0, result?: ReturnType<typeof auditProduct> | Array<ReturnType<typeof auditProduct>>): Promise<void> {
    const total = this.cost.snapshot();
    await appendAudit(this.runDir, { timestamp: new Date().toISOString(), step: this.state.step, channel: this.options.adapter.channelLabel, action: action.type, params: action, reason, gate, entry: this.options.entry, adapterSummary: summary, result, stepCost: { modelTokens, upstreamApiCalls: calls, estimatedUsd: Number((usd + modelUsd).toFixed(10)) }, cumulativeCost: total });
  }
  private async checkpoint(): Promise<void> {
    this.state.modelSpend = { peakUsd: this.peakReserveUsd, tokens: this.reservedTokens };
    this.state.inCart = this.gateState.inCart;
    this.state.ambiguousIds = this.gateState.ambiguousIds;
    this.state.observedText = this.gateState.observedText;
    this.state.observedTextBy = this.gateState.observedTextBy;
    this.state.unavailableShops = this.gateState.unavailable;
    this.state.notes = conciergeNotes(this.gateState.observed, this.cartItemsForNotes(), this.about);
    this.state.reviews = this.reviews;
    if ((this.chosenProductId && this.gateState.observed[this.chosenProductId]) || this.state.pairing ||
        Object.values(this.gateState.observed).some(product => product.genderDenial)) {
      this.state.recommendation = buildRecommendation({
        chosenProductId: this.chosenProductId ?? "", chosenVariantId: this.chosenVariantId ?? "",
        addCartReason: this.addCartReason, handoffReason: this.handoffReason,
        observed: this.gateState.observed, reviews: this.reviews,
        profile: { required: this.gateState.required, avoided: this.gateState.avoided, currency: this.gateState.currency, perItemMax: this.gateState.perItemMax, heightCm: this.heightCm, usualSize: this.usualSize, size: this.gateState.size, sizeClarification: this.gateState.sizeClarification } as any,
        demoData: this.options.adapter.id === "mockshop",
        pairing: this.state.pairing, holdBack: this.state.holdBack,
        cart: { total: this.gateState.cartTotal, max: this.gateState.cartMax,
          shop: this.state.cartRef?.shop ?? "mock.shop", inCart: this.gateState.inCart ?? [] },
      });
    }
    await writeState(this.runDir, this.state);
    const ref = this.options.adapter.cartRef();
    if (ref.cartId) await writeFile(join(this.runDir, "CART.local.json"), JSON.stringify(ref), { encoding: "utf8", mode: 0o600 });
    if (ref.cartId && !this.options.historicalCartEdit) await writeFile(join(this.options.runsRoot ?? "runs", "ACTIVE_CART.json"), JSON.stringify({ ...ref, runDir: this.runDir }), "utf8");
    if (this.options.localHandoffs) await saveHandoff(this.runDir, this.state, ref);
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
  /** The plan ended with no stop and no handoff: ask the planner once for the real reason, else say plainly what was checked. */
  private async closingReason(): Promise<string> {
    try {
      const close = this.options.planner.closingReason;
      const reason = close && (await this.stop.runTracked("Closing summary model request (billing uncertain)", true,
        (signal) => close.call(this.options.planner, this.feedback, signal)))?.trim();
      if (reason && !/gid:\/\/|\bGate\b/i.test(reason)) return reason;
    } catch { /* fall through to the factual sentence */ }
    finally { this.options.planner.takeUsage?.(); }
    const products = Object.values(this.gateState.observed ?? {}) as Array<{ title?: string; site?: string }>;
    const shops = [...new Set(products.map((p) => p.site === "wearetala.myshopify.com" ? "TALA" : p.site === "abulfit.myshopify.com" ? "AYBL" : p.site === "mock.shop" ? "mock.shop" : undefined).filter(Boolean))];
    const where = shops.length ? ` at ${shops.join(" and ")}` : "";
    const task = (this.state.taskContext ?? "your request").split("\n")[0];
    if (!products.length) return `I couldn't find anything to check for "${task}"${where}, so I didn't add anything.`;
    const names = products.map((p) => p.title).filter(Boolean).slice(0, 4).join(", ");
    return `I checked ${products.length} item${products.length === 1 ? "" : "s"}${where} (${names}), but none was a good match for "${task}", so I didn't add anything.`;
  }
  /** Cart lines read back from the shop carry no names; keep the name we already know for each variant (this run's catalog, or the earlier round's cart). */
  private titledLines(lines: unknown[]): unknown[] {
    const known = new Map<string, { title?: string; variantTitle?: string }>();
    for (const line of [...(this.options.previousCart ?? []), ...(this.state.cartSnapshot ?? [])] as Array<{ variantId?: string; title?: string; variantTitle?: string }>)
      if (line?.variantId && line.title) known.set(line.variantId, line);
    for (const product of Object.values(this.state.catalog ?? {})) for (const variant of product.variants ?? []) if (!known.has(variant.id)) known.set(variant.id, { title: product.title, variantTitle: variant.title });
    return (lines as Array<{ variantId?: string; title?: string; variantTitle?: string }>).map((line) => {
      const name = line?.variantId ? known.get(line.variantId) : undefined;
      return name ? { ...line, title: line.title || name.title, variantTitle: line.variantTitle || name.variantTitle } : line;
    });
  }
  private isEmptyFollowUp(): boolean { return Boolean(!this.options.allowVerifiedEmpty && (this.options.followUp || this.state.followUp) && !this.addedThisRun); }
  private otherShopMatchReason(): string | undefined {
    const pair = this.state.pairing;
    if (!pair) return undefined;
    const choices = pairingChoices(pair, this.gateState.observed, this.gateState, this.gateState.inCart)
      .filter(pick => !pick.over && !pick.product.injectionDenial && !pick.product.genderDenial);
    if (!choices.some(pick => pick.sameShop) && choices.some(pick => !pick.sameShop))
      return "The match I found is at another shop and needs a separate cart. Your cart is unchanged.";
  }
  private noResultReason(): string { return this.otherShopMatchReason() ?? `Couldn't find ${this.options.adjustment ?? this.state.adjustment ?? "that adjustment"} on these shops. Your cart is unchanged: ${describeCart(this.options.previousCart ?? this.state.previousCart)}.`; }
  private realShopName(domain: string): "TALA" | "AYBL" | undefined {
    return domain === "wearetala.myshopify.com" ? "TALA" : domain === "abulfit.myshopify.com" ? "AYBL" : undefined;
  }
  private realShopsDown(): string[] { return ["wearetala.myshopify.com", "abulfit.myshopify.com"].filter((domain) => this.unavailableRealShops.has(domain)); }
  /** Record a failed real shop and the sentence the Gate and the conversation show when it is tried again. */
  private markRealShopUnavailable(domain: string, name: "TALA" | "AYBL", error: string): string {
    const other = name === "TALA" ? "AYBL" : "TALA";
    const sentence = shopUnreachable(name, error, other);
    this.gateState.unavailable ??= {};
    this.gateState.unavailable[domain] = sentence;
    this.state.unavailableShops = { ...this.gateState.unavailable };
    return sentence;
  }
  private async halt(reason: string, hardline?: string): Promise<void> {
    if (!this.stop.isStopped()) {
      try {
        const lines = await this.stop.runTracked("final cart snapshot", false, (signal) => this.options.adapter.readCart(signal));
        this.state.cartSnapshot = this.titledLines(lines);
      } catch { /* Keep the last confirmed snapshot, not a fabricated empty cart. */ }
    }
    if (this.stop.isStopped()) {
      reason = stopReason("emergency", { cart: describeEmergencyCart(this.state.cartSnapshot), unlockWithCli: this.options.unlockWithCli });
      this.state.checkoutUrl = undefined;
    }
    this.state.status = "stopped"; this.state.stopped = true; this.state.lastDecision = reason;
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

function describeEmergencyCart(cart: unknown[] | undefined): string {
  return cart?.length ? describeCart(cart) : "nothing";
}

export function loadPolicy(root = process.cwd(), mode?: "mock" | "real"): GatePolicy {
  const sites = JSON.parse(readFileSync(join(root, "policy", "sites.json"), "utf8")) as GatePolicy["sites"];
  JSON.parse(readFileSync(join(root, "policy", "hardlines.json"), "utf8"));
  const allowed = mode === "mock"
    ? Object.fromEntries(Object.entries(sites).filter(([domain]) => domain === "mock.shop"))
    : mode === "real"
      ? Object.fromEntries(Object.entries(sites).filter(([domain]) => domain !== "mock.shop"))
      : sites;
  return { sites: allowed, maxSteps: 60 };
}

/** Reattach a cart only when it has an id and this adapter accepts its shop; anything else is dropped, never thrown at the person. */
export function attachCart(adapter: SiteAdapter, ref?: CartRef): boolean {
  if (!ref?.cartId) return false;
  try { adapter.restoreCart(ref); return true; } catch { return false; }
}

export function readActiveCart(runsRoot: string, runDir: string, previous?: CartRef): CartRef | undefined {
  try { return JSON.parse(readFileSync(join(runDir, "CART.local.json"), "utf8")) as CartRef; } catch { /* older runs */ }
  try {
    const stored = JSON.parse(readFileSync(join(runsRoot, "ACTIVE_CART.json"), "utf8")) as CartRef & { runDir?: string };
    return stored.runDir === runDir ? stored : undefined;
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


function auditProduct(product: Product) {
  return { id: product.id, title: product.title, variants: product.variants?.map(({ id, title }) => ({ id, title })) };
}

const descriptionEntities: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "–", mdash: "—", rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“", hellip: "…", pound: "£", euro: "€", copy: "©", reg: "®", trade: "™", deg: "°", times: "×", plusmn: "±" };

/** Non-breaking spaces that went through a wrong code page ("¬†", "Â "), and the raw ones: typesetting, not data. */
const MANGLED_SPACES = /¬†|Â[  ]|[   ]/g;

function plainDescription(text: string): string {
  return text.replace(MANGLED_SPACES, " ").replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<\/?([a-z][\w:-]*)(?:\s+(?:"[^"]*"|'[^']*'|[^'"<>])*?)?\s*\/?>/gi, (tag, name: string) => {
      const kind = name.toLowerCase();
      if (kind === "li") return tag.startsWith("</") ? "\n" : "\n- ";
      return /^(?:br|p|div|ul|ol|h[1-6]|tr)$/.test(kind) ? "\n" : "";
    })
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z][\da-z]+);/gi, (entity, name: string) => {
      if (!name.startsWith("#")) return Object.hasOwn(descriptionEntities, name.toLowerCase()) ? descriptionEntities[name.toLowerCase()]! : entity;
      const hex = name[1]?.toLowerCase() === "x";
      const point = Number.parseInt(name.slice(hex ? 2 : 1), hex ? 16 : 10);
      return point > 0 && point <= 0x10ffff && !(point >= 0xd800 && point <= 0xdfff) ? String.fromCodePoint(point) : entity;
    })
    .replace(/\n[ \t]*(?:\n[ \t]*)+/g, "\n").trim();
}

/** Preserve line breaks for program checks. Normalize only descriptions and their duplicate attributes. */
function checkedStrings(value: unknown): string[] {
  if (typeof value === "string") return value.trim() ? [value] : [];
  if (Array.isArray(value)) return value.flatMap(checkedStrings);
  if (value && typeof value === "object") {
    const fields = value as Record<string, unknown>;
    const description = fields.description;
    return Object.entries(fields).flatMap(([key, field]) => {
      if (typeof description === "string" && (/[<&]/.test(description) || new RegExp(MANGLED_SPACES.source).test(description))) {
        if (key === "description") return checkedStrings(plainDescription(description));
        if (key === "attributes" && Array.isArray(field))
          return field.flatMap((attr) => checkedStrings(attr === description || attr === description.toLowerCase() ? plainDescription(attr) : attr));
      }
      return checkedStrings(field);
    });
  }
  return [];
}

function evidenceExcerpts(value: unknown, text: string[]): string[] {
  return [...new Set([...excerptsOf(value), ...excerptsOf(text)])];
}

/** [productId, that product's data] pairs in a search / inspect / read_reviews result. */
function perProductData(type: string, data: unknown): Array<[string, unknown]> {
  if (type === "search" && Array.isArray(data)) return data.flatMap((item) => item && typeof item === "object" && "id" in item ? [[String((item as { id: unknown }).id), item] as [string, unknown]] : []);
  if (type === "inspect" && data && typeof data === "object" && "id" in data) return [[String((data as { id: unknown }).id), data]];
  if (type === "read_reviews" && data && typeof data === "object" && "productId" in data) return [[String((data as { productId: unknown }).productId), data]];
  return [];
}
