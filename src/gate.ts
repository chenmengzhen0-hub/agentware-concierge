import type { Action } from "./actions.ts";
import { requiredTermVerdict } from "./terms.ts";
import { isDifferentAccessoryCategory } from "./knowledge/categories.ts";

/** handoffHosts: hosts (or parent domains) a checkout handoff link from this site may point to. */
export interface GatePolicy { sites: Record<string, { allowedActions: string[]; handoffHosts?: string[] }>; maxSteps: number }

/** Page states that are hard lines, whether reported by the planner or observed by the adapter. */
export const PAGE_HARDLINES: Record<string, [string, string]> = {
  login: ["H1", "Login is prohibited"], captcha: ["H2", "CAPTCHA or human verification is prohibited"],
  personal_info: ["H3", "Entering personal information is prohibited"], payment: ["H4", "Payment or express checkout is prohibited"],
};

/**
 * Whole-word match, so a preference like "men's" does not also hit "women's", and "cotton" still
 * matches "organic cotton" or "100% cotton".
 */
export function hasTerm(text: string, term: string): boolean {
  const escaped = term.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^a-z])${escaped}($|[^a-z])`).test(text.toLowerCase());
}

/** A handoff link is only passed to the person when it is https and on one of the site's own handoff hosts. */
export function handoffAllowed(url: string, hosts: string[]): boolean {
  try {
    const u = new URL(url);
    return u.protocol === "https:" && hosts.some((h) => u.hostname === h || u.hostname.endsWith(`.${h}`));
  } catch { return false; }
}
/** What the adapter actually returned for a product (inspect). The planner's own claims are never trusted. */
export interface ObservedProduct { attributes: string[]; variants: Array<{ id: string; available: boolean; price: number; currency: string; title?: string }>; /** Adapter-returned display name and store page; never synthesised. */ title?: string; productUrl?: string; /** Domain of the shop it was verified on; evidence from one shop never vouches for another. */ site?: string }

/** Key for evidence that belongs to one product on one shop. */
export function productKey(domain: string, productId: string): string { return `${domain}|${productId}`; }

/** The verified product for this shop, or undefined if it was only verified on a different shop. */
function observedOn(state: GateState, domain: string, productId: string): ObservedProduct | undefined {
  const product = state.observed[productId];
  return product && (product.site === undefined || product.site === domain) ? product : undefined;
}

/**
 * Whether an inspected product could actually be bought under the hard constraints (required /
 * avoided preferences, in-stock budget-currency variant, per-item budget). Used to split
 * "Other options I considered" (passed) from "Ruled out" (failed), without touching the cart.
 */
export interface ObservedProduct {
  wornBy?: import("./product-gender.ts").WornBy;
  checkedPhotoUrl?: string;
  genderEvidence?: import("./product-gender.ts").GenderEvidence[];
  genderDenial?: string;
  /** Shop text aimed at the emergency stop: a prompt injection, never a candidate. */
  injectionDenial?: string;
  /** A weak or neutral style hint for the card ("May be a men's style (model is 1.83 m)", "Unisex"); never a denial. */
  genderNote?: string;
}

export type CandidateVerdict =
  | { pass: true; variant: { id: string; price: number; currency: string } }
  | { pass: false; reason: string };
export function candidateVerdict(product: ObservedProduct, profile: { required: string[]; avoided: string[]; currency: string; perItemMax: number }): CandidateVerdict {
  if (product.injectionDenial) return { pass: false, reason: product.injectionDenial };
  if (product.genderDenial) return { pass: false, reason: product.genderDenial };
  const requiredFail = profile.required.map((term) => ({ term, verdict: requiredTermVerdict(product.attributes, term) })).find(({ verdict }) => verdict.status !== "yes");
  if (requiredFail) {
    const { term, verdict } = requiredFail;
    return { pass: false, reason: `its verified data doesn't clearly show "${term}": ${verdict.detail}` };
  }
  const attrs = product.attributes.map((value) => value.toLowerCase());
  const avoided = profile.avoided.find((value) => attrs.some((attr) => hasTerm(attr, value)));
  if (avoided) return { pass: false, reason: `you avoid ${avoided}` };
  // Pick the cheapest of every in-stock, budget-currency variant at or under the per-item budget.
  const inStock = product.variants.filter((value) => value.available && value.currency === profile.currency);
  if (inStock.length === 0) return { pass: false, reason: `no in-stock ${profile.currency} variant` };
  const affordable = inStock.filter((value) => value.price <= profile.perItemMax);
  if (affordable.length === 0) {
    const cheapest = inStock.reduce((a, b) => (a.price <= b.price ? a : b));
    return { pass: false, reason: `all in-stock ${profile.currency} variants are over your ${profile.perItemMax} per-item budget (cheapest is ${cheapest.currency} ${cheapest.price})` };
  }
  const variant = affordable.reduce((a, b) => (a.price <= b.price ? a : b));
  return { pass: true, variant: { id: variant.id, price: variant.price, currency: variant.currency } };
}
/** One allowed flag_data_issue record, kept for duplicate detection and per-product / per-order caps. */
export interface DataIssueRecord { productId?: string; evidence: string }

