export function storeUrlAllowed(value, hosts) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && hosts.some((host) => url.hostname === host || url.hostname.endsWith(`.${host}`));
  } catch { return false; }
}

/**
 * Only explicitly in-budget options get a cart action. The Gate still checks the actual budget.
 */
export function otherWayCardActions(way, hosts) {
  return { addToCart: way?.overBudget === false, viewOnStore: Boolean(way && way.productUrl && storeUrlAllowed(way.productUrl, hosts)) };
}

const $ = (id) => document.getElementById(id);
const node = (tag, className, text) => {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = String(text);
  return el;
};
const money = (currency, amount) => `${currency || ""} ${Number(amount || 0).toFixed(2)}`.trim();
const shopByDomain = new Map();
let lastData = null;
let cartNotice;
const HOLD_BACK_KEY = "concierge-hold-back";
const holdBackEnabled = () => { try { return localStorage.getItem(HOLD_BACK_KEY) === "1"; } catch { return false; } };
const setHoldBack = (enabled) => { try { localStorage.setItem(HOLD_BACK_KEY, enabled ? "1" : "0"); } catch { /* storage unavailable */ } };

let providers = [];
const option = (value, label) => { const o = document.createElement("option"); o.value = value; o.textContent = label; return o; };
const presetById = (id) => providers.find((p) => p.id === id);
function currentModelValue() { return $("model").value === "__other__" ? $("model-other").value.trim() : $("model").value; }
function syncModelInput() {
  const other = $("model").value === "__other__";
  $("model").hidden = other;
  $("model-other").hidden = !other;
}
function fillModels(models, selected) {
  const select = $("model"); select.replaceChildren();
  for (const m of models) select.append(option(m, m));
  select.append(option("__other__", "Other… (type any model name)"));
  select.title = "These names are examples and may be out of date; choose Other… to type any model name.";
  if (selected && models.includes(selected)) select.value = selected;
  else select.value = "__other__";
  $("model-other").value = selected && !models.includes(selected) ? selected : "";
  syncModelInput();
}
function applyPreset() {
  const p = presetById($("preset").value);
  if (p) {
    $("protocol").value = p.protocol; $("protocol").disabled = true;
    $("base-url").value = p.baseUrl; $("base-url").readOnly = true;
    fillModels(p.models, p.models[0] ?? "");
  } else {
    $("protocol").disabled = false; $("base-url").readOnly = false;
    fillModels([], "");
  }
}
function syncModelForm(status) {
  const key = status || {};
  const preset = providers.find((p) => p.protocol === key.protocol && p.baseUrl === key.baseUrl);
  $("preset").value = preset ? preset.id : "custom";
  if (preset) {
    $("protocol").value = preset.protocol; $("protocol").disabled = true;
    $("base-url").value = preset.baseUrl; $("base-url").readOnly = true;
    fillModels(preset.models, key.model);
  } else {
    $("protocol").value = key.protocol || "openai"; $("protocol").disabled = false;
    $("base-url").value = key.baseUrl || ""; $("base-url").readOnly = false;
    fillModels([], key.model || "");
  }
}
async function loadProviders() {
  providers = await getJson("/api/providers");
  const preset = $("preset"); preset.replaceChildren();
  for (const p of providers) preset.append(option(p.id, p.label));
  preset.append(option("custom", "Custom"));
  preset.addEventListener("change", applyPreset);
  $("model").addEventListener("change", syncModelInput);
  applyPreset();
}

function safeLink(label, value, hosts, className = "button-link") {
  if (!value || !storeUrlAllowed(value, hosts)) return null;
  const link = node("a", className, label);
  link.href = value; link.target = "_blank"; link.rel = "noopener noreferrer";
  return link;
}

let stripMode = "real";

/** Which shops a run in this mode may use: real shops never mix with the demo shop. */
export function shopChips(shops, mode) {
  return shops.map((shop) => {
    const demo = shop.domain === "mock.shop";
    const on = mode === "mock" ? demo : !demo;
    return { domain: shop.domain, name: shop.name, on, note: on ? shop.currency : demo ? "Demo only" : "Real shops only" };
  });
}

function renderShopStrip(mode = stripMode) {
  stripMode = mode;
  const strip = $("shops"); if (!strip) return;
  const parts = [node("span", "strip-label", mode === "mock" ? "This task uses:" : "This task searches:")];
  for (const chip of shopChips([...shopByDomain.values()], mode)) {
    const shop = shopByDomain.get(chip.domain);
    const label = chip.on ? (safeLink(chip.name, shop.homeUrl, shop.hosts, "shop-chip") || node("span", "shop-chip", chip.name)) : node("span", "shop-chip off", chip.name);
    label.append(node("span", "chip-note", chip.note));
    if (!chip.on) label.title = chip.note === "Demo only" ? "mock.shop is a demo store: nothing there can really be bought" : "Real shops are not used in Demo shop mode";
    parts.push(label);
  }
  strip.replaceChildren(...parts);
}

const STYLE_IDS = ["low-key", "show-shape", "eco"];
/** Low-key and Show my shape exclude each other; picking one clears the other. Eco combines with either. */
export function toggleStyle(selected, style, on) {
  const next = new Set(selected); if (!on) { next.delete(style); return STYLE_IDS.filter((s) => next.has(s)); }
  next.add(style); if (style === "low-key") next.delete("show-shape"); if (style === "show-shape") next.delete("low-key");
  return STYLE_IDS.filter((s) => next.has(s));
}

export async function loadShops() {
  const shops = await getJson("/api/shops");
  for (const shop of shops) shopByDomain.set(shop.domain, shop);
  renderShopStrip();
}

