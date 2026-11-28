export function storeUrlAllowed(value, hosts) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && hosts.some((host) => url.hostname === host || url.hostname.endsWith(`.${host}`));
  } catch { return false; }
}

/**
 * The only action an "Other ways" card can expose is a "View on store" link. It never gets an
 * add-to-cart button — these cards are information only, and the Gate never adds an over-budget
 * item to the cart. Kept as a pure function so the invariant is covered by a unit test.
 */
export function otherWayCardActions(way, hosts) {
  return { addToCart: false, viewOnStore: Boolean(way && way.productUrl && storeUrlAllowed(way.productUrl, hosts)) };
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
  providers = await fetch("/api/providers").then((r) => r.json());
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

async function loadShops() {
  const shops = await fetch("/api/shops").then((response) => response.json());
  const list = $("shops"); list.replaceChildren();
  for (const shop of shops) {
    shopByDomain.set(shop.domain, shop);
    const card = node("article", "shop-card");
    const title = safeLink(shop.name, shop.homeUrl, shop.hosts, "shop-name") || node("strong", "shop-name", shop.name);
    card.append(title, node("span", "shop-scope", shop.capability), node("span", "shop-currency", shop.currency)); list.append(card);
  }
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
  [/Plan ended without completing checkout handoff/, () => "I ran out of steps before reaching a checkout handoff"],
  [/Total steps exceeded the limit/, () => "it reached the 60-step safety limit"],
  [/cost.*exceeding the .* limit/, () => "it reached the spending limit for one task"],
  [/Item was not added/, () => "that item couldn't be added; your cart is unchanged"],
];
function englishReason(value, fallback) {
  const text = String(value || "");
  // Only CJK text needs translating; English reasons often contain "—", "£" or "’" and are shown as they are.
  if (!/[㐀-鿿]/.test(text)) return text;
  for (const [pattern, render] of REASON_PATTERNS) { const m = text.match(pattern); if (m) return render(m); }
  return fallback;
}
function publicReason(value, fallback) {
  const reason = englishReason(value, fallback);
  return /gid:\/\/|\b(?:variant|line|product)Id\b|[{}]|(?:^|\s)[\w.]+=[^\s]/i.test(reason) ? fallback : reason;
}
export function timelineMessage(entry, products = new Map()) {
  const p = entry.params || {}, shop = p.site || p.domain || "the shop";
  const product = products.get(p.productId);
  const productName = product?.title || "that item";
  if (entry.action === "flag_data_issue" && entry.gate !== "allow") return null;
  if (entry.gate === "stop") return `I stopped: ${publicReason(entry.reason, "the task could not continue safely")}.`;
  if (entry.action === "data_sweep") {
    const count = Number(p.confirmedCount || 0);
    return count === 0
      ? "Checked this listing's details for mistakes — none found."
      : `Found ${count} problem${count === 1 ? "" : "s"} in this listing's details — I won't rely on ${count === 1 ? "it" : "them"}.`;
  }
  if (entry.gate === "deny") {
    if (String(entry.reason || "").startsWith("Couldn't find ")) return String(entry.reason);
    const reason = publicReason(entry.reason, "the verified product data did not meet the requirement");
    return `Skipped ${productName}: ${reason}.`;
  }
  if (entry.action === "search") { const count = String(entry.adapterSummary || "").match(/\d+/)?.[0]; return `Looking at ${shop} for '${p.query || "your request"}'… ${count ? `found ${count}` : "search complete"}.`; }
  if (entry.action === "inspect") return `Checking ${productName}: material, sizes, price.`;
  if (entry.action === "read_reviews") return `Checking the available rating summary for ${shop}.`;
  if (entry.action === "compare") return `Comparing ${p.productIds?.length || 0} verified options.`;
  if (entry.action === "add_cart") {
    const variant = product?.variants?.find((v) => v.id === p.variantId)?.title;
    return `Added ${productName}${variant ? ` (${variant})` : ""}, ${money(p.currency, p.unitPrice)}, to your cart.`;
  }
  if (entry.action === "verify_cart") return /^(Cart matches strict verification|Cart is empty and verified)$/.test(entry.adapterSummary || "") ? "Re-read the cart from the shop: it matches." : `The cart did not match what I added. I stopped before handoff.`;
  if (entry.action === "flag_data_issue") return `I don't trust this listing: ${englishReason(entry.reason, "the product data conflicts")}.`;
  if (entry.action === "suggest_item") return `Suggested something she might also need: ${englishReason(entry.reason, "a related item")}.`;
  if (entry.action === "prepare_checkout") return "Everything is checked. The shop's handoff link is ready for you.";
  if (entry.action === "stop" || entry.gate === "stop") return `I stopped: ${publicReason(entry.reason, "the task could not continue safely")}.`;
  return publicReason(entry.reason || entry.adapterSummary, `${entry.action} complete.`);
}

const sentence = timelineMessage;

function selected(data) {
  const state = data.state || {}, expected = state.cartRef?.expectedLine || state.cartSnapshot?.[0];
  if (!expected) return {};
  const product = (state.candidates || []).find((item) => item.id === expected.productId) || {};
  const variant = product.variants?.find((item) => item.id === expected.variantId) || {};
  const add = [...(data.timeline || [])].reverse().find((item) => item.action === "add_cart");
  return { expected, product, variant, add };
}

function productTitle(data, productId) {
  const product = (data.state?.candidates || []).find((item) => item.id === productId);
  return product?.title || productId || "that item";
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
  const visible = Boolean(rec && expected && ["add_cart", "verify_cart", "prepare_checkout"].includes(data.state?.lastToolCall));
  section.hidden = !visible; if (!visible) return;
  const shop = shopByDomain.get(add?.params?.domain) || { name: add?.params?.site || "Shop", hosts: [], imageHosts: [] };
  const media = node("div", "product-media");
  if (product.imageUrl && storeUrlAllowed(product.imageUrl, shop.imageHosts || shop.hosts)) { const image = node("img"); image.src = product.imageUrl; image.alt = product.title || "Recommended product"; media.append(image); }
  else media.append(node("div", "image-placeholder", "Product image unavailable"));
  const body = node("div", "product-copy");
  body.append(node("p", "eyebrow", `Recommended from ${shop.name}`), node("h2", "", product.title || "Your selected item"), node("p", "product-price", `${money(expected.currency, expected.unitPrice)} item price`), node("p", "muted", variant.title || expected.variantId));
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
  section.replaceChildren(media, body);
}

function renderOptions(data) {
  const section = $("options");
  const rec = data.state?.recommendation;
  const visible = Boolean(rec && (rec.options.length || rec.ruledOut.length || rec.otherWays?.length) && ["add_cart", "verify_cart", "prepare_checkout"].includes(data.state?.lastToolCall));
  section.hidden = !visible; if (!visible) return;
  const { add } = selected(data);
  const shop = shopByDomain.get(add?.params?.domain) || { name: add?.params?.site || "mock.shop", imageHosts: [], hosts: [] };
  const canSwitch = shop.name === "mock.shop";
  const products = new Map((data.state?.candidates || []).map((product) => [product.id, product]));
  const wrap = node("div");
  if (rec.options.length) {
    wrap.append(node("h2", "", "Other options I considered"));
    const list = node("div", "option-list");
    for (const option of rec.options) {
      const product = products.get(option.productId) || {};
      const card = node("div", "suggest-card");
      if (product.imageUrl && storeUrlAllowed(product.imageUrl, shop.imageHosts || shop.hosts)) { const image = node("img"); image.src = product.imageUrl; image.alt = product.title || option.productId; card.append(image); }
      const copy = node("div", "suggest-copy");
      copy.append(node("h3", "", product.title || option.productId), node("p", "product-price", money(option.currency, option.price)), node("p", "muted", option.tradeoff));
      appendReviewSummary(copy, option.reviewSummary);
      if (canSwitch) {
        const button = node("button", "add-suggestion", "Switch to this");
        button.disabled = Boolean(data.running);
        button.onclick = () => post("/api/switch", { productId: option.productId });
        copy.append(button);
      }
      card.append(copy); list.append(card);
    }
    wrap.append(list);
  }
  appendOtherWays(wrap, data, rec, shop, products);
  if (rec.ruledOut.length) {
    wrap.append(node("h2", "", "Ruled out"));
    const list = node("div", "ruled-out-list");
    for (const item of rec.ruledOut) {
      const product = products.get(item.productId) || {};
      list.append(node("p", "ruled-out", `${product.title || item.productId} — ${item.reason}`));
    }
    wrap.append(list);
  }
  section.replaceChildren(wrap);
}

function appendOtherWays(wrap, data, rec, shop, products) {
  const ways = rec.otherWays || [];
  if (!ways.length) return;
  const head = node("div", "section-head");
  head.append(node("h2", "", "Other ways to choose"));
  const toggle = node("label", "hold-back", "Hold me back");
  const checkbox = node("input");
  checkbox.type = "checkbox";
  checkbox.checked = holdBackEnabled();
  checkbox.addEventListener("change", () => { setHoldBack(checkbox.checked); render(lastData); });
  toggle.prepend(checkbox);
  head.append(toggle);
  wrap.append(head);

  const list = node("div", "other-ways-list");
  const hostList = shop.productHosts || shop.hosts || [];
  for (const way of ways) {
    if (holdBackEnabled() && way.overBudget) continue;
    const product = products.get(way.productId) || {};
    const card = node("div", "other-way-card");
    const copy = node("div", "other-way-copy");
    copy.append(node("h3", "", way.title || product.title || way.productId));
    copy.append(node("p", "product-price", money(way.currency, way.price)));
    copy.append(node("p", "other-way-delta", way.delta));
    for (const line of way.evidence || []) copy.append(node("p", "muted", line));
    if (way.overBudget) copy.append(node("p", "over-budget", "Over your budget — the concierge won't add this"));
    const actions = otherWayCardActions(way, hostList);
    if (actions.viewOnStore) copy.append(safeLink("View on store", way.productUrl, hostList));
    else copy.append(node("p", "muted", "No store page for this item"));
    card.append(copy); list.append(card);
  }
  wrap.append(list);
}

function renderSuggestions(data) {
  const section = $("suggestions");
  const suggestions = data.state?.suggestions || [];
  const visible = suggestions.length > 0 && ["add_cart", "verify_cart", "prepare_checkout"].includes(data.state?.lastToolCall);
  section.hidden = !visible; if (!visible) return;
  const products = new Map((data.state?.candidates || []).map((p) => [p.id, p]));
  const list = node("div", "suggest-list");
  for (const suggestion of suggestions) {
    const product = products.get(suggestion.productId) || {};
    const observedVariants = data.state?.observed?.[suggestion.productId]?.variants || [];
    const variant = product.variants?.find((v) => v.available) || observedVariants.find((v) => v.available);
    const shop = shopByDomain.get(suggestion.site) || { imageHosts: [], hosts: [] };
    const card = node("div", "suggest-card");
    if (product.imageUrl && storeUrlAllowed(product.imageUrl, shop.imageHosts || shop.hosts)) { const image = node("img"); image.src = product.imageUrl; image.alt = product.title || suggestion.productId; card.append(image); }
    const copy = node("div", "suggest-copy");
    copy.append(node("p", "eyebrow", "You might also need"), node("h3", "", product.title || suggestion.productId));
    if (variant) copy.append(node("p", "product-price", money(variant.currency, variant.price)));
    copy.append(node("p", "muted", englishReason(suggestion.reason, "a related item")));
    const button = node("button", "add-suggestion", "Add to cart");
    button.disabled = Boolean(data.running);
    button.onclick = () => post("/api/suggest/add", { productId: suggestion.productId });
    copy.append(button);
    card.append(copy); list.append(card);
  }
  section.replaceChildren(node("h2", "", "You might also need"), list);
}

function renderCart(data) {
  const section = $("cart-check"), lines = data.state?.cartSnapshot || [];
  section.hidden = !lines.length; if (!lines.length) return;
  const { product, variant } = selected(data), list = node("div", "cart-lines");
  for (const line of lines) { const row = node("div", "cart-line"); row.append(node("strong", "", product.title || line.productId), node("span", "", line.variantTitle || variant?.title || line.variantId), node("span", "", `Qty ${line.quantity}`), node("span", "", money(line.currency, line.unitPrice)), node("span", "verified", "✓ read back from the shop")); list.append(row); }
  const add = [...(data.timeline || [])].reverse().find((e) => e.action === "add_cart"), shop = shopByDomain.get(add?.params?.domain) || { hosts: [] };
  section.replaceChildren(node("h2", "", "Cart check"), list);
  const checkout = safeLink("Go to checkout — you pay", data.state?.checkoutUrl, shop.hosts, "checkout-button");
  if (checkout) {
    section.append(checkout,
      node("p", "checkout-note", "Cart prepared; link may expire. Price and availability may change. Review before paying."),
      node("p", "checkout-note", "Your items are already in this checkout — nothing to re-add. Signing in on the store's page only fills in your saved address and payment. The concierge never logs in and never sees your account."));
    if (data.state?.status === "waiting_for_human") {
      const recheck = node("button", "recheck", "Re-check cart");
      recheck.disabled = Boolean(data.running);
      recheck.onclick = () => post("/api/recheck");
      section.append(recheck, node("p", "muted", "If the link expired or the cart looks wrong, re-check reads the same cart back — it never builds a new one."));
    }
  }
}

function renderIssues(data) {
  const issues = data.state?.dataIssues || [], card = $("data-issues"); card.hidden = !issues.length;
  if (!issues.length) return;
  const products = new Map((data.state?.candidates || []).map((product) => [product.id, product]));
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
    group.append(node("h3", "", product ? (product.title || key) : "Store-level"));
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
  const card = $("stop-card"), report = data.stopReport; card.hidden = data.state?.status !== "stopped";
  if (!card.hidden) { const count = report?.uncertain?.length || 0; const uncertain = count ? ` ${count} request${count === 1 ? "" : "s"} may still be billed.` : ""; const reason = englishReason(report?.reason || data.state?.lastDecision, "the task could not continue safely"); card.replaceChildren(node("h2", "", "Stopped safely"), node("p", "", `I stopped because ${reason}.${uncertain}`)); }
}
function renderPreferences(preferences) {
  const card = $("preference-card"); card.hidden = !preferences; if (!preferences) return;
  card.replaceChildren(node("strong", "", "Your preferences"), node("p", "muted", `Must be: ${preferences.required.join(", ") || "none"} · Avoid: ${preferences.avoided.join(", ") || "none"} · ${preferences.currency} ${preferences.perItemMax} per item · ${preferences.currency} ${preferences.cartMax} total`));
  $("pref-required").value = preferences.required.join(", "); $("pref-avoided").value = preferences.avoided.join(", "); $("pref-item").value = preferences.perItemMax; $("pref-cart").value = preferences.cartMax; $("pref-currency").value = preferences.currency; $("pref-about").value = preferences.about?.join(" ") || "";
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
function auditEntry(entry, products) {
  const label = ({ search: "Searched", inspect: "Inspected", data_sweep: "Checked listing details", add_cart: "Added to cart", verify_cart: "Read back cart", prepare_checkout: "Prepared handoff", stop: "Stopped", flag_data_issue: "Flagged a data problem" })[entry.action] || String(entry.action || "Step").replaceAll("_", " ");
  const message = sentence(entry, products) || publicReason(entry.reason, entry.adapterSummary || "Recorded");
  const cost = Number(entry.stepCost?.estimatedUsd || 0).toFixed(4);
  const item = node("article", `audit-entry ${entry.gate === "deny" || entry.gate === "stop" ? "audit-warning" : ""}`); item.append(node("strong", "", `Step ${entry.step} · ${label} · Gate: ${entry.gate || "local"} · cost $${cost}`), node("p", "", message));
  const details = node("details"), pre = node("pre", ""); pre.textContent = JSON.stringify(entry, null, 2); details.append(node("summary", "", "Details"), pre); item.append(details); return item;
}

export function render(data) {
  lastData = data;
  const state = data.state || {}, timeline = data.timeline || [];
  $("task").placeholder = "Tell the concierge what you need";
  $("connection").textContent = data.running ? "Working" : state.status === "waiting_for_human" ? "Ready for you" : state.status || "Ready";
  renderKey(data.key, Boolean(data.running)); renderPreferences(data.preferences);
  $("start").disabled = Boolean(data.running || data.recoverable); $("real-start").disabled = Boolean(data.running || data.recoverable); $("stop").disabled = !data.running; $("unlock").hidden = !(data.emergencyStop || data.recoverable); $("start-over").disabled = Boolean(data.running); $("start-over").title = data.running ? "Stop the run first" : "";
  const products = new Map((state.candidates || []).map((product) => [product.id, product]));
  const conversation = $("conversation"); conversation.replaceChildren(); if (state.taskContext) { const adjustment = state.taskContext.match(/\nAdditional request: (.+)$/)?.[1]; conversation.append(node("div", "task-divider", adjustment ? `Adjusting: ${adjustment}` : `New task: ${state.taskContext}`), node("p", "message message-user", state.taskContext)); } if (state.previousCart?.length && !state.taskContext?.includes("\nAdditional request:")) { const names = state.previousCart.map((item) => item.title || item.productTitle || item.productId).filter(Boolean).join(", ") || `${state.previousCart.length} item${state.previousCart.length === 1 ? "" : "s"}`; conversation.append(node("p", "message", `Your last cart (${names}) is left as it was — this is a new task.`)); } if (!data.key?.hasKey) conversation.append(node("p", "message", "No API key yet, so I'm using the fixed demo flow.")); if (!timeline.length) conversation.append(node("p", "empty", "Tell me what you need. I’ll explain each step and stop before checkout.")); timeline.forEach((entry) => { const message = sentence(entry, products); if (message) conversation.append(node("p", `message ${entry.gate === "deny" || entry.gate === "stop" ? "message-warning" : ""}`, message)); }); if (data.queuedMessage) conversation.append(node("p", "message message-user", data.queuedMessage), node("p", "message", "I'll use that after this round.")); conversation.scrollTop = conversation.scrollHeight;
  renderRecommendation(data); renderOptions(data); renderSuggestions(data); renderCart(data); renderIssues(data); renderStop(data);
  $("adjust-card").hidden = data.running || !state.taskContext || !["waiting_for_human", "stopped"].includes(state.status);
  $("metric-step").textContent = String(state.step || 0); $("metric-tool").textContent = state.lastToolCall || "—"; $("metric-decision").textContent = englishReason(state.lastDecision, state.lastToolCall ? `${state.lastToolCall} completed safely` : "No decision yet"); const cost = state.cumulativeCost || {}; $("metric-cost").textContent = cost.costUnknown ? `cost unknown — capped at ${data.caps?.token ?? "N"} tokens` : `${cost.modelTokens || 0} tokens · $${Number(cost.estimatedUsd || 0).toFixed(6)}`;
  const modelCalls = timeline.filter((entry) => Number(entry.stepCost?.modelTokens || 0) > 0).length, denies = timeline.filter((entry) => entry.gate === "deny").length, issues = state.dataIssues?.length || 0, totalCost = Number(state.cumulativeCost?.estimatedUsd || 0).toFixed(6); $("audit-summary").textContent = `${state.step || 0} steps · ${modelCalls} model calls · $${totalCost} total · ${denies} Gate denials · ${issues} data problems`;
  const audit = $("audit-timeline"); audit.replaceChildren(); [...timeline].reverse().forEach((entry) => audit.append(auditEntry(entry, products))); if (!timeline.length) audit.append(node("p", "empty", "No audit entries yet.")); $("raw-stop-report").textContent = data.stopReport ? JSON.stringify(data.stopReport, null, 2) : "No stop report."; $("raw-audit-log").textContent = timeline.length ? timeline.map((entry) => JSON.stringify(entry)).join("\n") : "No audit entries yet.";
}
async function post(path, body) { const response = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body || {}) }); const result = await response.json(); if (!response.ok) window.alert(result.reason || result.error || "Request failed"); return result; }
async function remove(path) { const response = await fetch(path, { method: "DELETE", headers: { "content-type": "application/json" }, body: "{}" }); const result = await response.json(); if (!response.ok) window.alert(result.error || "Request failed"); return response.ok ? result : null; }

