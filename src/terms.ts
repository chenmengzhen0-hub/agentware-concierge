/**
 * Hard-constraint semantics for a required term, judged only on the adapter's verified product
 * text (attributes). Pure functions: no model calls, no product-specific knowledge.
 *
 * The whole-word rule is the same one `gate.hasTerm` uses: a term matches only when it is not
 * glued to other letters, so "men's" never hits "women's", and "cotton" still hits "organic
 * cotton" or "100% cotton".
 */

export type TermStatus = "yes" | "missing" | "negated" | "secondary" | "blend" | "conflict";
export interface TermVerdict { status: TermStatus; detail: string; excerpt?: string }

/** Fibre names: secondary-material and blend rules only apply to these terms. */
const FIBERS = new Set([
  "cotton", "polyester", "nylon", "elastane", "spandex", "viscose", "rayon", "acrylic",
  "wool", "linen", "modal", "lyocell",
]);

/** Words that, within the three words before a term in the same sentence, negate it. */
const NEGATORS = new Set(["not", "no", "non", "without", "zero", "isn't", "doesn't", "never", "none"]);

/** Words that, immediately after a fibre term, mark it as only a secondary material. */
const SECONDARY = new Set([
  "lining", "lined", "pocket", "pockets", "trim", "trims", "label", "thread", "stitching",
  "drawstring", "tape", "patch", "binding", "waistband",
]);

const OTHER_FIBERS = [...FIBERS]; // reused to detect a second fibre listed alongside the term