// The Gate and runner log their fixed reasons in Chinese; show the person the real reason in English.
const REASON_PATTERNS = [
  [/Emergency stop/, () => "you pressed Emergency stop"],
  [/Insufficient evidence for required term (.+?):/, (m) => `the product data doesn't clearly show ${m[1]}`],
  [/Contains avoided term (.+)/, (m) => `it's marked "${m[1]}", which you avoid`],
  [/Item price ([\d.]+) exceeds budget ([\d.]+)/, (m) => `its price ${m[1]} is over your ${m[2]} per-item budget`],
  [/Cart total exceeds budget/, () => "the cart total would go over your budget"],
  [/out of stock/, () => "that size is out of stock"],
  [/already in the cart/, () => "it's already in your cart"],
  [/has not been (inspected|verified by search\/inspect)/, () => "I hadn't checked that product's details yet"],
  [/Price does not match the verified result/, () => "the price didn't match what the shop showed"],
  [/No candidate meets/, () => "none of the items I checked met all your must-haves"],
  [/No candidates/, () => "the shop had no matching items"],
  [/Cart verification mismatch|Cart does not match/, () => "the cart read back from the shop didn't match what I added"],
  [/Handoff link points to/, () => "the checkout link pointed outside the shop's own domain"],
  [/The store page requires/, () => "the shop asked for login, verification, personal details or payment"],
  [/Plan ended without completing checkout handoff/, () => "I stopped before finding something good enough to add"],
  [/Total steps exceeded the limit/, () => "it reached the 60-step safety limit"],
  [/cost.*exceeding the .* limit/, () => "it reached the spending limit for one task"],
  [/Item was not added/, () => "that item couldn't be added; your cart is unchanged"],
];
export function englishReason(value, fallback) {
  const text = String(value || "");
  // A CLI run can appear in the web console when both share a runs root.
  if (text.startsWith("You pressed Emergency stop.")) return text.replace(/ Run npm run unlock to continue this task\.$/, " Press Unlock to continue this task.");
  // Only CJK text needs translating; English reasons often contain "—", "£" or "’" and are shown as they are.
  if (!/[㐀-鿿]/.test(text)) return text;
  for (const [pattern, render] of REASON_PATTERNS) { const m = text.match(pattern); if (m && m[0] === text) return render(m); }
  return text || fallback;
}
function publicReason(value, fallback) {
  const reason = englishReason(value, fallback) || fallback;
  return /gid:\/\/|\b(?:variant|line|product)Id\b|[{}]|(?:^|\s)[\w.]+=[^\s]/i.test(reason) ? fallback : reason;
}