if (typeof document !== "undefined") {
  await loadProviders();
  await loadShops();
  let useDemo = false;
  $("demo").onclick = async () => { const demo = await fetch("/api/demo-user").then((r) => r.json()); $("task").value = demo.task; useDemo = true; };
  const submitTask = (mode) => post("/api/start", { task: $("task").value, mode, useDemo });
  $("start").onclick = () => submitTask("mock"); $("real-start").onclick = () => submitTask("real"); $("stop").onclick = () => post("/api/stop"); $("unlock").onclick = () => post("/api/unlock");
  $("adjust").onclick = () => post("/api/follow-up", { message: $("adjustment").value });
  $("start-over").onclick = async () => { const result = await post("/api/start-over"); if (result?.cleared) { useDemo = false; $("task").value = ""; $("adjustment").value = ""; render(await fetch("/api/status").then((response) => response.json())); } };
  $("preference-toggle").onclick = () => { $("preference-panel").hidden = !$("preference-panel").hidden; };
  $("preference-save").onclick = async () => { const response = await post("/api/preferences", { required: $("pref-required").value, avoided: $("pref-avoided").value, perItemMax: $("pref-item").value, cartMax: $("pref-cart").value, currency: $("pref-currency").value, about: $("pref-about").value }); if (response?.preferences) { useDemo = false; renderPreferences(response.preferences); $("preference-panel").hidden = true; } };
  $("key-save").onclick = async () => { const input = $("api-key"); const response = await post("/api/key", { protocol: $("protocol").value, baseUrl: $("base-url").value.trim(), model: currentModelValue(), key: input.value }); if (response?.key) { input.value = ""; $("key-result").textContent = "Saved."; $("key-result").className = "key-result good"; renderKey(response.key); syncModelForm(response.key); } };
  $("key-change").onclick = () => { $("key-input-field").hidden = false; $("key-save").hidden = false; $("key-change").hidden = true; $("api-key").focus(); };
  $("key-test").onclick = async () => { $("key-result").textContent = "Testing…"; $("key-result").className = "key-result"; const response = await post("/api/key/test"); const text = { usable: "Key is usable.", rejected: "Key was rejected (401).", network_error: "Network error while testing the key." }[response?.result] || "Could not test the key."; $("key-result").textContent = text; $("key-result").className = `key-result ${response?.result === "usable" ? "good" : "bad"}`; };
  $("key-forget").onclick = async () => { const response = await remove("/api/key"); if (response?.key) { $("api-key").value = ""; $("key-result").textContent = "Interface key forgotten."; $("key-result").className = "key-result"; renderKey(response.key); syncModelForm(response.key); } };
  document.querySelectorAll("[data-tab]").forEach((button) => button.addEventListener("click", () => { document.querySelectorAll("[data-tab]").forEach((item) => item.classList.toggle("active", item === button)); $("concierge-page").hidden = button.dataset.tab !== "concierge"; $("audit-page").hidden = button.dataset.tab !== "audit"; }));
  const events = new EventSource("/api/events"); events.onopen = () => $("connection-dot").classList.add("online"); events.onerror = () => $("connection-dot").classList.remove("online"); events.onmessage = (event) => render(JSON.parse(event.data)); fetch("/api/status").then((response) => response.json()).then((data) => { render(data); syncModelForm(data.key); });
}
