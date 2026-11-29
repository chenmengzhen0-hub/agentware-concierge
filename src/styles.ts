/**
 * Style directions are hers to choose: the concierge never decides on its own that she wants to cover up or show
 * off. None is on unless she picks it (a chip in Preferences, or her own words in the task). "low-key" and
 * "show-shape" exclude each other; "eco" combines with either.
 */
export type StyleDirection = "low-key" | "show-shape" | "eco";
export const STYLE_DIRECTIONS: StyleDirection[] = ["low-key", "show-shape", "eco"];

const WORDS: Record<StyleDirection, RegExp> = {
  "low-key": /低调|拍照不尴尬|不尴尬|不透|遮|显瘦|modest|low[- ]key|photo[- ]safe|not see[- ]through/i,
  "show-shape": /显身材|提臀|翘臀|聚拢|显胸|修身|贴身|show[- ]shape|show (?:off )?(?:(?:my|your|the) )?(?:shape|figure|curves)|\b(?:flattering|fitted|booty|push[- ]?up|bodycon)\b/i,
  eco: /环保|可持续|有机|回收|eco\b|eco-|sustainab|recycled|organic/i,
};

/** Directions her own words ask for. */
export function stylesInText(text: string): StyleDirection[] {
  return STYLE_DIRECTIONS.filter((style) => WORDS[style].test(text));
}