function cartDenial(text, currency) {
  if (/^Looks like a (?:men|women)'s style —/.test(text)) return text;
  if (/^Variant .+ is already in the cart; not adding it again$/.test(text)) return "it's already in your cart";
  if (/^Variant .+ is out of stock$/.test(text)) return "that size is out of stock";
  if (/^Variant .+ does not belong to the verified product$/.test(text)) return "that size doesn't belong to the verified product";
  if (/^Product .+ has not been inspected yet; not adding it$/.test(text)) return "I hadn't checked that product's details yet";
  const required = text.match(/^Insufficient evidence for required term .+?: (.+?)(?: \([^]*\))?$/);
  if (required) return required[1];
  const avoided = text.match(/^Contains avoided term (.+)$/);
  if (avoided) return `it contains "${avoided[1]}", which you avoid`;
  const item = text.match(/^Item price ([\d.]+) exceeds budget ([\d.]+)$/);
  if (item) return `${money(currency, item[1])} is over your ${money(currency, item[2])} per-item budget`;
  const total = text.match(/^Cart total exceeds budget ([\d.]+)(?:: (\w+) ([\d.]+))?$/);
  if (total) return `the cart total${total[3] ? ` would be ${money(total[2], total[3])},` : " would go"} over your ${money(total[2] || currency, total[1])} budget`;
  return undefined;
}

function historicalProduct(timeline, params) {
  for (let index = timeline.length - 1; index >= 0; index--) {
    const entry = timeline[index];
    if (entry.action !== "search" || (params.domain && entry.params?.domain !== params.domain) || !Array.isArray(entry.result)) continue;
    const product = entry.result.find((item) => item.title && (item.id === params.productId || item.variants?.some((variant) => variant.id === params.productId)));
    if (product) return product;
  }
}

export function timelineMessage(entry, products = new Map(), { state = {}, timeline = [] } = {}) {
  const p = entry.params || {}, shop = p.site || p.domain || "the shop";
  const observed = Object.hasOwn(state.observed || {}, p.productId) ? state.observed[p.productId] : undefined;
  const ownObserved = !observed?.site || !p.domain || observed.site === p.domain ? observed : undefined;
  const product = (entry.result?.title ? entry.result : undefined) || (ownObserved?.title ? ownObserved : undefined)
    || (p.productId ? historicalProduct(timeline, p) : undefined) || products.get(p.productId);
  const productName = product?.title || "a product";
  if (entry.action === "flag_data_issue" && entry.gate !== "allow") return null;
  if (entry.gate === "stop") return publicReason(entry.reason, "I stopped before anything else changed.");
  if (entry.action === "data_sweep") {
    const count = Number(p.confirmedCount || 0);
    return count === 0
      ? "Checked this listing's details for mistakes — none found."
      : `Found ${count} problem${count === 1 ? "" : "s"} in this listing's details — I won't rely on ${count === 1 ? "it" : "them"}.`;
  }
  if (entry.gate === "deny") {
    const text = String(entry.reason || "");
    if (text.startsWith("Couldn't find ") || text.includes("isn't reachable right now")) return text;
    const detail = entry.action === "add_cart" ? cartDenial(text, p.currency) : undefined;
    const reason = detail || publicReason(text, "this step was blocked");
    return `Skipped ${productName}: ${reason}${/[.!?]$/.test(reason) ? "" : "."}`;
  }
  if (entry.action === "search") { const count = String(entry.adapterSummary || "").match(/\d+/)?.[0]; const actualShop = p.domain === "wearetala.myshopify.com" ? "TALA" : p.domain === "abulfit.myshopify.com" ? "AYBL" : p.domain === "mock.shop" ? "mock.shop" : shop; return `Searching ${actualShop} for '${p.query || "your request"}'… ${count ? `found ${count}` : "search complete"}.`; }
  if (entry.action === "inspect") return `Checking ${productName}: material, sizes, price.`;
  if (entry.action === "read_reviews") return `Checking the available rating summary for ${shop}.`;
  if (entry.action === "compare") return `Comparing ${p.productIds?.length || 0} verified options.`;
  if (entry.action === "add_cart") {
    const variant = product?.variants?.find((v) => v.id === p.variantId)?.title;
    if (/^Sent with uncertain result/.test(entry.adapterSummary || "")) return `Tried to add ${productName}, but the shop didn't confirm it, so I'm reading the cart back to see what's really there.`;
    return `${String(entry.reason || "").startsWith("You chose") ? "You added" : "Added"} ${productName}${variant ? ` (${variant})` : ""}, ${money(p.currency, p.unitPrice)}, to your cart.`;
  }
  if (entry.action === "remove_cart" && String(entry.reason || "").startsWith("You removed ")) return `Removed ${product?.title || "the item"} from your cart.`;
  if (entry.action === "verify_cart") return /^(Cart matches strict verification|Cart is empty and verified)$/.test(entry.adapterSummary || "") ? "Re-read the cart from the shop: it matches." : `The cart did not match what I added. I stopped before handoff.`;
  if (entry.action === "flag_data_issue") return `I don't trust this listing: ${englishReason(entry.reason, "the product data conflicts")}.`;
  if (entry.action === "suggest_item") return `Suggested something she might also need: ${englishReason(entry.reason, "a related item")}.`;
  if (entry.action === "prepare_checkout") return "Everything is checked. The shop's handoff link is ready for you.";
  if (entry.action === "stop" || entry.gate === "stop") return publicReason(entry.reason, "I stopped before anything else changed.");
  return publicReason(entry.reason || entry.adapterSummary, `${entry.action} complete.`);
}

export function shouldShowAdjust(data) {
  const state = data?.state || {};
  return !data?.running && !data?.emergencyStop && (awaitingSize(state) ||
    (state.status === "waiting_for_human" && state.addedThisRun === true && Array.isArray(state.cartSnapshot) && state.cartSnapshot.length > 0));
}

/** Rough size estimates, only while the size question is open. */
export function sizeButtons(state) {
  return awaitingSize(state || {}) && Array.isArray(state.profile.sizeOptions) ? state.profile.sizeOptions.filter((size) => typeof size === "string") : [];
}

/** A size button says the size for the person, exactly like typing "L" back: same route, same Gate. */
function replySize(size, sizeFor) {
  return post("/api/start", { task: size, sizeFor, holdBack: $("hold-back").checked });
}

function awaitingSize(state) {
  return state.status === "stopped" && Boolean(state.profile?.sizeClarification) && state.lastDecision === state.profile.sizeClarification;
}

const DEMO_LABEL = "Demo shop — for demonstration, can't really be bought";
function demoBadge() { return node("p", "demo-label", DEMO_LABEL); }

/** "Searched: TALA — 'long socks', 'socks'; AYBL — 'socks'" — taken from this run's audit, never the model. */
export function searchedLine(timeline) {
  const byShop = new Map();
  for (const entry of timeline || []) {
    if (entry.action !== "search") continue;
    const p = entry.params || {};
    const name = p.domain === "wearetala.myshopify.com" ? "TALA" : p.domain === "abulfit.myshopify.com" ? "AYBL" : p.domain === "mock.shop" ? "mock.shop" : p.site || p.domain;
    if (!name) continue;
    if (!byShop.has(name)) byShop.set(name, []);
    const queries = byShop.get(name);
    if (p.query && !queries.includes(p.query)) queries.push(p.query);
  }
  const parts = [...byShop.entries()].map(([name, queries]) => `${name} — ${queries.map((query) => `'${query}'`).join(", ")}`);
  return parts.length ? `Searched: ${parts.join("; ")}` : "";
}

const sentence = timelineMessage;

/** Every product this run has seen (search + inspect), keyed by product id; candidates are the last search only. */
export function catalogOf(data) {
  const map = new Map();
  for (const product of data.state?.candidates || []) if (product?.id) map.set(product.id, { ...product });
  for (const [id, product] of Object.entries(data.state?.catalog || {})) map.set(id, { ...map.get(id), ...product });
  return map;
}

/** A product by its product id or by one of its variant ids. */
export function findProduct(data, id) {
  if (!id) return undefined;
  const map = catalogOf(data);
  return map.get(id) || [...map.values()].find((product) => product.variants?.some((variant) => variant.id === id));
}

/** The shop a product came from (its own site), not the shop the cart happens to be at. */
function shopOf(product, fallbackDomain) {
  return shopByDomain.get(product?.site) || shopByDomain.get(fallbackDomain) || { name: product?.site || "Shop", hosts: [], imageHosts: [], productHosts: [] };
}

/** The store's own pictures, swipeable; only from hosts that shop is allowed to serve images from. */
function gallery(product, shop, className = "gallery") {
  const urls = [...new Set([product?.imageUrl, ...(product?.images || [])].filter(Boolean))].filter((url) => storeUrlAllowed(url, shop.imageHosts || shop.hosts));
  const wrap = node("div", className);
  if (!urls.length) { wrap.append(node("div", "image-placeholder", "Product image unavailable")); return wrap; }
  urls.forEach((url, index) => { const image = node("img"); image.src = url; image.loading = "lazy"; image.alt = `${product.title || "Product"} — picture ${index + 1} of ${urls.length}`; wrap.append(image); });
  if (urls.length > 1) wrap.title = `${urls.length} pictures — swipe to see more`;
  return wrap;
}

function pickLabel(text, kind) { return node("span", `pick-label pick-${kind}`, text); }

function selected(data) {
  const state = data.state || {};
  const add = [...(data.timeline || [])].reverse().find(item => item.action === "add_cart" && item.gate === "allow");
  const picked = state.recommendation?.chosenVariantId;
  const expected = (picked && (state.cartSnapshot?.find(line => line.variantId === picked) || (add?.params?.variantId === picked ? add.params : undefined))) ||
    state.cartRef?.expectedLine || state.cartSnapshot?.[0] || (state.cartRef?.cartId ? add?.params : undefined);
  if (!expected) return {};
  const product = findProduct(data, expected.productId) || findProduct(data, expected.variantId) || {};
  const variant = product.variants?.find((item) => item.id === expected.variantId) || {};
  return { expected, product, variant, add };
}

function productTitle(data, productId) {
  return findProduct(data, productId)?.title || "this item";
}

export function addAnywayLabel(budget, currency, holdBack) {
  if (holdBack || !budget?.confirmable || !(budget.over > 0)) return undefined;
  return `Add anyway (over by ${currency === "GBP" ? "£" : currency + " "}${Number(budget.over.toFixed(2))})`;
}

function ownCartNote(data, productId) {
  const cart = data.state?.cartRef?.shop;
  const product = data.state?.observed?.[productId]?.site || findProduct(data, productId)?.site;
  if (!cart || !product || cart === product) return undefined;
  const name = domain => shopByDomain.get(domain)?.name ||
    ({ "wearetala.myshopify.com": "TALA", "abulfit.myshopify.com": "AYBL" })[domain] || domain;
  return node("p", "muted", `At ${name(product)} — your cart is at ${name(cart)}, so this one needs its own cart.`);
}

function addCartButton(data, productId, variantId) {
  const state = data.state || {};
  if (state.observed?.[productId]?.genderDenial) return node("span");
  const variants = state.observed?.[productId]?.variants || [];
  const chosen = variantId || variants.find(v => v.available && v.currency === state.profile?.currency)?.id;
  const price = variants.find(v => v.id === chosen && v.available && v.currency === state.profile?.currency);
  const inCart = (state.cartSnapshot || []).some(line => line.variantId === chosen);
  const shop = state.observed?.[productId]?.site;
  const budget = data.addBudgets?.[JSON.stringify([productId, chosen])];
  const label = addAnywayLabel(budget, price?.currency, state.holdBack || holdBackEnabled());
  if (!inCart && (!price || (state.cartRef?.shop && shop && shop !== state.cartRef.shop) || (budget && !label))) return node("span");
  const button = node("button", "add-suggestion", inCart ? "In your cart" : label || "Add to cart");
  button.disabled = Boolean(inCart || data.running || state.status !== "waiting_for_human");
  button.onclick = () => post("/api/suggest/add", { productId, variantId: chosen, ...(label && !inCart ? { overBudget: true } : {}) });
  return button;
}

function matchBadge(match) {
  return pickLabel(match === "same_series" ? "Same series" : match === "colour_match" ? "Colour match" : "Complementary piece", "maybe");
}

function appendReviewSummary(container, summary) {
  if (!summary) { container.append(node("p", "muted", "No review summary available.")); return; }
  if (summary.ratingSummaryOnly) {
    container.append(node("p", "rating", "Rating summary only — the store's agent channel doesn't provide individual reviews."));
    return;
  }
  const label = `${summary.count} ${summary.count === 1 ? "review" : "reviews"}`;
  container.append(node("p", "rating", summary.rating != null ? `★ ${summary.rating} · ${label}${summary.demoData ? " · demo reviews" : ""}` : label));
  for (const topic of (summary.topics || []).slice(0, 4)) {
    container.append(node("p", "muted", `${topic.label} — ${topic.count} of ${summary.count} say so`));
  }
  if (summary.followUpCount) container.append(node("p", "muted", `Follow-ups: ${summary.followUpCount}${summary.followUpNotes.length ? ` (${summary.followUpNotes.join("; ")})` : ""}`));
  if (summary.similarCount) {
    const body = summary.similarHeightCm != null ? `≈${summary.similarHeightCm} cm, usually ${summary.similarUsualSize || "?"}` : "same build";
    const note = summary.similarNotes.length ? ` — ${summary.similarNotes.join(", ")}` : "";
    container.append(node("p", "muted", `People like you (${body}): ${summary.similarCount}${note}`));
  }
  for (const note of (summary.crossColourNotes || [])) container.append(node("p", "muted", note));
  for (const quote of (summary.quotes || [])) container.append(node("p", "quote", `“${quote}”`));
}

function renderRecommendation(data) {
  const section = $("recommendation");
  const rec = data.state?.recommendation;
  const { expected, product, variant, add } = selected(data);
  const visible = Boolean(rec && expected && (!data.state?.pairing || rec.chosenProductId) && ["add_cart", "verify_cart", "prepare_checkout"].includes(data.state?.lastToolCall));
  section.hidden = !visible; if (!visible) return;
  const shop = shopOf(product, add?.params?.domain);
  const media = node("div", "product-media");
  media.append(gallery(product, shop, "gallery gallery-large"));
  const body = node("div", "product-copy");
  if (rec.match) body.append(matchBadge(rec.match));
  body.append(pickLabel("Top pick", "top"), node("p", "eyebrow", `Recommended from ${shop.name}`), node("h2", "", product.title || "Your selected item"), node("p", "product-price", `${money(expected.currency, expected.unitPrice)} item price`), node("p", "muted", variant.title || ""));
  body.append(node("h3", "", "Why this one"), node("p", "", rec.whyThisOne || "It met the verified material, stock, size and item-price checks."));
  body.append(node("h3", "", "Not met"));
  if (rec.notMet.length) {
    for (const item of rec.notMet) body.append(node("p", "unmet", `${item.preference} — ${item.reason || "not fully met"}`));
  } else {
    // With no model in the loop, nobody judged the soft preferences; don't claim they were all met.
    const modelUsed = (data.state?.cumulativeCost?.modelTokens ?? 0) > 0;
    body.append(node("p", "", modelUsed ? "All your preferences are met." : "Soft preferences (colour, feel) weren't judged in the fixed demo flow — add an API key for the AI concierge."));
  }
  body.append(node("h3", "", "Reviews"));
  appendReviewSummary(body, rec.reviewSummary);
  const notes = data.state?.notes;
  if (notes?.care?.length) {
    body.append(node("h3", "", "Concierge notes"));
    const list = node("div", "note-list");
    for (const care of notes.care) list.append(node("p", "", `${productTitle(data, care.productId)}: ${care.excerpt}${care.conflict ? " — " + care.conflict : ""}`));
    for (const pair of notes.pairs) list.append(node("p", "", `Together: ${pair.note}`));
    body.append(list);
  }
  const view = safeLink("View on store", product.productUrl, shop.productHosts || []); if (view) body.append(view);
  body.append(addCartButton(data, product.id || expected.productId, expected.variantId));
  if (data.state?.mode === "mock") body.prepend(demoBadge());
  section.replaceChildren(media, body);
}

function renderOptions(data) {
  const section = $("options");
  const rec = data.state?.recommendation;
  const visible = Boolean(rec && (rec.options.length || rec.ruledOut.length || rec.otherWays?.length) && (data.state?.pairing || rec.ruledOut.some(item => data.state?.observed?.[item.productId]?.genderDenial) || ["add_cart", "verify_cart", "prepare_checkout"].includes(data.state?.lastToolCall)));
  section.hidden = !visible; if (!visible) return;
  const { add } = selected(data);
  const cartShop = shopByDomain.get(add?.params?.domain) || { name: add?.params?.site || "mock.shop", imageHosts: [], hosts: [] };
  const canSwitch = cartShop.name === "mock.shop" && !data.state?.pairing;
  const products = catalogOf(data);
  const wrap = node("div");
  if (rec.options.length) {
    wrap.append(node("h2", "", "Other options I considered"), node("p", "muted scroll-hint", "Swipe sideways for more →"));
    const list = node("div", "option-list");
    rec.options.forEach((option, index) => {
      const product = findProduct(data, option.productId) || {};
      const shop = shopOf(product, add?.params?.domain);
      const card = node("div", "suggest-card");
      card.append(gallery(product, shop));
      const copy = node("div", "suggest-copy");
      const runnerUp = data.state?.pairing && !rec.chosenProductId ? index === 1 : index === 0;
      copy.append(runnerUp ? pickLabel("Runner-up", "second") : pickLabel("Worth a look", "maybe"));
      if (option.match) copy.append(matchBadge(option.match));
      copy.append(node("p", "eyebrow", `From ${shop.name}`), node("h3", "", product.title || "A product I checked"), node("p", "product-price", money(option.currency, option.price)), node("p", "muted", option.tradeoff));
      appendReviewSummary(copy, option.reviewSummary);
      const view = safeLink("View on store", product.productUrl, shop.productHosts || shop.hosts || []);
      copy.append(view || node("p", "muted", "The store didn't give a product page for this item."));
      const crossShop = ownCartNote(data, option.productId);
      if (crossShop) copy.append(crossShop);
      else if (!option.viewOnly) copy.append(addCartButton(data, option.productId, option.variantId));
      if (!crossShop && canSwitch && data.state?.cartSnapshot?.length) {
        const button = node("button", "add-suggestion", "Switch to this");
        button.disabled = Boolean(data.running || data.state?.status !== "waiting_for_human" || data.state?.inCart?.includes(option.variantId));
        button.onclick = () => post("/api/switch", { productId: option.productId });
        copy.append(button);
      }
      card.append(copy); list.append(card);
    });
    wrap.append(list);
  }
  appendOtherWays(wrap, data, rec, cartShop, products);
  if (rec.ruledOut.length) {
    wrap.append(node("h2", "", "Ruled out"));
    const list = node("div", "ruled-out-list");
    for (const item of rec.ruledOut) {
      const product = findProduct(data, item.productId) || products.get(item.productId) || {};
      list.append(node("p", "ruled-out", `${product.title || "A product I checked"} — ${item.reason}`));
    }
    wrap.append(list);
  }
  section.replaceChildren(wrap);
}

function appendOtherWays(wrap, data, rec, shop, products) {
  const ways = (rec.otherWays || []).filter(way => !way.overBudget || !(data.state?.holdBack || holdBackEnabled()));
  if (!ways.length) return;
  const head = node("div", "section-head");
  head.append(node("h2", "", "Other ways to choose"));
  wrap.append(head);

  const list = node("div", "other-ways-list");
  for (const way of ways) {
    const product = findProduct(data, way.productId) || products.get(way.productId) || {};
    const ownShop = shopOf(product, shop.domain);
    const hostList = ownShop.productHosts || ownShop.hosts || shop.productHosts || shop.hosts || [];
    const card = node("div", "other-way-card");
    card.append(gallery({ ...product, title: way.title || product.title }, ownShop));
    const copy = node("div", "other-way-copy");
    copy.append(way.overBudget ? pickLabel("Over your budget", "over") : pickLabel("Worth a look", "maybe"));
    copy.append(node("h3", "", way.title || product.title || "A product I checked"));
    copy.append(node("p", "product-price", money(way.currency, way.price)));
    copy.append(node("p", "other-way-delta", way.delta));
    for (const line of way.evidence || []) copy.append(node("p", "muted", line));
    if (way.overBudget) copy.append(node("p", "over-budget", "Over your budget — the concierge won't add this"));
    const actions = otherWayCardActions(way, hostList);
    if (actions.viewOnStore) copy.append(safeLink("View on store", way.productUrl || product.productUrl, hostList));
    else copy.append(node("p", "muted", "No store page for this item"));
    const crossShop = ownCartNote(data, way.productId);
    if (crossShop) copy.append(crossShop);
    else if (actions.addToCart || way.overBudget) copy.append(addCartButton(data, way.productId, way.variantId));
    card.append(copy); list.append(card);
  }
  wrap.append(list);
}

function renderSuggestions(data) {
  const section = $("suggestions");
  const suggestions = (data.state?.suggestions || []).filter(item => !data.state?.observed?.[item.productId]?.genderDenial);
  const visible = suggestions.length > 0 && ["add_cart", "verify_cart", "prepare_checkout"].includes(data.state?.lastToolCall);
  section.hidden = !visible; if (!visible) return;
  const products = catalogOf(data);
  const list = node("div", "suggest-list");
  for (const suggestion of suggestions) {
    const product = products.get(suggestion.productId) || {};
    const observedVariants = data.state?.observed?.[suggestion.productId]?.variants || [];
    const variant = product.variants?.find((v) => v.available) || observedVariants.find((v) => v.available);
    const shop = shopOf(product, suggestion.site);
    const card = node("div", "suggest-card");
    card.append(gallery(product, shop));
    const copy = node("div", "suggest-copy");
    copy.append(node("p", "eyebrow", "You might also need"), node("h3", "", product.title || "A related item"));
    const view = safeLink("View on store", product.productUrl, shop.productHosts || shop.hosts || []); if (view) copy.append(view);
    if (variant) copy.append(node("p", "product-price", money(variant.currency, variant.price)));
    copy.append(node("p", "muted", englishReason(suggestion.reason, "a related item")));
    copy.append(ownCartNote(data, suggestion.productId) || addCartButton(data, suggestion.productId));
    card.append(copy); list.append(card);
  }
  section.replaceChildren(node("h2", "", "You might also need"), list);
}

/** Pure view model: one group per cart, in contiguous shop order. */
export function cartGroups(data, shops) {
  const state = data.state;
  const checked = state?.status === "waiting_for_human";
  const lines = (state?.cartSnapshot || []).map(line => {
    const inherited = state.previousCart?.find(p => p.variantId === line.variantId);
    const product = findProduct(data, line.productId) || findProduct(data, line.variantId) || {};
    const variant = product.variants?.find(v => v.id === line.variantId);
    return { ...line, title: line.title || product.title || inherited?.title || "Item in your cart",
      variantTitle: line.variantTitle || variant?.title || inherited?.variantTitle || "" };
  });
  const carts = [
    { shop: state?.cartRef?.shop || "mock.shop", lines, runName: data.runName, handedOffAt: data.handedOffAt,
      checkoutUrl: checked ? state.checkoutUrl : undefined, current: true, checked },
    ...(data.otherCarts || []).map(cart => ({ ...cart, current: false, checked: true })),
  ];
  const byShop = new Map();
  for (const cart of carts) {
    const shop = shops.get(cart.shop);
    const hosts = shop?.hosts || [];
    const allowed = cart.checkoutUrl && storeUrlAllowed(cart.checkoutUrl, hosts);
    if (!cart.lines.length || (!cart.current && !allowed)) continue;
    const name = shop?.name || cart.shop;
    const group = { ...cart, name, hosts,
      checkoutUrl: allowed && !data.running ? cart.checkoutUrl : undefined,
      subtotal: money(cart.lines[0].currency, cart.lines.reduce((sum, line) => sum + line.unitPrice * line.quantity, 0)),
      canRemove: cart.checked && !data.running && !data.emergencyStop && (cart.current || Boolean(cart.runName)),
    };
    if (!byShop.has(cart.shop)) byShop.set(cart.shop, []);
    byShop.get(cart.shop).push(group);
  }
  return [...byShop.values()].flatMap(groups => groups.map((group, index) => ({
    ...group, notice: index === 0 && groups.length > 1
      ? `${groups.length === 2 ? "Two" : groups.length} separate carts at ${group.name} — check out each one.` : undefined,
  })));
}

function renderCart(data) {
  const section = $("cart-check"), groups = cartGroups(data, shopByDomain);
  const empty = data.state?.status === "waiting_for_human" && data.state?.cartRef?.cartId && !data.state?.cartSnapshot?.length;
  section.hidden = !groups.length && !empty && !data.historicalCartNotice;
  section.replaceChildren();
  if (section.hidden) return;
  section.append(node("h2", "", "Your carts"));
  if (data.state?.mode === "mock") section.append(demoBadge());
  if (empty) section.append(node("p", "", "Your cart is empty"));
  if (data.historicalCartNotice) {
    section.append(node("p", "note-conflict", data.historicalCartNotice));
  }
  if (!groups.length) return;
  const scroll = node("div", "cart-table-scroll");
  const table = node("table", "cart-table");
  const head = node("thead", ""), headers = node("tr", "");
  for (const title of ["Shop", "Item", "Size", "Qty", "Price", "Action"]) {
    const th = node("th", "", title); th.scope = "col"; headers.append(th);
  }
  head.append(headers); table.append(head);
  const fullRow = (tag, className) => {
    const row = node("tr", className), cell = node(tag, "");
    cell.colSpan = 6; row.append(cell);
    return [row, cell];
  };
  for (const group of groups) {
    const body = node("tbody", "");
    if (group.notice) {
      const [row, cell] = fullRow("td", "cart-notice");
      cell.textContent = group.notice; body.append(row);
    }
    const [heading, label] = fullRow("th", "cart-group");
    label.scope = "rowgroup";
    label.append(node("strong", "", group.name));
    if (group.current) label.append(node("span", "", "This task"));
    if (group.handedOffAt) {
      const time = node("time", "muted", new Date(group.handedOffAt).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }));
      time.dateTime = group.handedOffAt; label.append(time);
    }
    label.append(node("span", "", `Subtotal: ${group.subtotal}`));
    if (group.checked) label.append(node("span", "verified", "✓ read back from the shop"));
    body.append(heading);
    for (const line of group.lines) {
      const row = node("tr", "");
      for (const value of [group.name, line.title, line.variantTitle || "—", `Qty ${line.quantity}`, money(line.currency, line.unitPrice)])
        row.append(node("td", "", value));
      const action = node("td", ""), remove = node("button", "add-suggestion", "Remove");
      remove.disabled = !group.canRemove || !line.variantId;
      remove.onclick = () => post("/api/cart/remove", { runName: group.runName, variantId: line.variantId });
      action.append(remove); row.append(action); body.append(row);
    }
    const checkout = safeLink(`Go to checkout at ${group.name} — you pay`, group.checkoutUrl, group.hosts, "checkout-button");
    const [actions, cell] = fullRow("td", "cart-actions");
    if (checkout) cell.append(checkout);
    if (group.current && group.checked) {
      const recheck = node("button", "recheck", "Re-check cart");
      recheck.disabled = Boolean(data.running);
      recheck.onclick = () => post("/api/recheck");
      cell.append(recheck);
    }
    if (cell.children.length) body.append(actions);
    table.append(body);
  }
  scroll.append(table);
  section.append(scroll, node("p", "checkout-note", "Carts expire on the store's side; re-check before paying. Each cart is checked out separately at its own shop."));
}

