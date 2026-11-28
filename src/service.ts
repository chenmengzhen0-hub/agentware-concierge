import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

interface Runnable { runDir: string; run(): Promise<unknown> }
export interface StartRequest { resume?: { state: any; runDir: string }; followUp?: true; followUpFrom?: { cartRef?: any; inCart?: string[]; cartTotal?: number }; adjustment?: string; task?: string; taskContext?: string; roundSummary?: string; profile?: any; previousCart?: unknown[]; mode?: "mock" | "real"; addSuggested?: { productId: string }; switchTo?: { productId: string }; recheck?: true }
interface ServiceOptions { runsRoot: string; runFactory: (request?: StartRequest) => Runnable }

export class ConciergeService {
  private active?: Promise<unknown>;
  constructor(private options: ServiceOptions) {}
  async startRun(request?: StartRequest): Promise<{ accepted: true; runDir: string } | { accepted: false; reason: string }> {
    if (this.active) return { accepted: false, reason: "A task is already running" };
    const runner = this.options.runFactory(request);
    this.active = runner.run().catch((error) => ({ status: "stopped", error: error instanceof Error ? error.message : String(error) })).finally(() => { this.active = undefined; });
    return { accepted: true, runDir: runner.runDir };
  }
  async startFollowUp(previous: any, message: string, _runDir?: string): ReturnType<ConciergeService["startRun"]> {
    const addition = message.trim();
    if (!addition || !previous?.taskContext) return { accepted: false, reason: "Tell me what to change after a completed task." };
    const taskContext = `${previous.taskContext}\nAdditional request: ${addition}`;
    return this.startRun({
      task: taskContext, taskContext,
      roundSummary: [previous.lastDecision, previous.addCartReason, previous.finalSummary, describeCart(previous.cartSnapshot)].filter(Boolean).join("; ") || "No conclusion was recorded.",
      profile: previous.profile, followUp: true, adjustment: addition, previousCart: previous.cartSnapshot ?? [],
      followUpFrom: { cartRef: previous.cartRef, inCart: previous.inCart, cartTotal: previous.cartTotal },
      mode: previous.mode ?? (previous.cartRef?.shop && previous.cartRef.shop !== "mock.shop" ? "real" : "mock"),
    });
  }
  async waitForIdle(): Promise<void> { await this.active; }
  isRunning(): boolean { return Boolean(this.active); }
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