const NEGATION = /(?:不需要|不要|别|不用|不想(?:要)?|\b(?:no(?:\s+need(?:\s+to|\s+for)?)?|not|don['’]t\s+(?:need|want)(?:\s+to)?|without)\b)\s*(?:(?:be|being|look|looking|any|a|an|the|really|very)\s+)*(?:太\s*)?$/i;

function mentions(text: string, pattern: RegExp) {
  return [...text.matchAll(new RegExp(pattern.source, "gi"))].map(hit => ({
    negated: NEGATION.test(text.slice(0, hit.index)),
  }));
}

export function negatedPreference(task: string, term: string): boolean {
  if (COMFORT.test(term) && mentions(task, COMFORT).some(hit => hit.negated)) return true;
  const literal = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+");
  return Boolean(literal) && mentions(task, new RegExp(`${/^\w/.test(term) ? "\\b" : ""}${literal}${/\w$/.test(term) ? "\\b" : ""}`)).some(hit => hit.negated);
}

export function disabledStyles(task: string): StyleDirection[] {
  return STYLE_DIRECTIONS.filter(style => mentions(task, WORDS[style]).some(hit => hit.negated));
}

/** Saved chips plus the task's words; when the task names one side of the low-key/show-shape pair, it wins. */
export function resolveStyles(saved: readonly string[] | undefined, task = ""): StyleDirection[] {
  const disabled = disabledStyles(task);
  const fromTask = stylesInText(task).filter(style => !disabled.includes(style));
  let styles = normalizeStyles([...(saved ?? []).filter(style => !disabled.includes(style as StyleDirection)), ...fromTask]);
  const taskSide = fromTask.find((style) => style !== "eco");
  if (taskSide) styles = styles.filter((style) => style === "eco" || style === taskSide);
  return styles;
}

const COMFORT = /舒适|舒舒服服|舒服|舒坦|\b(?:comfortable|comfort|comfy|soft[- ]touch|soft feel)\b/i;
export function isDescriptiveTaste(term: string): boolean {
  return stylesInText(term).length > 0 || COMFORT.test(term) ||
    /好看|百搭|时髦|好拍|高级感|休闲|优雅|透气|\b(?:breathable|stylish|elegant|casual|cute|versatile|lightweight|cozy|cosy|small logo|minimal logo)\b/i.test(term);
}

export function descriptiveTasteScore(terms: readonly string[], texts: readonly string[]): number {
  const evidence = texts.join(" ").toLowerCase();
  return new Set(terms.map(term => term.replace(/^wants:\s*/i, "").toLowerCase()).filter(term =>
    !/^would rather avoid:/i.test(term) && isDescriptiveTaste(term) && !stylesInText(term).length &&
    (COMFORT.test(term) ? /舒适|舒服|\b(?:comfortable|comfort|comfy|soft|brushed|cushioned|relaxed fit|flat seams)\b/i.test(evidence)
      : evidence.includes(term)))).size;
}

/** Valid, de-duplicated, and never both low-key and show-shape (the later one wins). */
export function normalizeStyles(values: readonly unknown[]): StyleDirection[] {
  const out: StyleDirection[] = [];
  for (const value of values) {
    if (!STYLE_DIRECTIONS.includes(value as StyleDirection) || out.includes(value as StyleDirection)) continue;
    const style = value as StyleDirection;
    if (style === "low-key") out.splice(0, out.length, ...out.filter((s) => s !== "show-shape"));
    if (style === "show-shape") out.splice(0, out.length, ...out.filter((s) => s !== "low-key"));
    out.push(style);
  }
  return out;
}

const RULES: Record<StyleDirection, string> = {
  "low-key": `Style direction she chose: LOW-KEY / photo-safe. Prefer pieces that show nothing she didn't choose to show: non-see-through and squat-proof; leggings and shorts with no front seam (seamless or scrunch-free front, gusset, V-waist) and no visible panty lines (seamless or bonded edges); sports bras padded, lined or double-layer with full coverage; tees and vests heavyweight, thick, opaque or lined — the higher the GSM the better; fitted tops with a seamless back or bonded seams so bra straps and hooks don't show. White, light or thin pieces: say plainly in the trade-off that they may show through. Say it gracefully, e.g. "no front seam, so no awkward lines in photos", "padded, so nothing shows through".`,
  "show-shape": `Style direction she chose: SHOW MY SHAPE. She wants her figure to show: leggings with scrunch bum, sculpt, contour, booty-lifting or compressive fabric; bras with push-up, plunge, padded lift or underwire; tops fitted, cropped, ribbed or bodycon; men's underwear with a contour pouch or fitted brief. Light or white close-fitting pieces are fine — just tell her honestly that a light, close fit will show outlines; do not steer her to cover up. Say it gracefully, e.g. "scrunch detail lifts the bum", "push-up padding for more lift".`,
  eco: `Style direction she chose: ECO. Prefer recycled polyester or nylon, organic cotton, TENCEL/lyocell, and certifications such as GOTS, OEKO-TEX, bluesign or GRS — but only when the product page itself says so. Quote the page; if the page makes no such claim, do not call the item sustainable, eco or green.`,
};

export function styleRules(styles: readonly StyleDirection[]): string {
  return styles.length ? styles.map((style) => RULES[style]).join("\n") : "Style direction: none chosen. Do not assume she wants to cover up or to show her figure.";
}

/** Evidence on a listing, not a new hard requirement or a preference inferred for the person. */
export function styleScore(styles: readonly StyleDirection[], texts: readonly string[]): number {
  const text = texts.join(" ");
  return styles.filter(style => style === "eco" ? ecoEvidence(texts).length > 0 :
    style === "low-key" ? /低调|拍照不尴尬|\b(?:squat[- ]proof|opaque|non[- ]see[- ]through|no front seam|full coverage|heavyweight|lined)\b/i.test(text) :
    /显身材|提臀|聚拢|修身|\b(?:scrunch|sculpt|contour|push[- ]up|plunge|fitted|ribbed|bodycon)\b/i.test(text)).length;
}

const ECO_CLAIM = /recycled (?:polyester|nylon|polyamide|fibres?|fabric)|organic cotton|tencel|lyocell|\bgots\b|oeko-?tex|bluesign|\bgrs\b|global recycled standard/gi;

/** The sustainability claims the store's own text makes, verbatim; none means the item must not be called eco. */
export function ecoEvidence(texts: readonly string[]): string[] {
  return [...new Set(texts.join("\n").match(ECO_CLAIM) ?? [])];
}

const ECO_WORDS = /\b(?:eco[- ]?friendly|eco|sustainab\w*|green|environment\w*|planet[- ]friendly|recycled|organic)\b|环保|可持续/i;

/** Drop sentences that call an item eco when its page makes no such claim (no greenwashing on our side). */
export function withoutUnbackedEco(text: string, evidence: readonly string[]): string {
  if (evidence.length) return text;
  return text.split(/(?<=[.!?。！？])\s*/).filter((sentence) => !ECO_WORDS.test(sentence)).join(" ").trim();
}