function renderIssues(data) {
  const issues = data.state?.dataIssues || [], card = $("data-issues"); card.hidden = !issues.length;
  if (!issues.length) return;
  const products = catalogOf(data);
  const groups = new Map();
  for (const issue of issues) {
    const key = issue.productId || "\u0000";
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(issue);
  }
  const wrap = node("div");
  for (const [key, list] of groups) {
    const product = key === "\u0000" ? null : (products.get(key) || {});
    const group = node("div", "issue-group");
    group.append(node("h3", "", product ? (product.title || findProduct(data, key)?.title || "A product I checked") : "Store-level"));
    for (const issue of list) {
      const item = node("div", "issue-item");
      item.append(node("p", "issue-problem", issue.issue), node("p", "quote", `“${issue.evidence}”`));
      group.append(item);
    }
    wrap.append(group);
  }
  card.replaceChildren(node("h2", "", "Data issues"), wrap);
}
function renderStop(data) {
  const card = $("stop-card"), report = data.stopReport; card.hidden = data.state?.status !== "stopped" || !report;
  if (!card.hidden) { const count = report?.uncertain?.length || 0; const uncertain = count ? ` ${count} request${count === 1 ? "" : "s"} may still be billed.` : ""; const reason = publicReason(report?.reason || data.state?.lastDecision, "I stopped before anything else changed."); const parts = [node("h2", "", "Stopped")]; if (data.state?.mode === "mock") parts.push(demoBadge()); parts.push(node("p", "", `${reason}${/[.!?]$/.test(reason) ? "" : "."}${uncertain}`)); for (const size of data.runDir ? sizeButtons(data.state) : []) { const button = node("button", "size-button", `Use ${size}`); button.onclick = () => replySize(size, data.runDir); parts.push(button); } if (data.state?.demoFallback) { const button = node("button", "demo-shop-button", "Use Demo shop"); button.onclick = () => startDemoShop(); parts.push(button); } card.replaceChildren(...parts); }
}
function renderPreferences(preferences) {
  const card = $("preference-card"); card.hidden = !preferences; if (!preferences) return;
  card.replaceChildren(node("strong", "", "Your preferences"), node("p", "muted", `Must be: ${preferences.required.join(", ") || "none"} · Avoid: ${preferences.avoided.join(", ") || "none"} · ${preferences.currency} ${preferences.perItemMax} per item · ${preferences.currency} ${preferences.cartMax} total`));
  $("pref-required").value = preferences.required.join(", "); $("pref-avoided").value = preferences.avoided.join(", "); $("pref-item").value = preferences.perItemMax; $("pref-cart").value = preferences.cartMax; $("pref-currency").value = preferences.currency; $("pref-about").value = preferences.about?.join(" ") || ""; for (const style of STYLE_IDS) { const box = $("style-" + style); if (box) box.checked = (preferences.styles || []).includes(style); }
}
function renderKey(status, running = false) {
  const key = status || { hasKey: false, source: "none", model: "scripted" };
  $("model-toggle").textContent = key.hasKey ? `Model: ${key.model} ✓` : "Model: not set — scripted demo";
  if (!key.hasKey) $("key-status").textContent = "No key saved. The scripted demo will run.";
  else $("key-status").textContent = `Saved ✓ ends in ••••${key.last4}${key.source === "interface" ? " (kept in memory until the server restarts)" : ""}`;
  $("key-input-field").hidden = key.hasKey; $("key-save").hidden = key.hasKey; $("key-change").hidden = !key.hasKey || key.source !== "interface";
  $("api-key").disabled = running;
  $("key-save").disabled = running;
  $("key-test").disabled = running || !key.hasKey;
  $("key-forget").disabled = running || key.source !== "interface";
  $("key-forget").title = key.source === "environment" ? "Change the environment variables and restart to remove an environment key." : "";
}
function auditEntry(entry, products, data) {
  const label = ({ search: "Searched", inspect: "Inspected", data_sweep: "Checked listing details", add_cart: "Added to cart", verify_cart: "Read back cart", prepare_checkout: "Prepared handoff", stop: "Stopped", flag_data_issue: "Flagged a data problem" })[entry.action] || String(entry.action || "Step").replaceAll("_", " ");
  const message = sentence(entry, products, data) || publicReason(entry.reason, entry.adapterSummary || "Recorded");
  const cost = Number(entry.stepCost?.estimatedUsd || 0).toFixed(4);
  const item = node("article", `audit-entry ${entry.gate === "deny" || entry.gate === "stop" ? "audit-warning" : ""}`); item.append(node("strong", "", `Step ${entry.step} · ${label} · Gate: ${entry.gate || "local"} · cost $${cost}`), node("p", "", message));
  const details = node("details"), pre = node("pre", ""); pre.textContent = JSON.stringify(entry, null, 2); details.append(node("summary", "", "Details"), pre); item.append(details); return item;
}

