import type { Product } from "./adapters/types.ts";
import { candidateVerdict, hasTerm, sizeInTask, sizeProblem } from "./gate.ts";
import { inferGender, isUnisex, styleDenial, styleEvidence } from "./product-gender.ts";
import type { Profile } from "./runner.ts";
import { requiredTermVerdict } from "./terms.ts";
import { DEMO_CATALOG, demoCategory, demoUsesNumericSizes } from "./demo-catalog.ts";

const colours: Record<string, string> = {
  黑: "black", 白: "white", 蓝: "blue", 深蓝: "navy", 灰: "grey", 绿: "green", 红: "red",
  粉: "pink", 紫: "purple", 黄: "yellow", 棕: "brown", 米: "beige",
};
const fibres: Record<string, string> = {
  棉: "cotton", 纯棉: "cotton", 涤纶: "polyester", 尼龙: "nylon", 羊毛: "wool", 亚麻: "linen", 化纤: "synthetics",
};
const materialTerms = ["cotton", "polyester", "nylon", "wool", "linen", "elastane", "leather", "viscose", "acrylic", "silk"];
const colourTerms = [...new Set(Object.values(colours)), "gray", "ocean", "olive", "cream", "teal", "orange", "charcoal", "jam"];
const terms = [...materialTerms, ...colourTerms];

function preferenceText(text: string): string {
  return text.toLowerCase().replace(/深蓝|[黑白蓝灰绿红粉紫黄棕米]色/g, word => ` ${colours[word.replace(/色$/, "")]} `)
    .replace(/纯棉|涤纶|尼龙|羊毛|亚麻|化纤|棉/g, word => ` ${fibres[word]} `);
}

export function demoProfileForTask(task: string, profile?: Profile): Profile {
  const limit = Number(task.match(/(?:\b(?:under|up to|at most|max(?:imum)?|budget(?: of)?|no more than|within)\s*(?:[:：]\s*)?|(?:预算|不超过|最多)\s*[:：]?\s*)(?:CAD\s*|CA(?=\$))?\$?\s*(\d+(?:\.\d{1,2})?)(?![\d.])/i)?.[1]);
  const base = profile ?? { required: [], avoided: ["final sale"], perItemMax: 100, cartMax: 180, currency: "CAD" };
  const numericShoeSize = demoUsesNumericSizes(demoCategory(task))
    ? task.match(/\bsize\s*(\d+(?:\.\d+)?)\b|(?:^|[^\d.])(\d+(?:\.\d+)?)\s*码/i)
    : undefined;
  return { ...base, currency: "CAD", size: numericShoeSize?.[1] ?? numericShoeSize?.[2] ?? sizeInTask(task) ?? base.size, ...inferGender(task, [...base.required, ...(base.about ?? [])]),
    perItemMax: Number.isFinite(limit) ? Math.min(base.perItemMax, limit) : base.perItemMax };
}

export function demoVariantRanker(task: string, profile: Profile) {
  return demoCandidateRules(task, profile).rank;
}

