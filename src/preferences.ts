import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Profile } from "./runner.ts";
import { disabledStyles, isDescriptiveTaste, negatedPreference, normalizeStyles, resolveStyles, stylesInText, type StyleDirection } from "./styles.ts";
import { hasTerm, sizeInTask } from "./gate.ts";
import { inferGender } from "./product-gender.ts";
import { isSizeFree, shoppingCategory, usesNumericSizes } from "./knowledge/categories.ts";

export function taskProfile<T extends Profile>(task: string, base: T): T & { soft: string[]; styles: StyleDirection[] } {
  const limit = Number(task.match(/(?:\b(?:under|up to|at most|max(?:imum)?|budget(?: of)?|no more than|within)\s*(?:[:：]\s*)?|(?:预算|不超过|最多)\s*[:：]?\s*)(?:(?:CAD|GBP)\s*|CA(?=\$))?[£$]?\s*(\d+(?:\.\d{1,2})?)(?![\d.])/i)?.[1]);
  const category = shoppingCategory(task);
  const numericShoeSize = usesNumericSizes(category)
    ? task.match(/\bsize\s*(\d+(?:\.\d+)?)\b|(?:^|[^\d.])(\d+(?:\.\d+)?)\s*码/i)
    : undefined;
  const disabled = disabledStyles(task);
  const material = (term: string) => taskTerms(term).liked.some(isMaterial);
  const active = (entry: string) => {
    const term = entry.replace(/^wants:\s*/i, "");
    return !negatedPreference(task, term) && (material(term) || !stylesInText(term).some(style => disabled.includes(style)));
  };
  // Preserve factual/material requirements and their existing evidence semantics.
  const required = base.required.filter(active);
  const descriptive = (term: string) => isDescriptiveTaste(term) && !material(term);
  const soft = [...new Set([...(base.soft ?? []).filter(active), ...required.filter(descriptive).map(term => `wants: ${term}`)])];
  const styles = resolveStyles([...(base.styles ?? []), ...soft.flatMap(term => /^would rather avoid:/i.test(term) ? [] : stylesInText(term))], task);
  return { ...base, required: required.filter(term => !descriptive(term)), soft, styles,
    avoided: [...new Set([...base.avoided, ...taskTerms(task).avoided.filter(isMaterial)])],
    size: isSizeFree(category) ? undefined : numericShoeSize?.[1] ?? numericShoeSize?.[2] ?? sizeInTask(task) ?? base.size,
    ...inferGender(task, [...base.required, ...(base.about ?? [])]),
    perItemMax: Number.isFinite(limit) ? Math.min(base.perItemMax, limit) : base.perItemMax };
}

const colours: Record<string, string> = {
  黑: "black", 白: "white", 蓝: "blue", 深蓝: "navy", 灰: "grey", 绿: "green", 红: "red",
  粉: "pink", 紫: "purple", 黄: "yellow", 棕: "brown", 米: "beige",
};
const fibres: Record<string, string> = {
  棉: "cotton", 纯棉: "cotton", 涤纶: "polyester", 尼龙: "nylon", 羊毛: "wool", 亚麻: "linen", 化纤: "synthetics",
};
const materialTerms = ["cotton", "polyester", "nylon", "wool", "linen", "elastane", "leather", "viscose", "acrylic", "silk"];
const colourTerms = [...new Set(Object.values(colours)), "gray", "ocean", "olive", "cream", "teal", "orange", "charcoal", "jam"];
const shoppingTerms = [...materialTerms, ...colourTerms];

function preferenceText(text: string): string {
  return text.toLowerCase().replace(/深蓝|[黑白蓝灰绿红粉紫黄棕米]色/g, word => ` ${colours[word.replace(/色$/, "")]} `)
    .replace(/纯棉|涤纶|尼龙|羊毛|亚麻|化纤|棉/g, word => ` ${fibres[word]} `);
}

export function taskTerms(task: string) {
  const text = preferenceText(task);
  const termPattern = [...shoppingTerms, "synthetics?"].join("|");
  const avoidList = new RegExp(`(?:\\b(?:no|not|avoid|without|except|don['’]t (?:want|like))\\b|不要|别|不想(?:要)?|不喜欢|避开|拒绝)\\s*(?:any\\s+)?((?:${termPattern})\\b(?:\\s*(?:,|，|、|\\band\\b|\\bor\\b|和|或)\\s*(?:${termPattern})\\b)*)`, "gi");
  const avoidedText = [...text.matchAll(avoidList)].map(match => match[1]).join(" ");
  const avoided = shoppingTerms.filter(term => hasTerm(avoidedText, term));
  if (/\bsynthetics?\b/.test(avoidedText)) avoided.push("polyester", "nylon", "elastane", "acrylic");
  const liked = shoppingTerms.filter(term => hasTerm(text, term) && !avoided.includes(term) && !negatedPreference(text, term));
  return { liked, avoided };
}

export const isMaterial = (term: string) => materialTerms.includes(term);
export const hasColour = (text: string) => colourTerms.some(colour => hasTerm(text, colour));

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