export function render(data) {
  lastData = data;
  const state = data.state || {}, timeline = data.timeline || [];
  $("task").placeholder = "Tell the concierge what you need";
  $("connection").textContent = data.running ? "Working" : state.status === "waiting_for_human" ? "Ready for you" : state.status || "Ready";
  renderKey(data.key, Boolean(data.running)); renderPreferences(data.preferences); if (data.running && data.state?.mode) renderShopStrip(data.state.mode); else if (!data.key?.hasKey) renderShopStrip("mock");
  $("start").disabled = Boolean(data.running || data.recoverable || data.emergencyStop); $("stop").disabled = Boolean(data.emergencyStop); $("unlock").hidden = !(data.emergencyStop || data.recoverable); $("unlock").disabled = Boolean(data.running); $("start-over").disabled = Boolean(data.running || data.emergencyStop); $("start-over").title = data.running ? "Stop the run first" : "";
  const products = catalogOf(data);
  const conversation = $("conversation"); conversation.replaceChildren(); if (state.taskContext) { const adjustment = state.taskContext.match(/\nAdditional request: (.+)$/)?.[1]; conversation.append(node("div", "task-divider", adjustment ? `Adjusting: ${adjustment}` : `New task: ${state.taskContext}`), node("p", "message message-user", state.taskContext)); } if (state.pairing) { const { items: [first], category } = state.pairing; conversation.append(node("p", "message", `Looking for ${category} to go with your ${first.name}${first.colour ? ` (${first.colour})` : ""} at ${first.shop}.`)); } if (state.mode === "mock") conversation.append(demoBadge()); if (state.mode === "real") { if (data.preferences?.currency === "CAD") conversation.append(node("p", "message message-warning", "Real shops price in GBP — I'm reading your budgets as GBP.")); else if (!data.preferences && state.profile) conversation.append(node("p", "message message-warning", `This task's budget: ${money(state.profile.currency, state.profile.perItemMax)} per item and ${money(state.profile.currency, state.profile.cartMax)} total.`)); } if (!state.pairing && state.previousCart?.length && !state.taskContext?.includes("\nAdditional request:")) { const names = state.previousCart.map((item) => item.title || item.productTitle || findProduct(data, item.productId)?.title).filter(Boolean).join(", ") || `${state.previousCart.length} item${state.previousCart.length === 1 ? "" : "s"}`; conversation.append(node("p", "message", `Your last cart (${names}) is left as it was — this is a new task.`)); } if (!data.key?.hasKey) conversation.append(node("p", "message", "No model key, so I'm using the fixed demo flow on the Demo shop. Add a key under Model to use real shops.")); if (!timeline.length) conversation.append(node("p", "empty", "Tell me what you need. I’ll explain each step and stop before checkout.")); timeline.forEach((entry) => { const message = sentence(entry, products, data); if (message) conversation.append(node("p", `message ${entry.gate === "deny" || entry.gate === "stop" ? "message-warning" : ""}`, message)); }); if (!data.running) { for (const note of state.recommendation?.pairingNotes || []) conversation.append(node("p", "message", note)); if (state.pairing && state.status === "waiting_for_human" && !state.addedThisRun) conversation.append(node("p", "message", state.finalSummary || "Your cart is unchanged.")); } if (data.queuedMessage) conversation.append(node("p", "message message-user", data.queuedMessage), node("p", "message", "I'll use that after this round.")); conversation.scrollTop = conversation.scrollHeight;
  if (state.mode === "real" && state.profile?.gender) {
    const { gender, genderSource } = state.profile;
    if (genderSource === "inferred") conversation.insertBefore(node("p", "message",
      `You didn't say men's or women's, so I'm picking ${gender}'s from what you told me. If that's wrong, press Stop or give me a new task.`),
      conversation.children[state.taskContext ? 2 : 0] || null);
    if (state.photoTextOnly) conversation.append(node("p", "message message-warning",
      `I couldn't look at the product photos with this model, so I judged ${gender}'s from the text only.`));
    conversation.scrollTop = conversation.scrollHeight;
  }
  renderRecommendation(data); renderOptions(data); renderSuggestions(data); renderCart(data); renderIssues(data); renderStop(data);
  if (cartNotice?.runDir === data.runDir && cartNotice?.text) {
    const notice = node("p", "message message-warning", cartNotice.text);
    notice.setAttribute("role", "status"); conversation.append(notice); conversation.scrollTop = conversation.scrollHeight;
  }
  $("adjust-card").hidden = !shouldShowAdjust(data);
  $("adjust-label").textContent = awaitingSize(state) ? "Tell me their size" : "Adjust this result";
  $("adjustment").placeholder = awaitingSize(state) ? "e.g. size L" : "e.g. 'a lighter colour', 'cheaper', 'size M'";
  $("adjust").textContent = awaitingSize(state) ? "Continue" : "Adjust this result";
  $("metric-step").textContent = String(state.step || 0); $("metric-tool").textContent = state.lastToolCall || "—"; $("metric-decision").textContent = englishReason(state.lastDecision, state.lastToolCall ? `${state.lastToolCall} completed safely` : "No decision yet"); const cost = state.cumulativeCost || {}; $("metric-cost").textContent = cost.costUnknown ? `cost unknown — capped at ${data.caps?.token ?? "N"} tokens` : `${cost.modelTokens || 0} tokens · $${Number(cost.estimatedUsd || 0).toFixed(6)}`;
  const modelCalls = timeline.filter((entry) => Number(entry.stepCost?.modelTokens || 0) > 0).length, denies = timeline.filter((entry) => entry.gate === "deny").length, issues = state.dataIssues?.length || 0, totalCost = Number(state.cumulativeCost?.estimatedUsd || 0).toFixed(6); $("audit-summary").textContent = `${state.step || 0} steps · ${modelCalls} model calls · $${totalCost} total · ${denies} Gate denials · ${issues} data problems${searchedLine(timeline) ? ` · ${searchedLine(timeline)}` : ""}`;
  const audit = $("audit-timeline"); audit.replaceChildren(); [...timeline].reverse().forEach((entry) => audit.append(auditEntry(entry, products, data))); if (!timeline.length) audit.append(node("p", "empty", "No audit entries yet.")); $("raw-stop-report").textContent = data.stopReport ? JSON.stringify(data.stopReport, null, 2) : "No stop report."; $("raw-audit-log").textContent = timeline.length ? timeline.map((entry) => JSON.stringify(entry)).join("\n") : "No audit entries yet.";
}
const OFFLINE_TEXT = "The concierge isn't running right now — restart it, then try again. Nothing was changed.";
function setOffline(offline) {
  if (typeof document === "undefined") return;
  let banner = document.getElementById("offline-banner");
  if (!banner) { banner = node("div", "offline-banner", OFFLINE_TEXT); banner.id = "offline-banner"; banner.setAttribute("role", "alert"); document.body.prepend(banner); }
  banner.hidden = !offline;
}

