import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Profile } from "./runner.ts";
import { normalizeStyles, type StyleDirection } from "./styles.ts";

export type SavedPreferences = Profile & { about: string[]; styles?: StyleDirection[] };

function text(value: unknown, name: string, max: number): string {
  const result = typeof value === "string" ? value.trim() : "";
  if (result.length > max) throw new Error(`${name} must be ${max} characters or fewer`);
  return result;
}

function terms(value: unknown, name: string): string[] {
  return text(value, name, 200).split(/[,，、;；]/).map((item) => item.trim()).filter(Boolean);
}

function budget(value: unknown, name: string): number {
  const result = Number(value);
  if (!Number.isFinite(result) || result <= 0) throw new Error(`${name} must be a positive number`);
  return result;
}

export class PreferenceStore {
  private saved?: SavedPreferences;
  /** With a file, saved preferences survive Start over and a server restart (the file is local and git-ignored). */
  constructor(private file?: string) {
    if (!file) return;
    try { this.set(JSON.parse(readFileSync(file, "utf8")), false); } catch { this.saved = undefined; }
  }
  set(input: unknown, persist = true): SavedPreferences {
    if (!input || typeof input !== "object") throw new Error("Preferences must be an object");
    const value = input as Record<string, unknown>;
    const currency = text(value.currency, "Currency", 3);
    if (currency !== "CAD" && currency !== "GBP") throw new Error("Currency must be CAD or GBP");
    this.saved = {
      required: terms(value.required, "What must it be"), avoided: terms(value.avoided, "What should I avoid"),
      perItemMax: budget(value.perItemMax, "Budget per item"), cartMax: budget(value.cartMax, "Budget for the whole cart"),
      currency, about: text(value.about, "About you", 500) ? [text(value.about, "About you", 500)] : [],
    };
    const styles = normalizeStyles(Array.isArray(value.styles) ? value.styles : typeof value.styles === "string" ? value.styles.split(",").map((s) => s.trim()) : []);
    if (styles.length) this.saved.styles = styles;
    if (persist && this.file) {
      mkdirSync(dirname(this.file), { recursive: true });
      writeFileSync(this.file, `${JSON.stringify({ ...this.saved, required: this.saved.required.join(", "), avoided: this.saved.avoided.join(", "), about: this.saved.about.join(" ") }, null, 2)}\n`, "utf8");
    }
    return this.get()!;
  }
  get(): SavedPreferences | undefined { return this.saved ? structuredClone(this.saved) : undefined; }
}
