import { access, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

export class StopController {
  private controllers = new Map<string, { controller: AbortController; sent: boolean }>();
  private uncertain: string[] = [];
  private timer: NodeJS.Timeout;
  private observedAt?: number;
  private markerAt?: number;
  constructor(public markerPath: string, pollMs = 200) {
    this.timer = setInterval(() => void this.poll(), pollMs); this.timer.unref();
  }
  private async poll(): Promise<void> {
    try {
      const raw = await readFile(this.markerPath, "utf8");
      this.markerAt ??= Number(raw) || Date.now(); this.observedAt ??= Date.now();
      for (const [name, tracked] of this.controllers) {
        if (tracked.sent && !this.uncertain.includes(name)) this.uncertain.push(name);
        tracked.controller.abort(new Error("Emergency stop"));
      }
    } catch { /* marker absent */ }
  }
  async isStopped(): Promise<boolean> { try { await access(this.markerPath); return true; } catch { return false; } }
  async runTracked<T>(name: string, sent: boolean, operation: (signal: AbortSignal, markSent: () => void) => Promise<T>): Promise<T> {
    const controller = new AbortController(); const tracked = { controller, sent }; this.controllers.set(name, tracked);
    if (await this.isStopped()) { await this.poll(); throw new Error("Emergency stop"); }
    try { return await operation(controller.signal, () => { tracked.sent = true; }); } finally { this.controllers.delete(name); }
  }
  uncertainActions(): string[] { return [...this.uncertain]; }
  stopLatencyMs(): number | undefined { return this.observedAt === undefined || this.markerAt === undefined ? undefined : Math.max(0, this.observedAt - this.markerAt); }
  close(): void { clearInterval(this.timer); }
}

export async function setStop(runsRoot: string): Promise<string> { const path = join(runsRoot, "STOP"); await mkdir(dirname(path), { recursive: true }); await writeFile(path, String(Date.now()), "utf8"); return path; }
export async function humanUnlock(runsRoot: string): Promise<void> { await rm(join(runsRoot, "STOP"), { force: true }); await writeFile(join(runsRoot, "UNLOCKED"), `human ${new Date().toISOString()}`, "utf8"); }

