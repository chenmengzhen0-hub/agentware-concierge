import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Profile } from "./runner.ts";
import { disabledStyles, isDescriptiveTaste, negatedPreference, normalizeStyles, resolveStyles, stylesInText, type StyleDirection } from "./styles.ts";
import { hasTerm, sizeInTask } from "./gate.ts";
import { inferGender } from "./product-gender.ts";
import { isSizeFree, shoppingCategory, usesNumericSizes } from "./knowledge/categories.ts";

const recipientWords = {
  men: ["他|男朋友|老公|爸|父亲|儿子|哥哥|弟弟|丈夫|先生|男友|兄弟|爷爷|外公|侄子|外甥(?!女)", "him|boyfriend|husband|dad|father|son|brother|grandpa|grandfather|nephew"],
  women: ["她|女朋友|老婆|妈|母亲|女儿|姐姐|妹妹|妻子|太太|女友|闺蜜|奶奶|外婆|侄女|外甥女", "her|girlfriend|wife|mom|mum|mother|daughter|sister|grandma|grandmother|niece"],
  unknown: ["别人|朋友|家人|爱人|伴侣|对象|同事|同学|室友|老板|孩子|宝宝", "someone(?: else)?|partner|friend|child(?:ren)?|colleague|co-?worker|boss|roommate|flatmate|kids?|baby"],
} as const;
type Recipient = keyof typeof recipientWords;
const groups = Object.keys(recipientWords) as Recipient[];
const words = (language: 0 | 1) => groups.map(group => recipientWords[group][language]).join("|");
const recipientPattern = new RegExp(
  String.raw`(?:给|替|帮|送)\s*[我你他她]?的?\s*(${words(0)})|\bfor\s+(?:(?:my|a|our|their|his|her)\s+)?(${words(1)})\b|(男朋友|老公|女朋友|老婆|[他她](?=的|穿))`, "gi");