/** Every GET the page makes goes through here: an unreachable concierge shows the banner instead of failing silently. */
async function getJson(path) {
  try { const result = await fetch(path).then((response) => response.json()); setOffline(false); return result; }
  catch (error) { setOffline(true); throw error; }
}

async function post(path, body) {
  const cartAction = ["/api/suggest/add", "/api/cart/remove", "/api/recheck"].includes(path);
  const runDir = lastData?.runDir;
  if (cartAction) cartNotice = undefined;
  let response, result;
  try {
    response = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body || {}) });
    result = await response.json();
  } catch {
    // The page is still open but the concierge process is gone: say so instead of a button that silently does nothing.
    const text = OFFLINE_TEXT;
    if (lastData) { cartNotice = { runDir, text }; render(lastData); }
    setOffline(true);
    return { accepted: false, reason: text };
  }
  setOffline(false);
  if (!response.ok) {
    const text = result.reason || result.error || "Request failed";
    if (cartAction && lastData) { cartNotice = { runDir, text }; render(lastData); }
    else window.alert(text);
  }
  return result;
}
async function remove(path) { let response, result; try { response = await fetch(path, { method: "DELETE", headers: { "content-type": "application/json" }, body: "{}" }); result = await response.json(); } catch { setOffline(true); return null; } setOffline(false); if (!response.ok) window.alert(result.error || "Request failed"); return response.ok ? result : null; }