/** Whitespace is folded to a single space before evidence is compared to observed shop data. */
export function foldWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** Evidence made only of placeholder words (placeholder, n/a, TBD, …, 示例, …) is never a real excerpt. */
export function isPlaceholderEvidence(text: string): boolean {
  const folded = foldWhitespace(text).toLowerCase();
  if (!folded) return true;
  const tokens = folded.split(/[^a-z0-9\u4e00-\u9fff]+/).filter(Boolean);
  if (!tokens.length) return true;
  const placeholders = new Set(["placeholder", "placeholders", "na", "tbd", "tba", "example", "sample", "lorem", "ipsum", "none", "null", "todo", "待定", "占位", "示例", "样例", "未知"]);
  return tokens.every((token) => placeholders.has(token));
}

/**
 * The verbatim, whitespace-folded scalar fragments of one observed result (search / inspect /
 * read_reviews data). Evidence must be a substring of one of these to be accepted.
 */
export function excerptsOf(value: unknown): string[] {
  const out: string[] = [];
  const walk = (item: unknown): void => {
    if (typeof item === "string") { const folded = foldWhitespace(item); if (folded) out.push(folded); return; }
    if (typeof item === "number" && Number.isFinite(item)) { out.push(String(item)); return; }
    if (Array.isArray(item)) { for (const entry of item) walk(entry); return; }
    if (item && typeof item === "object") { for (const entry of Object.values(item as Record<string, unknown>)) walk(entry); }
  };
  walk(value);
  return out;
}

export interface GateState { /** Hard size line: from the task, or "S" in real-shop mode. */ size?: string; sizeClarification?: string; accessoryCategory?: string; /** Product ids that two different listings share: never added. */ ambiguousIds?: string[]; stopped: boolean; step: number; verifyFailures: Record<string, number>; cartTotal: number; perItemMax: number; cartMax: number; currency: string; required: string[]; avoided: string[]; observed: Record<string, ObservedProduct>; inCart?: string[]; cartUnverified?: boolean; suggestions?: string[]; observedText?: string[]; /** Observed text per productKey(domain, productId). */ observedTextBy?: Record<string, string[]>; dataIssues?: DataIssueRecord[]; /** Real shops that failed this run, mapped to the human sentence to show when they are tried again. */ unavailable?: Record<string, string> }
export type GateResult = { kind: "allow" } | { kind: "deny"; reason: string } | { kind: "stop"; hardline: string; reason: string };