const exactWords = groups.map(group => ({
  group, patterns: recipientWords[group].map(words => new RegExp("^(?:" + words + ")$", "i")),
}));
const measuredMenswear = /男士|男款|\b(?:men['’]s|menswear)\b/i;

function otherRecipient(task: string): Recipient | undefined {
  const matches = new Set<Recipient>();
  for (const [, zh, en, implicit] of task.matchAll(recipientPattern)) {
    const match = exactWords.find(words => words.patterns[en ? 1 : 0]!.test((en ?? zh ?? implicit)!));
    if (match) matches.add(match.group);
  }
  return matches.size > 1 ? "unknown" : matches.values().next().value;
}
const selfRecipient = /(?:给|替|为)(?:我)?自己|\bfor (?:myself|me)\b/i;

export function shopsForSomeoneElse(task: string): boolean {
  const measured = /身高|体重|\d\s*(?:(?:cm|m|kg|ft|lbs?)\b|米|公斤|斤)/i.test(task);
  return otherRecipient(task) !== undefined || (!selfRecipient.test(task) && measured && measuredMenswear.test(task));
}

/**
 * General letter-size chart (upper bounds, exclusive). It is a general reference, not any shop's own chart:
 * neither TALA, AYBL nor mock.shop publishes a size chart in the catalogue data Shop MCP / Storefront returns.
 */
const GENERAL_CHART = {
  men: { sizes: ["S", "M", "L", "XL", "XXL"], heightCm: [170, 177, 184, 190, Infinity], weightKg: [60, 70, 80, 90, Infinity] },
  women: { sizes: ["XS", "S", "M", "L", "XL"], heightCm: [155, 162, 168, 174, Infinity], weightKg: [45, 53, 60, 68, Infinity] },
} as const;

function recipientChart(task: string): keyof typeof GENERAL_CHART | undefined {
  const recipient = otherRecipient(task);
  return recipient === "unknown" ? undefined : recipient ?? (measuredMenswear.test(task) ? "men" : undefined);
}

/** Indices on one chart axis; a value within 2 of a band edge also offers the neighbouring size. */
function bands(value: number, upper: readonly number[]): number[] {
  const i = upper.findIndex(bound => value < bound);
  const out = [i];
  if (i > 0 && value - upper[i - 1]! < 2) out.push(i - 1);
  if (i < upper.length - 1 && upper[i]! - value <= 2) out.push(i + 1);
  return out;
}

/**
 * Sizes to offer as buttons, from a general chart. One clear fit gives one size; a single measurement,
 * a value near a band edge, or height and weight that disagree give the two ends. The person still picks.
 */
export function suggestedSizes(task: string, heightCm?: number, weightKg?: number): { chart: "men" | "women"; sizes: string[] } | undefined {
  const chart = recipientChart(task);
  if (!chart || (heightCm === undefined && weightKg === undefined) ||
      (heightCm !== undefined && !(heightCm >= 120 && heightCm <= 220)) ||
      (weightKg !== undefined && !(weightKg >= 30 && weightKg <= 200))) return undefined;
  const { sizes, heightCm: h, weightKg: w } = GENERAL_CHART[chart];
  const picked = [...(heightCm !== undefined ? bands(heightCm, h) : []), ...(weightKg !== undefined ? bands(weightKg, w) : [])];
  let low = Math.min(...picked), high = Math.max(...picked);
  if (low === high && (heightCm === undefined || weightKg === undefined)) {
    // Only one measurement: offer the next size up as well (or down at the top of the chart).
    if (high < sizes.length - 1) high += 1; else low -= 1;
  }
  return { chart, sizes: low === high ? [sizes[low]!] : [sizes[low]!, sizes[high]!] };
}

/** A recipient can supply their size, but never inherit the shopper's default. */
export function taskSize(task: string, fallback?: string): Pick<Profile, "size" | "sizeClarification" | "sizeOptions"> {
  const category = shoppingCategory(task);
  if (isSizeFree(category)) return { size: undefined, sizeClarification: undefined };
  const numeric = usesNumericSizes(category)
    ? task.match(/\bsize\s*(\d+(?:\.\d+)?)\b|(?:^|[^\d.])(\d+(?:\.\d+)?)\s*码/i)
    : undefined;
  const size = numeric?.[1] ?? numeric?.[2] ?? sizeInTask(task);
  if (size || !shopsForSomeoneElse(task)) return { size: size ?? fallback, sizeClarification: undefined };
  const height = task.match(/(?<![\d.])(-?\d+(?:\.\d+)?)\s*(cm\b|m\b|米(\d+)?)/i);
  const weight = task.match(/(?<![\d.])(-?\d+(?:\.\d+)?)\s*(kg\b|公斤|斤)/i);
  const bareHeight = task.match(/身高\s*[:：]?\s*(-?\d+(?:\.\d+)?)(?![\d.]|\s*[a-z])/i);
  const bareWeight = task.match(/体重\s*[:：]?\s*(-?\d+(?:\.\d+)?)(?![\d.]|\s*[a-z])/i);
  const unsupported = /\d\s*(?:(?:lbs?|pounds?|ft|feet|foot|inch(?:es)?|oz|stones?|yd|mm|g)\b|磅|英尺|英寸|盎司|克|毫米)|(?:身高|体重|\bheight\b|\bweight\b)\s*[:：]?\s*-?\d+(?:\.\d+)?\s*(?!(?:cm|m|kg)\b)[a-z]+\b/i.test(task);
  const wrongAxis = /(?:身高|\bheight\b)\s*[:：]?\s*-?\d+(?:\.\d+)?\s*(?:kg\b|公斤|斤)|(?:体重|\bweight\b)\s*[:：]?\s*-?\d+(?:\.\d+)?\s*(?:cm\b|m\b|米)/i.test(task);
  const heightCm = height
    ? /^cm$/i.test(height[2]!) ? Number(height[1]) : Number((Number(height[3] ? height[1] + "." + height[3] : height[1]) * 100).toFixed(9))
    : bareHeight ? Number(bareHeight[1]) : undefined;
  const weightKg = weight ? Number(weight[1]) / (weight[2] === "斤" ? 2 : 1) : bareWeight ? Number(bareWeight[1]) : undefined;
  const measurements = [heightCm !== undefined && `${heightCm} cm`, weightKg !== undefined && `${weightKg} kg`].filter(Boolean).join(", ");
  const base = `This is for someone else${measurements ? ` (${measurements})` : ""}, and you didn't give a size, so I didn't guess one.`;
  const suggestion = usesNumericSizes(category) || unsupported || wrongAxis ? undefined : suggestedSizes(task, heightCm, weightKg);
  if (!suggestion) return { size: undefined, sizeClarification: `${base} Tell me their size (${usesNumericSizes(category) ? "e.g. size 7" : "e.g. M or L"}) and I'll continue.` };
  const sizes = suggestion.sizes.join(" or ");
  const [small, large] = suggestion.sizes;
  const scale: readonly string[] = GENERAL_CHART[suggestion.chart].sizes;
  const range = !large ? "" : scale.indexOf(large) - scale.indexOf(small!) === 1
    ? " It falls between two sizes, so I won't pick for you."
    : ` Height and weight point to different sizes (${small} and ${large}), so I won't pick.`;
  return { size: undefined, sizeOptions: [...suggestion.sizes],
    sizeClarification: `${base} A rough estimate from ${heightCm !== undefined && weightKg !== undefined ? "height and weight" : heightCm !== undefined ? "height" : "weight"} is ${sizes} — this is not the shop's size chart.${range} Pick a size, or tell me theirs, and I'll continue.` };
}

export function taskProfile<T extends Profile>(task: string, base: T): T & { soft: string[]; styles: StyleDirection[] } {
  const limit = Number(task.match(/(?:\b(?:under|up to|at most|max(?:imum)?|budget(?: of)?|no more than|within)\s*(?:[:：]\s*)?|(?:预算|不超过|最多)\s*[:：]?\s*)(?:(?:CAD|GBP)\s*|CA(?=\$))?[£$]?\s*(\d+(?:\.\d{1,2})?)(?![\d.])/i)?.[1]);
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
    sizeOptions: undefined, // never carried over from an earlier question
    ...taskSize(task, base.size),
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
