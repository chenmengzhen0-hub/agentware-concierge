import * as z from "zod/v4";
import { actionSchemas, SITE_DOMAINS, type Action, type ActionType, type SiteName } from "./actions.ts";
import type { SiteAdapter } from "./adapters/types.ts";
import type { GatePolicy } from "./gate.ts";
import type { Planner, PlannerFeedback } from "./planner.ts";
import { Runner, type Profile, type RunState } from "./runner.ts";
import { descriptions } from "./tools.ts";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { STOP_LOCKED } from "./stop.ts";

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
  const reason = type === "flag_data_issue" ? (args.reason as string | undefined) ?? "Record conflicting data" : String(args.reason);
  return { ...args, type, site, domain: SITE_DOMAINS[site], reason } as Action;
}

export function descriptionsFor(action: ActionType): string {
  return descriptions[action];
}

interface Job { action: Action; resolve: (feedback: PlannerFeedback) => void; reject: (error: Error) => void }

export interface McpBridgeOptions {
  runsRoot?: string;
  mode?: "mock" | "real";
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
    if (this.isLocked()) return { action, gate: "stop", reason: STOP_LOCKED };
    const feedback = new Promise<PlannerFeedback>((resolve, reject) => {
      this.jobs.push({ action, resolve, reject });
    });
    this.wake?.();
    this.ensureRun();
    const result = await feedback;
    return action.type === "prepare_checkout" && result.gate === "allow" ? {
      ...result, result: { ...result.result!, data: undefined, summary: "Checkout is ready in the local console (not opened)." },
    } : result;
  }

  /** Snapshot for concierge_status. Never touches the Runner's next(). */
  status(): McpStatus {
    const state = this.latestState && { ...this.latestState, checkoutUrl: undefined };
    return { running: this.running, runDir: this.runDir, state };
  }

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
      const onAbort = () => { cleanup(); reject(signal?.reason ?? new Error("Emergency stop")); };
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
    let resume = this.latestState?.uncertainCartShop ? this.latestState : undefined;
    if (resume && this.runDir) {
      try {
        const disk = JSON.parse(readFileSync(join(this.runDir, "state.json"), "utf8")) as RunState;
        // The console may already have verified this cart after human unlock.
        if (!disk.uncertainCartShop && disk.status === "waiting_for_human") resume = undefined;
      } catch { /* use last known unresolved state */ }
    }
    const runner = new Runner({
      planner: this,
      adapter,
      runsRoot: this.options.runsRoot ?? "runs",
      runDir: resume ? this.runDir : undefined,
      resumeFrom: resume,
      resumeAfterUnlock: Boolean(resume),
      mode: this.options.mode,
      profile: this.options.profile,
      policy: this.options.policy,
      slowMs: this.options.slowMs,
      entry: "mcp",
      localHandoffs: true,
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
    if (this.isLocked() || state?.uncertainCartShop || state?.lastDecision?.includes("Emergency stop")) {
      for (const job of this.jobs.splice(0)) job.resolve({ action: job.action, gate: "stop", reason: state?.lastDecision ?? STOP_LOCKED });
    } else if (this.jobs.length) this.ensureRun();
  }
  private isLocked(): boolean { return existsSync(join(this.options.runsRoot ?? "runs", "STOP")); }
}

function synthesize(action: Action, state?: RunState): PlannerFeedback {
  if (action.type === "stop") return { action, gate: "allow", reason: state?.lastDecision ?? action.reason };
  if (state?.status === "waiting_for_human") {
    return { action, gate: "allow", reason: action.reason, result: { summary: "Checkout is ready in the local console (not opened).", apiCalls: 0, estimatedUsd: 0 } };
  }
  return { action, gate: "stop", reason: state?.lastDecision ?? "Run stopped" };
}

/** Map a PlannerFeedback to an MCP tool result: Markdown text plus isError for deny/stop. */
export function feedbackToResult(feedback: PlannerFeedback): { isError: boolean; text: string } {
  const isError = feedback.gate === "deny" || feedback.gate === "stop";
  if (isError) {
    return { isError: true, text: `## ${feedback.gate === "deny" ? "Rejected by Gate" : "Stopped"}\n\n- Action: \`${feedback.action.type}\`\n- Gate: ${feedback.gate}\n- Reason: ${feedback.reason}\n- Next step: ${nextStepFor(feedback)}` };
  }
  const data = feedback.result?.data;
  const lines = [
    "## Action completed",
    "",
    `- Action: \`${feedback.action.type}\``,
    `- Gate: ${feedback.gate}`,
    `- Reason: ${feedback.reason}`,
  ];
  if (feedback.result?.summary) lines.push(`- Summary: ${feedback.result.summary}`);
  if (data !== undefined) {
    // Search lists are compact (inspect returns the full product), so a whole result page fits.
    const { json, omitted } = fitJson(feedback.action.type === "search" && Array.isArray(data) ? data.map(compactProduct) : data);
    lines.push("", "### Data", "", "```json", json, "```");
    if (omitted) lines.push("", `(${omitted} more results were too long to display; use a more specific search term.)`);
  }
  return { isError: false, text: lines.join("\n") };
}

export function statusMarkdown(status: McpStatus): string {
  const state = status.state;
  const lines = ["## Current run status", "", `- Running: ${status.running ? "yes" : "no"}`];
  if (!state) { lines.push("- Status: no runs yet"); return lines.join("\n"); }
  lines.push(`- Status: ${state.status}`);
  lines.push(`- Step: ${state.step}`);
  if (state.lastToolCall) lines.push(`- Latest tool: ${state.lastToolCall}`);
  if (state.lastDecision) lines.push(`- Latest decision: ${state.lastDecision}`);
  lines.push(`- Cumulative cost: $${state.cumulativeCost?.estimatedUsd?.toFixed?.(6) ?? "0"}`);
  lines.push(`- Cart: ${(state.cartSnapshot ?? []).length ? JSON.stringify(state.cartSnapshot) : "empty"}`);
  if (state.dataIssues?.length) lines.push(`- Data issues: ${state.dataIssues.map((item) => item.issue).join("; ")}`);
  if (state.suggestions?.length) lines.push(`- Local suggestions: ${state.suggestions.map((s) => s.productId).join(", ")}`);
  if (state.status === "waiting_for_human" && state.cartSnapshot.length) lines.push("- Check the local console for checkout.");
  return lines.join("\n");
}

function nextStepFor(feedback: PlannerFeedback): string {
  const reason = feedback.reason ?? "";
  if (reason.includes("not allowlisted") || reason.includes("does not allow action")) return "The site is not allowlisted; use mock.shop (site=mock.shop)";
  if (reason.includes("has not been inspected") || reason.includes("has not been verified by search/inspect")) return "Run concierge_search + concierge_inspect first, then concierge_add_cart";
  if (reason.includes("already in the cart")) return "The variant is already in the cart; use concierge_verify_cart or concierge_prepare_checkout";
  if (reason.includes("exceeds budget")) return "Choose a cheaper variant or product, or use concierge_status to inspect the budget";
  if (reason.includes("has not passed verify_cart") || reason.includes("does not match")) return "Run concierge_verify_cart first, then concierge_prepare_checkout";
  if (reason.includes("Emergency stop")) return "A person must unlock the emergency stop before resuming";
  return "Call concierge_status to inspect the current state before deciding the next step";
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
