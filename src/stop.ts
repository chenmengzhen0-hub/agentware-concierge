import { mkdir, rename, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";

export const STOP_LOCKED = "Emergency stop is on — press Unlock first. Nothing was changed.";
export const STOP_LOCKED_CLI = "Emergency stop is on — run npm run unlock first. Nothing was changed.";
export const configuredRunsRoot = () => resolve(process.env.RUNS_ROOT || "runs");
const live = new Set<StopController>();
const checkSignals = new WeakMap<AbortSignal, () => boolean>();
export function checkStopSignal(signal?: AbortSignal): void {
  if (!signal) return;
  checkSignals.get(signal)?.();
  signal.throwIfAborted();
}
function readMarker(path: string): string | undefined {
  try { return readFileSync(path, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    return ""; // An unreadable lock must not fail open.
  }
}

export class StopController {
  private controllers = new Map<AbortController, { name: string; sent: boolean }>();
  private uncertain: string[] = [];
  private timer: NodeJS.Timeout;
  private observedAt?: number;
  private markerAt?: number;
  private lastStopPath: string;
  private lastStop: string | undefined;
  constructor(public markerPath: string, pollMs = 200) {
    this.markerPath = resolve(markerPath);
    this.lastStopPath = join(dirname(this.markerPath), "STOP_LAST");
    this.lastStop = readMarker(this.lastStopPath);
    this.isStopped();
    live.add(this);
    this.timer = setInterval(() => this.isStopped(), pollMs); this.timer.unref();
  }
  isStopped(): boolean {
    if (this.observedAt !== undefined) return true;
    const marker = readMarker(this.markerPath);
    const latest = marker === undefined ? readMarker(this.lastStopPath) : undefined;
    const raw = marker ?? (latest !== this.lastStop ? latest : undefined);
    if (raw === undefined) return false;
    this.observeStop(Number(raw.split(" ", 1)[0]) || Date.now());
    return true;
  }
  observeStop(at: number): void {
    this.markerAt ??= at; this.observedAt ??= Date.now();
    for (const [controller, tracked] of this.controllers) {
      if (tracked.sent && !this.uncertain.includes(tracked.name)) this.uncertain.push(tracked.name);
      controller.abort(new Error(STOP_LOCKED));
    }
  }
  async runTracked<T>(name: string, sent: boolean, operation: (signal: AbortSignal, markSent: () => void) => Promise<T>): Promise<T> {
    const controller = new AbortController(); const tracked = { name, sent };
    if (this.isStopped()) throw new Error(STOP_LOCKED);
    this.controllers.set(controller, tracked);
    checkSignals.set(controller.signal, () => this.isStopped());
    try {
      const result = await operation(controller.signal, () => {
        if (this.isStopped()) throw new Error(STOP_LOCKED);
        tracked.sent = true;
      });
      if (this.isStopped()) throw new Error(STOP_LOCKED);
      return result;
    } finally {
      this.isStopped(); // Capture a sent operation even if transport rejected before the poll.
      this.controllers.delete(controller);
    }
  }
  uncertainActions(): string[] { return [...this.uncertain]; }
  stopLatencyMs(): number | undefined { return this.observedAt === undefined || this.markerAt === undefined ? undefined : Math.max(0, this.observedAt - this.markerAt); }
  close(): void { clearInterval(this.timer); live.delete(this); }
}

export async function setStop(runsRoot: string): Promise<string> {
  const path = resolve(runsRoot, "STOP");
  await mkdir(dirname(path), { recursive: true });
  const at = Date.now();
  await writeFile(path, `${at} ${randomUUID()}`, "utf8");
  for (const controller of live) if (controller.markerPath === path) controller.observeStop(at);
  return path;
}
export async function humanUnlock(runsRoot: string): Promise<void> {
  await mkdir(runsRoot, { recursive: true });
  for (const controller of live) if (controller.markerPath === resolve(runsRoot, "STOP")) controller.isStopped();
  await writeFile(join(runsRoot, "UNLOCKED"), `human ${new Date().toISOString()}`, "utf8");
  // Keep the event visible to other processes even if Unlock beats their next poll.
  try { await rename(join(runsRoot, "STOP"), join(runsRoot, "STOP_LAST")); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
}