export function demoCandidateRules(task: string, profile: Profile) {
  const text = preferenceText(task);
  const category = demoCategory(task);
  const numericShoeSize = demoUsesNumericSizes(category) ? profile.size : undefined;
  const budget = Math.min(profile.perItemMax, profile.cartMax);
  type Variant = Product["variants"][number];
  const fitsSize = (variant: Variant) => numericShoeSize
    ? variant.title.split("/")[0]?.trim() === numericShoeSize
    : !profile.size || !sizeProblem(variant.title, profile.size);
  const termPattern = [...terms, "synthetics?"].join("|");
  const avoidList = new RegExp(`(?:\\b(?:no|not|avoid|without|except|don['’]t (?:want|like))\\b|不要|不想要|不喜欢|避开|拒绝)\\s*(?:any\\s+)?((?:${termPattern})\\b(?:\\s*(?:,|，|、|\\band\\b|\\bor\\b|和|或)\\s*(?:${termPattern})\\b)*)`, "gi");
  const avoidedText = [...text.matchAll(avoidList)].map(match => match[1]).join(" ");
  const avoided = terms.filter(term => hasTerm(avoidedText, term));
  if (/\bsynthetics?\b/.test(avoidedText)) avoided.push("polyester", "nylon", "elastane", "acrylic");
  const liked = terms.filter(term => hasTerm(text, term) && !avoided.includes(term));
  const productPreferences = (product: Product) => {
    const evidence = styleEvidence(product.title, product.description, product.attributes);
    const gender = profile.gender;
    const unisex = isUnisex([product.title, ...product.attributes].join(" "));
    const genderDenial = gender ? styleDenial(gender, evidence, undefined, unisex) : undefined;
    const verdict = candidateVerdict(product, profile);
    const genderScore = gender && evidence.some(item => item.gender === gender && !item.weak) ? 2 : 0;
    const variantPreferences = (variant: Variant) => {
      const matches = (term: string) => materialTerms.includes(term)
        ? requiredTermVerdict(product.attributes, term).status === "yes"
        : hasTerm(variant.title, term) || hasTerm(product.title, term) ||
          (!/[/|]/.test(variant.title) && !colourTerms.some(colour => hasTerm(variant.title, colour)) && hasTerm(product.description, term));
      const avoidedTerm = avoided.find(term => materialTerms.includes(term)
        ? product.attributes.some(attr => hasTerm(attr, term))
        : matches(term));
      return { avoidedTerm, score: genderScore + liked.filter(matches).length };
    };
    return { genderDenial, verdict, variantPreferences };
  };
  const rank = (product: Product) => {
    const { genderDenial, verdict, variantPreferences } = productPreferences(product);
    if (genderDenial || !verdict.pass) return [];
    return product.variants.flatMap(variant => {
      if (!variant.available || variant.currency !== profile.currency || variant.price > budget || !fitsSize(variant)) return [];
      const { avoidedTerm, score } = variantPreferences(variant);
      return avoidedTerm ? [] : [{ variant, score }];
    }).sort((a, b) => b.score - a.score || a.variant.price - b.variant.price);
  };
  const stopReason = (products: Product[]): string | undefined => {
    const checked = products.flatMap(product => product.variants.map(variant => ({ product, variant })));
    if (!checked.length) return;
    const stocked = checked.filter(({ variant }) => variant.available);
    if (!stocked.length) {
      const alternatives = Object.keys(DEMO_CATALOG).filter(item => item !== category).join(", ");
      return `The Demo shop has ${category}, but every size is sold out right now. Try another item (it also has: ${alternatives}), or add a model key for real shops.`;
    }
    const sized = stocked.filter(({ variant }) => fitsSize(variant));
    if (!sized.length && profile.size) return `The Demo shop has ${category} in stock, but none in size ${profile.size}.`;
    const priced = sized.filter(({ variant }) => variant.currency === profile.currency);
    const cheapest = Math.min(...priced.map(({ variant }) => variant.price));
    if (priced.length === sized.length && priced.length && cheapest > budget) {
      return `The cheapest in-stock match for ${category}${profile.size ? ` in size ${profile.size}` : ""} is ${profile.currency} ${cheapest}, over your budget of ${profile.currency} ${budget}.`;
    }
    const affordable = priced.filter(({ variant }) => variant.price <= budget);
    const exclusions = affordable.map(({ product, variant }) => {
      const { genderDenial, verdict, variantPreferences } = productPreferences(product);
      if (genderDenial) return genderDenial;
      if (!verdict.pass) return /^(?:you avoid |its verified data doesn't clearly show )/.test(verdict.reason) ? verdict.reason : undefined;
      const { avoidedTerm } = variantPreferences(variant);
      return avoidedTerm ? `you avoid ${avoidedTerm}` : undefined;
    });
    if (exclusions.length && exclusions.every(Boolean)) {
      return `In-stock ${category} within budget didn't meet your preferences: ${[...new Set(exclusions.map(reason => reason?.replace(/\.$/, "")))].join("; ")}.`;
    }
  };
  return { rank, stopReason };
}