/** The "Use Demo shop" button on a both-shops-unreachable stop card: switch to mock.shop on the same task. */
function startDemoShop() {
  const base = (lastData?.state?.taskContext || "").split("\nAdditional request:")[0].trim();
  return post("/api/start", { task: $("task").value.trim() || base, mode: "mock", holdBack: $("hold-back").checked });
}

if (typeof document !== "undefined") {
  for (const style of STYLE_IDS) {
    const box = $("style-" + style);
    if (box) box.addEventListener("change", () => {
      const selected = toggleStyle(STYLE_IDS.filter((s) => $("style-" + s)?.checked && s !== style), style, box.checked);
      for (const s of STYLE_IDS) if ($("style-" + s)) $("style-" + s).checked = selected.includes(s);
    });
  }
  await loadProviders();
  await loadShops();
  let useDemo = false;
  const holdBack = $("hold-back");
  holdBack.checked = holdBackEnabled();
  holdBack.onchange = () => { setHoldBack(holdBack.checked); if (lastData) render(lastData); };
  let shopMode = "real"; // Ask defaults to Real shops; Demo is entered only by a human click (Alex or "Use Demo shop").
  const setShopMode = (mode) => { shopMode = mode; $("pref-currency").value = mode === "real" ? "GBP" : "CAD"; renderShopStrip(mode === "demo" ? "mock" : "real"); };
  $("demo").onclick = async () => { const demo = await getJson("/api/demo-user"); $("task").value = demo.task; useDemo = true; setShopMode("demo"); $("conversation").append(node("p", "message", "Alex's example runs on the demo shop.")); };
  const submitTask = () => post("/api/start", { task: $("task").value, mode: shopMode === "demo" ? "mock" : "real", useDemo, holdBack: holdBack.checked });
  $("start").onclick = () => { submitTask(); useDemo = false; setShopMode("real"); }; $("stop").onclick = () => post("/api/stop"); $("unlock").onclick = () => post("/api/unlock");
  $("adjust").onclick = () => post("/api/follow-up", { message: $("adjustment").value, holdBack: holdBack.checked });
  $("start-over").onclick = async () => { const result = await post("/api/start-over"); if (result?.cleared) { useDemo = false; setShopMode("real"); $("task").value = ""; $("adjustment").value = ""; render(await getJson("/api/status")); } };
  $("preference-toggle").onclick = () => { $("preference-panel").hidden = !$("preference-panel").hidden; };
  $("preference-save").onclick = async () => { const response = await post("/api/preferences", { required: $("pref-required").value, avoided: $("pref-avoided").value, perItemMax: $("pref-item").value, cartMax: $("pref-cart").value, currency: $("pref-currency").value, about: $("pref-about").value, styles: STYLE_IDS.filter((style) => $("style-" + style)?.checked) }); if (response?.preferences) { useDemo = false; renderPreferences(response.preferences); $("preference-panel").hidden = true; } };
  $("key-save").onclick = async () => { const input = $("api-key"); const response = await post("/api/key", { protocol: $("protocol").value, baseUrl: $("base-url").value.trim(), model: currentModelValue(), key: input.value }); if (response?.key) { input.value = ""; $("key-result").textContent = "Saved."; $("key-result").className = "key-result good"; renderKey(response.key); syncModelForm(response.key); } };
  $("key-change").onclick = () => { $("key-input-field").hidden = false; $("key-save").hidden = false; $("key-change").hidden = true; $("api-key").focus(); };
  $("key-test").onclick = async () => { $("key-result").textContent = "Testing…"; $("key-result").className = "key-result"; const response = await post("/api/key/test"); const text = { usable: "Key is usable.", rejected: "Key was rejected (401).", network_error: "Network error while testing the key." }[response?.result] || "Could not test the key."; $("key-result").textContent = text; $("key-result").className = `key-result ${response?.result === "usable" ? "good" : "bad"}`; };
  $("key-forget").onclick = async () => { const response = await remove("/api/key"); if (response?.key) { $("api-key").value = ""; $("key-result").textContent = "Interface key forgotten."; $("key-result").className = "key-result"; renderKey(response.key); syncModelForm(response.key); } };
  document.querySelectorAll("[data-tab]").forEach((button) => button.addEventListener("click", () => { document.querySelectorAll("[data-tab]").forEach((item) => item.classList.toggle("active", item === button)); $("concierge-page").hidden = button.dataset.tab !== "concierge"; $("audit-page").hidden = button.dataset.tab !== "audit"; }));
  const events = new EventSource("/api/events"); events.onopen = () => { $("connection-dot").classList.add("online"); setOffline(false); }; events.onerror = () => { $("connection-dot").classList.remove("online"); setOffline(true); }; let receivedEvent = false; events.onmessage = (event) => { receivedEvent = true; render(JSON.parse(event.data)); }; getJson("/api/status").then((data) => { if (!receivedEvent) render(data); syncModelForm(lastData?.key || data.key); });
}
