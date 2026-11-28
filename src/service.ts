import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

interface Runnable { runDir: string; run(): Promise<unknown> }
export interface StartRequest { resume?: { state: any; runDir: string }; task?: string; mode?: "mock" | "real"; addSuggested?: { productId: string }; switchTo?: { productId: string }; recheck?: true }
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