function escapeRegExp(term: string): string {
  return term.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Whole-word positions of `term` inside an already-lowercased text. */
function occurrencesIn(lower: string, term: string): Array<{ start: number; end: number }> {
  const escaped = escapeRegExp(term);
  const re = new RegExp(`(^|[^a-z])${escaped}($|[^a-z])`, "g");
  const out: Array<{ start: number; end: number }> = [];
  for (const match of lower.matchAll(re)) {
    const index = match.index ?? 0;
    const boundaryLen = match[1]!.length;
    out.push({ start: index + boundaryLen, end: index + boundaryLen + term.toLowerCase().length });
  }
  return out;
}

/** Split a text into sentences; every judgement below is scoped to a single sentence. */
function sentencesOf(text: string): string[] {
  return text.split(/[.!?;\n]+/).map((part) => part.trim()).filter((part) => part.length > 0);
}

/** Fold whitespace and truncate a verbatim excerpt for the human-readable verdict. */
function snippet(text: string): string {
  const folded = text.replace(/\s+/g, " ").trim();
  return folded.length > 140 ? `${folded.slice(0, 137)}...` : folded;
}

/** Is this occurrence negated? ("not cotton", "non-cotton", "cotton-free", "free of cotton", ...). */
function isNegated(lower: string, start: number, end: number): boolean {
  // "non-cotton": "non-" glued right before the term.
  if (lower.slice(Math.max(0, start - 4), start) === "non-") return true;
  // "cotton-free" / "cotton free": "free" glued right after the term.
  if (/^[\s-]*free\b/.test(lower.slice(end))) return true;
  // Only words in the same clause: "No itch, soft cotton" or "not see-through, squat-proof" do not negate the term.
  const clause = lower.slice(0, start).split(/[,:()]|\s[-–—]\s/).at(-1) ?? "";
  const wordsBefore = clause.match(/[a-z0-9']+/g) ?? [];
  const prev = wordsBefore.slice(-3);
  if (prev.some((word) => NEGATORS.has(word))) return true;
  const joined = prev.join(" ");
  if (joined.includes("free of") || joined.includes("does not contain")) return true;
  return false;
}

/** Is this occurrence only a secondary material? ("cotton lining", "lined with cotton", ...). */
function isSecondary(lower: string, start: number, end: number): boolean {
  const after = lower.slice(end).match(/^[\s-]*([a-z]+)/)?.[1];
  if (after && SECONDARY.has(after)) return true;
  const wordsBefore = lower.slice(0, start).match(/[a-z0-9']+/g) ?? [];
  // Ignore a percentage/number between "lined with" and the term ("lined with 100% cotton").
  const relevant = wordsBefore.filter((word) => !/^\d+(?:\.\d+)?$/.test(word));
  const prevTwo = relevant.slice(-2).join(" ");
  return prevTwo === "lined with" || prevTwo === "trimmed with";
}

/** Is this occurrence a blend or mixed fibre? ("60% cotton", "cotton blend", "cotton/poly", ...). */
function isBlend(lower: string, start: number, end: number, term: string): boolean {
  if (new RegExp(`\\b${term}[- ]?blend\\b`).test(lower)) return true;
  if (new RegExp(`\\b${term}[- ]?rich\\b`).test(lower)) return true;
  if (new RegExp(`\\b${term}/(?:poly|polyester|nylon|elastane|spandex|viscose|rayon|acrylic|wool|linen|modal|lyocell)\\b`).test(lower)) return true;

  const percents = [...lower.matchAll(/(\d+(?:\.\d+)?)\s*%/g)];
  // The term itself carries a percentage below 100% ("60% cotton").
  const lowNear = percents.some((match) => {
    const value = Number(match[1]);
    if (!(value < 100)) return false;
    const pos = match.index ?? 0;
    const pctEnd = pos + match[0].length;
    return (pos <= end + 16 && pos >= start - 16) || (pctEnd >= start - 16 && pctEnd <= end + 16);
  });
  if (lowNear) return true;
  // The sentence lists the term alongside another fibre with a sub-100% ratio ("cotton / polyester").
  const hasSub100 = percents.some((match) => Number(match[1]) < 100);
  const hasOtherFibre = OTHER_FIBERS.some((fibre) => fibre !== term && new RegExp(`\\b${fibre}\\b`).test(lower));
  return hasSub100 && hasOtherFibre;
}

type Single = "negated" | "secondary" | "blend" | "yes";

function classify(lower: string, start: number, end: number, term: string, isFiber: boolean): Single {
  if (isNegated(lower, start, end)) return "negated";
  if (isFiber && isBlend(lower, start, end, term)) return "blend";
  if (isFiber && isSecondary(lower, start, end)) return "secondary";
  return "yes";
}

/**
 * Whether one required term is genuinely satisfied by a product's verified texts. Only
 * status === "yes" counts as satisfied; everything else is "insufficient evidence" on the safe
 * side (deny rather than falsely satisfy).
 */
export function requiredTermVerdict(texts: string[], term: string): TermVerdict {
  const lowerTerm = term.toLowerCase();
  const isFiber = FIBERS.has(lowerTerm);
  const seen: Array<{ status: Single; excerpt: string }> = [];
  for (const text of texts) {
    for (const sentence of sentencesOf(text)) {
      const lower = sentence.toLowerCase();
      for (const occ of occurrencesIn(lower, lowerTerm)) {
        seen.push({ status: classify(lower, occ.start, occ.end, lowerTerm, isFiber), excerpt: snippet(sentence) });
      }
    }
  }

  if (seen.length === 0) {
    return { status: "missing", detail: `the verified data never mentions "${term}" as a whole word` };
  }
  const hasYes = seen.some((entry) => entry.status === "yes");
  const hasNegated = seen.some((entry) => entry.status === "negated");
  const hasBlend = seen.some((entry) => entry.status === "blend");
  const hasSecondary = seen.some((entry) => entry.status === "secondary");
  const first = (status: Single): string | undefined => seen.find((entry) => entry.status === status)?.excerpt;

  if (hasYes) {
    if (hasNegated || hasBlend) {
      const excerpt = first("negated") ?? first("blend") ?? first("yes");
      return { status: "conflict", detail: `"${term}" is affirmed in one place but negated or blended elsewhere`, excerpt };
    }
    return { status: "yes", detail: `"${term}" is affirmed by the verified data`, excerpt: first("yes") };
  }
  if (hasNegated) return { status: "negated", detail: `"${term}" is only mentioned in a negated form`, excerpt: first("negated") };
  if (hasBlend) return { status: "blend", detail: `"${term}" appears only in a blend or mixed fibre`, excerpt: first("blend") };
  if (hasSecondary) return { status: "secondary", detail: `"${term}" appears only as a secondary material such as a lining or trim`, excerpt: first("secondary") };
  return { status: "missing", detail: `the verified data never mentions "${term}" as a whole word` };
}
