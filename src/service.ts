import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { existsSync } from "node:fs";
import { STOP_LOCKED } from "./stop.ts";

interface Runnable { runDir: string; run(): Promise<unknown> }
import { pairingContext, type PairingContext } from "./pairing.ts";
import { inferGender, type GenderProfile } from "./product-gender.ts";
import type { RunState } from "./runner.ts";
import { shopsForSomeoneElse, taskSize } from "./preferences.ts";

export function isAwaitingSize(state?: RunState): boolean {
  const reason = state?.profile?.sizeClarification;
  return Boolean(reason && state?.status === "stopped" && state.lastDecision === reason);
}

export function sizeReply(state: RunState | undefined, message: string): string | undefined {
  if (!isAwaitingSize(state)) return undefined;
  const match = message.trim().match(/^(?:(?:(?:his|her|their)\s+)?size\s*(?:is\s+|[:：]\s*)?|(?:他|她|对方)的尺码(?:是|[:：])\s*)?(XXS|XS|S|M|L|XL|XXL|\d+(?:\.\d+)?)(?:\s*码)?[.!。！]?$/i);
  if (!match) return undefined;
  const task = `${state!.taskContext}\nAdditional request: size ${match[1]!.toUpperCase()}`;
  return taskSize(task).size ? task : undefined;
}

export interface StartRequest { resume?: { state: any; runDir: string }; followUp?: true; followUpFrom?: { cartRef?: any; inCart?: string[]; cartTotal?: number }; adjustment?: string; task?: string; taskContext?: string; roundSummary?: string; profile?: any; previousCart?: unknown[]; mode?: "mock" | "real"; holdBack?: boolean; pairing?: PairingContext; addSuggested?: { productId: string; variantId?: string; confirmOverBudget?: true }; removeItem?: { productId: string; variantId: string; title: string }; switchTo?: { productId: string }; recheck?: true; historicalCartEdit?: boolean }
interface ServiceOptions { runsRoot: string; runFactory: (request?: StartRequest) => Runnable }

export class ConciergeService {
  private active?: Promise<unknown>;
  private revision = 0;
  constructor(private options: ServiceOptions) {}
  async startRun(request?: StartRequest): Promise<{ accepted: true; runDir: string } | { accepted: false; reason: string }> {
    if (existsSync(join(this.options.runsRoot, "STOP"))) return { accepted: false, reason: STOP_LOCKED };
    if (this.active) return { accepted: false, reason: "A task is already running" };
    const runner = this.options.runFactory(request);
    this.revision += 1;
    this.active = runner.run().catch((error) => ({ status: "stopped", error: error instanceof Error ? error.message : String(error) })).finally(() => { this.active = undefined; });
    return { accepted: true, runDir: runner.runDir };
  }
  async startFollowUp(previous: any, message: string, _runDir?: string, holdBack?: boolean, pairing = false, taskGender?: GenderProfile): ReturnType<ConciergeService["startRun"]> {
    const addition = message.trim();
    if (!addition || !previous?.taskContext) return { accepted: false, reason: "Tell me what to change after a completed task." };
    const clarified = sizeReply(previous, addition);
    if (isAwaitingSize(previous) && !clarified) return { accepted: false, reason: previous.profile.sizeClarification };
    const pair = clarified && previous.pairing
      ? { ...previous.pairing, request: clarified }
      : pairing ? pairingContext(previous, addition) : undefined;
    if (clarified && pair && (!previous.cartRef?.cartId || (previous.cartRef.shop ?? "mock.shop") !== pair.shop))
      return { accepted: false, reason: "I can't restore your last cart. Re-check it before adding a match." };
    const taskContext = clarified ?? (pair || shopsForSomeoneElse(addition) ? addition : `${previous.taskContext}\nAdditional request: ${addition}`);
    const mode = previous.mode ?? (previous.cartRef?.shop && previous.cartRef.shop !== "mock.shop" ? "real" : "mock");
    if (clarified && !pair && !previous.cartSnapshot?.length)
      return this.startRun({ task: taskContext, taskContext, profile: previous.profile, mode, holdBack: holdBack ?? previous.holdBack });
    return this.startRun({
      task: taskContext, taskContext,
      roundSummary: pair ? undefined : [previous.lastDecision, previous.addCartReason, previous.finalSummary, describeCart(previous.cartSnapshot)].filter(Boolean).join("; ") || "No conclusion was recorded.",
      pairing: pair, holdBack: holdBack ?? previous.holdBack ?? false,
      profile: previous.profile && mode === "real"
        ? { ...previous.profile, ...taskGender, ...inferGender(addition, []) }
        : previous.profile,
      followUp: true, adjustment: addition, previousCart: previous.cartSnapshot ?? [],
      followUpFrom: { cartRef: previous.cartRef, inCart: previous.inCart, cartTotal: previous.cartTotal },
      mode,
    });
  }
  async waitForIdle(): Promise<void> { await this.active; }
  isRunning(): boolean { return Boolean(this.active); }
  startRevision(): number { return this.revision; }
  async latest(): Promise<{ runDir?: string; state?: any; timeline: any[] }> {
    const dirs = (await readdir(this.options.runsRoot, { withFileTypes: true }).catch(() => [])).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
    const name = dirs.at(-1);
    if (!name) return { timeline: [] };
    const runDir = join(this.options.runsRoot, name);
    const state = await readFile(join(runDir, "state.json"), "utf8").then(JSON.parse).catch(() => undefined);
    const timeline = await readFile(join(runDir, "audit.jsonl"), "utf8").then((text) => text.trim().split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line))).catch(() => []);
    return { runDir, state, timeline };
  }
}

function describeCart(cart: unknown[] | undefined): string {
  const names = (cart ?? []).map((line) => { const item = line as { title?: string; productTitle?: string; productId?: string }; return item.title ?? item.productTitle ?? item.productId; }).filter(Boolean);
  return names.length ? `Previous cart: ${names.join(", ")}` : "";
}