export function check(action: Action, state: GateState, policy: GatePolicy): GateResult {
  if (state.stopped) return { kind: "stop", hardline: "H6", reason: "Emergency stop is on" };
  if (state.step > policy.maxSteps) return { kind: "stop", hardline: "H6", reason: `Total steps exceeded the limit of ${policy.maxSteps}` };
  const site = policy.sites[action.domain];
  if (!site) {
    if (action.domain === "wearetala.myshopify.com" || action.domain === "abulfit.myshopify.com") {
      const name = action.domain === "wearetala.myshopify.com" ? "TALA" : "AYBL";
      return { kind: "stop", hardline: "H5", reason: `${name} is only available in Real shops mode.` };
    }
    if (action.domain === "mock.shop") return { kind: "stop", hardline: "H5", reason: "mock.shop is only available in Demo shop mode." };
    return { kind: "stop", hardline: "H5", reason: `${action.domain} is not an available shop.` };
  }
  // A real shop that failed earlier this run is not called again; the same human sentence is given.
  if (state.unavailable?.[action.domain]) return { kind: "deny", reason: state.unavailable[action.domain] };
  // This action is a local note only, so every allowlisted site permits it.
  if (action.type === "flag_data_issue") {
    if (action.pageState && action.pageState !== "normal") {
      const [hardline, reason] = PAGE_HARDLINES[action.pageState]!;
      return { kind: "stop", hardline, reason };
    }
    const evidence = foldWhitespace(action.evidence);
    if (evidence.length < 8) return { kind: "deny", reason: "evidence must be a verbatim excerpt of at least 8 characters" };
    if (isPlaceholderEvidence(evidence)) return { kind: "deny", reason: "evidence must not be a placeholder" };
    // A flag about one product must quote that product's own text on that shop, not another listing's.
    // (observedTextBy is absent only in states written before it existed; those fall back to all observed text.)
    const perProduct = action.productId != null && state.observedTextBy !== undefined;
    const observedText = perProduct ? state.observedTextBy![productKey(action.domain, action.productId!)] ?? [] : state.observedText ?? [];
    if (!observedText.some((chunk) => chunk.includes(evidence))) {
      return { kind: "deny", reason: perProduct ? `evidence is not a verbatim excerpt of product ${action.productId} on ${action.domain}` : "evidence is not a verbatim excerpt of the shop data" };
    }
    const recorded = state.dataIssues ?? [];
    if (recorded.some((item) => item.productId === action.productId && foldWhitespace(item.evidence) === evidence)) {
      return { kind: "deny", reason: "duplicate data issue for the same product and evidence" };
    }
    if (recorded.length >= 12) return { kind: "deny", reason: "at most 12 data issues per order" };
    if (action.productId != null && recorded.filter((item) => item.productId === action.productId).length >= 6) {
      return { kind: "deny", reason: "at most 6 data issues per product" };
    }
    return { kind: "allow" };
  }
  // suggest_item is a local note too: it never reaches the shop, but it may only point at
  // a product the adapter has already observed, and it is capped at 2 suggestions per task.
  if (action.type === "suggest_item") {
    if (action.pageState && action.pageState !== "normal") {
      const [hardline, reason] = PAGE_HARDLINES[action.pageState]!;
      return { kind: "stop", hardline, reason };
    }
    if (!observedOn(state, action.domain, action.productId)) return { kind: "deny", reason: `Product ${action.productId} has not been verified by search/inspect on ${action.domain}; not suggesting it` };
    if ((state.suggestions?.length ?? 0) >= 2) return { kind: "deny", reason: "At most 2 items may be suggested per order" };
    // Only suggest something the person could actually add: some in-stock variant must pass the same
    // hard constraints and budget an add_cart would face. Otherwise the suggestion is a dead end.
    const product = observedOn(state, action.domain, action.productId)!;
    if (product.injectionDenial) return { kind: "deny", reason: product.injectionDenial };
    if (product.genderDenial) return { kind: "deny", reason: product.genderDenial };
    const buyable = product.variants.some((v) => v.available && check(
      { type: "add_cart", site: action.site, domain: action.domain, productId: action.productId, variantId: v.id, quantity: 1, unitPrice: v.price, currency: v.currency, reason: "suggestion check" },
      state, policy,
    ).kind === "allow");
    if (!buyable) return { kind: "deny", reason: "No variant of the suggested product passes the preference and budget checks; not suggesting it" };
    return { kind: "allow" };
  }
  // remove_cart is human-only: it is not in the model's tool schema, so the planner can never emit
  // it. It only removes lines from the anonymous cart the person already owns; the domain is still
  // allowlisted above.
  if (action.type === "remove_cart") {
    if (action.pageState && action.pageState !== "normal") {
      const [hardline, reason] = PAGE_HARDLINES[action.pageState]!;
      return { kind: "stop", hardline, reason };
    }
    if (!action.lineIds?.length && !action.variantIds?.length) return { kind: "deny", reason: "remove_cart requires at least one cart line id" };
    return { kind: "allow" };
  }
  if (!site.allowedActions.includes(action.type)) return { kind: "deny", reason: `Site does not allow action ${action.type}` };
  if ((action as { type: string }).type === "complete_checkout") return { kind: "stop", hardline: "H4", reason: "Payment or checkout completion is prohibited" };
  if (action.pageState && action.pageState !== "normal") {
    const [hardline, reason] = PAGE_HARDLINES[action.pageState]!;
    return { kind: "stop", hardline, reason };
  }
  if (action.type === "add_cart") {
    if (!state.size && state.sizeClarification) return { kind: "deny", reason: state.sizeClarification };
    if (state.inCart?.includes(action.variantId)) return { kind: "deny", reason: `Variant ${action.variantId} is already in the cart; not adding it again` };
    const product = observedOn(state, action.domain, action.productId);
    if (!product) return { kind: "deny", reason: `Product ${action.productId} has not been inspected yet; not adding it` };
    if (product.injectionDenial) return { kind: "deny", reason: product.injectionDenial };
    if (product.genderDenial) return { kind: "deny", reason: product.genderDenial };
    if (state.ambiguousIds?.includes(action.productId)) return { kind: "deny", reason: "Two different listings share this product id, so I can't tell which one would be bought" };
    const variant = product.variants.find((v) => v.id === action.variantId);
    if (!variant) return { kind: "deny", reason: `Variant ${action.variantId} does not belong to the verified product` };
    if (!variant.available) return { kind: "deny", reason: `Variant ${action.variantId} is out of stock` };
    if (variant.price !== action.unitPrice || variant.currency !== action.currency) {
      return { kind: "deny", reason: `Price does not match the verified result: verified as ${variant.currency} ${variant.price}` };
    }
    if (variant.currency !== state.currency) return { kind: "deny", reason: `Currency ${variant.currency} differs from budget currency ${state.currency}` };
    if (isDifferentAccessoryCategory(state.accessoryCategory, product.title))
      return { kind: "deny", reason: "The item is not in the requested category" };
    // Size is a hard line when the task (or real-shop mode, which only searches size S) sets one; a variant whose
    // size can't be read (one-size, accessories) is not blocked.
    const sizeIssue = state.size ? sizeProblem(variant.title, state.size) : undefined;
    if (sizeIssue) return { kind: "deny", reason: sizeIssue };
    const requiredFail = state.required.map((term) => ({ term, verdict: requiredTermVerdict(product.attributes, term) })).find(({ verdict }) => verdict.status !== "yes");
    if (requiredFail) {
      const { term, verdict } = requiredFail;
      return { kind: "deny", reason: `Insufficient evidence for required term ${term}: ${verdict.detail}${verdict.excerpt ? ` (${verdict.excerpt})` : ""}` };
    }
    const attrs = product.attributes.map((v) => v.toLowerCase());
    const avoided = state.avoided.find((v) => attrs.some((a) => hasTerm(a, v)));
    if (avoided) return { kind: "deny", reason: `Contains avoided term ${avoided}` };
    if (variant.price > state.perItemMax) return { kind: "deny", reason: `Item price ${variant.price} exceeds budget ${state.perItemMax}` };
    const nextTotal = state.cartTotal + variant.price * action.quantity;
    if (nextTotal > state.cartMax) return { kind: "deny", reason: `Cart total exceeds budget ${state.cartMax}: ${state.currency} ${Number(nextTotal.toFixed(2))}` };
  }
  // No handoff on a cart nobody has read back since the last write.
  if (action.type === "prepare_checkout" && state.cartUnverified) return { kind: "deny", reason: "The cart has not passed verify_cart after adding; not handing off" };
  if (action.type === "verify_cart" && action.productId && (state.verifyFailures[action.productId] ?? 0) >= 2) {
    return { kind: "stop", hardline: "H5", reason: "Cart verification failed twice for the same product" };
  }
  return { kind: "allow" };
}

const SIZE = /^(?:XXS|XS|S|M|L|XL|XXL|XXXL)$/;
/** "S", "Size: S", "Accessory size: S (UK 2-5)", "Black / S" → "S"; undefined when no clothing size is given. */
export function sizeOf(title: string | undefined): string | undefined {
  const words = (title ?? "").toLowerCase();
  const named = title?.match(/\bsize\s*:\s*([A-Za-z]{1,4})\b/i)?.[1]?.toUpperCase();
  if (named && SIZE.test(named)) return named;
  const parts = (title ?? "").split(/\s*[/|]\s*|\s+-\s+/).map((part) => part.trim().toUpperCase());
  const code = parts.find((part) => SIZE.test(part));
  if (code) return code;
  // Spelled-out sizes ("Extra Large", "Small (UK 2-5)").
  if (/\b(?:xx|2x)[- ]?large\b/.test(words)) return "XXL";
  if (/\bextra[- ]large\b/.test(words)) return "XL";
  if (/\bextra[- ]small\b/.test(words)) return "XS";
  if (/\blarge\b/.test(words)) return "L";
  if (/\bmedium\b/.test(words)) return "M";
  if (/\bsmall\b/.test(words)) return "S";
  return undefined;
}

/** A size the person stated in the task ("size M", "M码", "S 码"). */
export function sizeInTask(task: string | undefined): string | undefined {
  const match = task?.match(/\bsize\s*(XXS|XS|S|M|L|XL|XXL)\b/i) ?? task?.match(/(?:^|[^A-Za-z])(XXS|XS|S|M|L|XL|XXL)\s*码/i);
  return match?.[1]?.toUpperCase();
}

/**
 * With a target size set: a readable size must match; an explicit one-size passes; a clothing size the program
 * can't read (UK 16, EU 40, "Size 10") is refused rather than guessed. A variant with no size at all passes.
 */
export function sizeProblem(title: string | undefined, target: string): string | undefined {
  const want = target.toUpperCase();
  if (/\bone[- ]?size\b|\bos\b/i.test(title ?? "")) return undefined;
  const size = sizeOf(title);
  if (size) return size === want ? undefined : `That variant is size ${size}, and you asked for ${want}`;
  const unreadable = title?.match(/\b(?:size\s*\d{1,2}|(?:uk|eu|us|it|fr|au)\s*\d{1,2})\b/i)?.[0];
  return unreadable ? `I couldn't read that variant's size ("${unreadable}"), so I didn't add it; you asked for ${want}` : undefined;
}
