import { createServer, type ServerResponse } from "node:http";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Action } from "./actions.ts";
import { MockShopAdapter } from "./adapters/mockshop.ts";
import { ModelPlanner } from "./model-planner.ts";
import type { Planner } from "./planner.ts";
import { RulePlanner, SuggestedAddPlanner } from "./planner.ts";
import type { PlanningShop } from "./adapters/types.ts";
import { Runner, loadPolicy, loadProfile, readActiveCart } from "./runner.ts";
import { check, type GateState } from "./gate.ts";
import { ConciergeService, isAwaitingSize, sizeReply } from "./service.ts";
import { configuredRunsRoot, humanUnlock, setStop, StopController, STOP_LOCKED } from "./stop.ts";
import { ShopMcpRouter } from "./adapters/shopmcp.ts";
import { ALEX_RULE_INPUT, DEMO_TASK_PROFILE, mockProfile, REAL_STORE_PROFILE } from "./profiles.ts";
import { resolveProfile, resolveStartMode } from "./start-request.ts";
import { shopPresentation } from "./shop-presentation.ts";
import { buildSuggestedAddAction } from "./suggest.ts";
import { ApiKeyStore, environmentConfig } from "./api-key.ts";
import { loadPricing } from "./pricing.ts";
import { loadProviders, presetFor } from "./providers.ts";
import { parseStopReport, rejectConsoleRequest } from "./local-console.ts";
import { PreferenceStore, taskProfile } from "./preferences.ts";
import { addBudget, budgetMoney } from "./add-budget.ts";
import { isPairingRequest } from "./pairing.ts";
import type { StartRequest } from "./service.ts";
import { publicHandoff, readHandoffs, runNames } from "./handoff.ts";
import demoUser from "../fixtures/demo-user.json" with { type: "json" };

const root = process.cwd();
const runsRoot = configuredRunsRoot();
const clients = new Set<ServerResponse>();
const apiKeys = new ApiKeyStore(environmentConfig());
function activeModelStatus() {
  return process.env.MODEL === "scripted" ? { hasKey: false, source: "none", model: "scripted" } : apiKeys.status();
}
const preferences = new PreferenceStore(join(runsRoot, "PREFERENCES.json"));
let pendingMessage: string | undefined;
let clearGeneration = 0;
let clearedAtMemory = "";
let historicalCartNotice: string | undefined;
let historicalCartStopped = false;

function followUpProfile(state: import("./runner.ts").RunState, task: string, keyless: boolean) {
  if (!keyless || state.mode !== "mock" || !state.profile) return state.profile;
  const saved = preferences.get();
  // Alex's cotton requirement described the tee. Don't impose it on a newly requested piece.
  const base = state.taskContext === demoUser.task && !saved
    ? { ...state.profile, required: [], avoided: ["final sale"] }
    : state.profile;
  return taskProfile(task, base ?? DEMO_TASK_PROFILE);
}

function plannerFor(shop: PlanningShop, task: string, realMode: boolean, selectedProfile?: any, roundSummary?: string, holdBack?: boolean, pairing?: StartRequest["pairing"], adjustment?: string): Planner {
  const config = apiKeys.config();
  const useModel = process.env.MODEL !== "scripted" && Boolean(config);
  const defaultSearch = !realMode && !pairing && adjustment === undefined && task === demoUser.task;
  const profile = selectedProfile ?? (realMode ? REAL_STORE_PROFILE : defaultSearch || useModel ? mockProfile() : DEMO_TASK_PROFILE);
  if (!useModel) return new RulePlanner({ shop, profile: realMode ? { size: "S", ...profile } : profile, task: adjustment ?? task, pairing, holdBack,
    adjustmentOnly: Boolean(adjustment), ...(defaultSearch ? ALEX_RULE_INPUT : {}), ...(realMode && adjustment ? { query: adjustment } : {}) });
  return new ModelPlanner({
    protocol: config!.protocol,
    baseUrl: config!.baseUrl,
    model: config!.model,
    apiKey: config!.apiKey,
    taskContext: task,
    adjustment: realMode ? undefined : adjustment,
    roundSummary,
    realMode,
    shop,
    holdBack, pairing,
    profile: { ...profile, soft: profile.soft ?? [] },
    extraBody: presetFor(config!.protocol, config!.baseUrl)?.extraBody,
  });
}

const service = new ConciergeService({
  runsRoot,
  runFactory: (request) => {
    if (request?.historicalCartEdit) historicalCartNotice = undefined;
    const real = request?.mode === "real" || request?.resume?.state?.mode === "real" || Boolean(request?.resume?.state?.cartRef?.shop && request.resume.state.cartRef.shop !== "mock.shop");
    const humanCartEdit = Boolean(request?.removeItem || request?.recheck || request?.addSuggested);
    const pairing = request?.pairing ?? request?.resume?.state?.pairing;
    const holdBack = request?.holdBack ?? request?.resume?.state?.holdBack ?? false;
    const taskContext = request?.taskContext ?? request?.task ?? request?.resume?.state?.taskContext ?? "";
    const adjustment = request?.adjustment ?? request?.resume?.state?.adjustment;
    const followUp = request?.followUp ?? request?.resume?.state?.followUp;
    const selectedProfile = request?.profile ?? request?.resume?.state?.profile ??
      (real ? REAL_STORE_PROFILE : taskContext === demoUser.task ? mockProfile() : DEMO_TASK_PROFILE);
    // The pairing search needs to see the official price even when that item can't be added.
    // This affects discovery only; neither a listing nor a model action gets extra Gate budget.
    const searchMax = pairing ? null : real ? Math.floor(selectedProfile.perItemMax * (holdBack ? 100 : 110) + 1e-7) : undefined;
    const adapter = real ? new ShopMcpRouter(searchMax) : new MockShopAdapter(undefined, humanCartEdit || Boolean(pairing));
    let planner: Planner = plannerFor(adapter, real && !taskContext ? "clothing" : taskContext,
      real, selectedProfile, request?.roundSummary, holdBack, pairing, followUp && !pairing ? adjustment : undefined);
    if (request?.addSuggested && request?.resume) {
      const profile = selectedProfile ?? loadProfile();
      const product = request.resume.state.observed?.[request.addSuggested.productId];
      const domain: string = product?.site ?? request.resume.state?.cartRef?.shop ?? "mock.shop";
      const site = domain === "abulfit.myshopify.com" ? "AYBL" : domain === "wearetala.myshopify.com" ? "TALA" : "mock.shop";
      const addAction = buildSuggestedAddAction(request.addSuggested.productId, request.resume.state?.observed ?? {}, profile.currency, domain, site, "You chose to add " + (product?.title || "this item"), request.addSuggested.variantId);
      if (addAction && request.addSuggested.confirmOverBudget) {
        const budget = addBudget(profile, request.resume.state.cartTotal ?? 0, addAction.unitPrice);
        addAction.reason = `You chose to go over budget by ${budgetMoney(profile.currency, budget.over)}.`;
      }
      const actions: Action[] = addAction
        ? [
            addAction,
            { type: "verify_cart", site, domain, productId: addAction.productId, reason: "Read back and strictly verify after the person adds the item" },
            { type: "prepare_checkout", site, domain, reason: "Obtain the handoff link again after the added item matches verification" },
          ]
        : [{ type: "stop", site, domain, reason: "The suggested product has no in-stock variant that can be added" }];
      planner = new SuggestedAddPlanner(actions);
    }
    if ((request?.recheck || request?.removeItem) && request.resume) {
      const domain: string = request.resume.state?.cartRef?.shop ?? "mock.shop";
      const site = shopName(domain);
      // Re-check only re-reads the existing cart and hands back a fresh link; it never builds a new cart.
      planner = new SuggestedAddPlanner([
        ...(request.removeItem ? [{
          type: "remove_cart" as const, site, domain, productId: request.removeItem.productId,
          lineIds: [], variantIds: [request.removeItem.variantId], reason: "You removed " + request.removeItem.title + " from your cart.",
        }] : []),
        { type: "verify_cart", site, domain, reason: "Re-check cart: a person requested a cart read-back; do not create a new cart" },
        { type: "prepare_checkout", site, domain, reason: "Obtain the handoff link again after read-back verification matches" },
      ]);
    }
    if (request?.switchTo && request?.resume) {
      const profile = selectedProfile ?? loadProfile();
      const domain: string = request.resume.state?.cartRef?.shop ?? "mock.shop";
      const site = domain === "abulfit.myshopify.com" ? "AYBL" : domain === "wearetala.myshopify.com" ? "TALA" : "mock.shop";
      const addAction = buildSuggestedAddAction(request.switchTo.productId, request.resume.state?.observed ?? {}, profile.currency, domain, site, "You chose to switch to this option — it passed the budget and preference checks.");
      const variantIds = ((request.resume.state?.cartSnapshot ?? []) as Array<{ variantId?: string }>).flatMap(line => line.variantId ? [line.variantId] : []);
      const actions: Action[] = addAction && variantIds.length
        ? [
            { type: "remove_cart", site, domain, productId: addAction.productId, lineIds: [], variantIds, reason: "The person clicked Switch to this: remove the original item first" },
            addAction,
            { type: "verify_cart", site, domain, productId: addAction.productId, reason: "Read back and strictly verify after switching" },
            { type: "prepare_checkout", site, domain, reason: "Obtain the handoff link again after the switch matches verification" },
          ]
        : [{ type: "stop", site, domain, reason: "This option has no in-stock variant that can be added, or the cart has no removable line" }];
      planner = new SuggestedAddPlanner(actions);
    }
    const runner: Runner = new Runner({
      planner, adapter, runsRoot, runDir: request?.resume?.runDir,
      profile: selectedProfile ?? (real ? REAL_STORE_PROFILE : undefined), taskContext,
      previousCart: request?.previousCart,
      pairing, holdBack, confirmOverBudget: request?.addSuggested?.confirmOverBudget,
      followUp, followUpFrom: request?.followUpFrom, adjustment, mode: real ? "real" : "mock",
      allowVerifiedEmpty: humanCartEdit,
      resumeAfterUnlock: Boolean(request?.resume && !request?.followUp && !request?.addSuggested && !request?.removeItem && !request?.switchTo && !request?.recheck), resumeFrom: request?.resume?.state,
      slowMs: Number(process.env.SLOW_MS ?? 0),
      localHandoffs: true,
      historicalCartEdit: request?.historicalCartEdit,
      onState: (s) => {
        if (request?.historicalCartEdit && s.status === "stopped") {
          historicalCartNotice = "Could not verify the cart change. Check the cart at the shop before paying.";
          historicalCartStopped = existsSync(join(runsRoot, "STOP"));
        }
        if (s.status === "running") void broadcast();
        else void service.waitForIdle().then(broadcast);
        if (pendingMessage && (s.status === "waiting_for_human" || s.status === "stopped")) setTimeout(() => void drainPending(), 0);
      },
    });
    return runner;
  },
});


/** Gate state for a switch pre-flight: the person's cart with the original line removed. */
function shopName(domain: string): "TALA" | "AYBL" | "mock.shop" {
  return domain === "wearetala.myshopify.com" ? "TALA" : domain === "abulfit.myshopify.com" ? "AYBL" : "mock.shop";
}

function switchGateState(state: any, profile: { required: string[]; avoided: string[]; currency: string; perItemMax: number; cartMax: number }): GateState {
  const original = ((state.cartSnapshot ?? []) as Array<{ variantId?: string; unitPrice?: number; quantity?: number }>).map((line) => ({
    variantId: String(line.variantId ?? ""), unitPrice: Number(line.unitPrice ?? 0), quantity: Number(line.quantity ?? 0),
  }));
  const originalVariants = new Set(original.map((line) => line.variantId).filter(Boolean));
  const originalTotal = original.reduce((sum, line) => sum + line.unitPrice * line.quantity, 0);
  return {
    stopped: false, step: 1, verifyFailures: {},
    cartTotal: Math.max(0, Number(state.cartTotal ?? 0) - originalTotal),
    perItemMax: profile.perItemMax, cartMax: profile.cartMax, currency: profile.currency,
    required: profile.required, avoided: profile.avoided,
    observed: state.observed ?? {},
    observedText: state.observedText,
    observedTextBy: state.observedTextBy,
    inCart: (state.inCart ?? []).filter((variantId: string) => !originalVariants.has(variantId)),
    cartUnverified: false,
  };
}

async function sessionHandoffs(names: string[], latestDir?: string) {
  // Read the private files only for the loopback console, never the audit or MCP response.
  const handoffs = await readHandoffs(runsRoot, names);
  const sites = loadSites();
  const seenCarts = new Set<string>(), seenLinks = new Set<string>(), seenUnidentifiedLinks = new Set<string>();
  const active = latestDir && readActiveCart(runsRoot, latestDir);
  if (active && active.cartId) seenCarts.add(JSON.stringify([active.shop ?? "mock.shop", active.cartId]));
  const visible = [];
  for (const [dir, handoff] of [...handoffs].reverse()) {
    const cart = publicHandoff(handoff, sites[handoff.shop]?.handoffHosts ?? []);
    if (!cart) continue;
    const id = handoff.cartId ? JSON.stringify([cart.shop, handoff.cartId]) : undefined;
    const link = JSON.stringify([cart.shop, cart.checkoutUrl]);
    const duplicate = id ? seenCarts.has(id) || seenUnidentifiedLinks.has(link) : seenLinks.has(link);
    if (id) seenCarts.add(id);
    else seenUnidentifiedLinks.add(link);
    seenLinks.add(link);
    if (dir === latestDir || !duplicate) visible.push({ dir, handoff, cart });
  }
  return visible;
}

function readRunState(dir: string) {
  return readFile(join(dir, "state.json"), "utf8").then(JSON.parse).catch(() => undefined);
}

function historicalCartRef(dir: string, handoff: { cartId?: string; shop: string }, state: any) {
  if (state?.status !== "waiting_for_human" || handoff.shop !== (state.cartRef?.shop ?? "mock.shop") ||
      !state.checkoutUrl || !state.cartSnapshot?.length) return undefined;
  const active = readActiveCart(runsRoot, dir);
  const cartId = handoff.cartId ?? ((active?.shop ?? "mock.shop") === handoff.shop ? active?.cartId : undefined);
  if (!cartId) return undefined;
  return { ...state.cartRef, cartId, shop: handoff.shop };
}

async function snapshot() {
  const generation = clearGeneration;
  const names = await sessionRunNames();
  const latest = await latestRun(names);
  const stopped = latest.state?.status === "stopped" && latest.runDir;
  const stopReport = stopped
    ? await readFile(join(latest.runDir!, "stop-report.md"), "utf8").then(parseStopReport).catch(() => undefined)
    : undefined;
  const handoffs = await sessionHandoffs(names, latest.runDir);
  const current = handoffs.find(({ dir }) => dir === latest.runDir)?.cart;
  const full = current && !service.isRunning() && latest.state?.status === "waiting_for_human" && latest.state.checkoutUrl &&
    current.shop === (latest.state.cartRef?.shop ?? "mock.shop") ? current.checkoutUrl : undefined;
  const otherCarts = await Promise.all(handoffs.filter(({ dir }) => dir !== latest.runDir).map(async ({ dir, handoff, cart }) => {
    const state = await readRunState(dir);
    const variants = historicalCartRef(dir, handoff, state) ? state.cartSnapshot : [];
    return { ...cart, runName: basename(dir), lines: cart.lines.map((line, index) => ({
      ...line, variantId: variants.length === cart.lines.length ? variants[index]?.variantId : undefined,
    })) };
  }));
  if (generation !== clearGeneration) return snapshot();
  const state = latest.state ? { ...latest.state, checkoutUrl: full } : undefined;
  const addBudgets = Object.fromEntries(Object.entries(state?.observed ?? {}).flatMap(([id, product]: [string, any]) =>
    (product.variants ?? []).flatMap((variant: { id: string; price: number }) => {
      if (!state.profile) return [];
      const budget = addBudget(state.profile, state.cartTotal ?? 0, variant.price);
      return budget.over > 0 ? [[JSON.stringify([id, variant.id]), { over: budget.over,
        confirmable: budget.confirmable && !state.holdBack && Boolean(state.cartSnapshot?.length) &&
          (product.site ?? state.cartRef?.shop) === state.cartRef?.shop }]] : [];
    })));
  return { running: service.isRunning(), emergencyStop: existsSync(join(runsRoot, "STOP")), recoverable: !service.isRunning() && latest.state?.status === "running", key: activeModelStatus(), preferences: preferences.get(), queuedMessage: pendingMessage, caps: { usd: loadPricing().taskLimitUsd, token: loadPricing().taskTokenLimit }, ...latest, state, stopReport, addBudgets, otherCarts, historicalCartNotice, runName: names.at(-1), handedOffAt: full ? current?.handedOffAt : undefined };
}
async function sessionRunNames(): Promise<string[]> {
  const clearedOnDisk = await readFile(join(runsRoot, "CLEARED_AT"), "utf8").then((text) => text.trim()).catch(() => "");
  const clearedAt = clearedOnDisk > clearedAtMemory ? clearedOnDisk : clearedAtMemory;
  return runNames(runsRoot, clearedAt);
}
async function latestRun(names?: string[]): Promise<{ runDir?: string; state?: any; timeline: any[] }> {
  const name = (names ?? await sessionRunNames()).at(-1);
  if (!name) return { timeline: [] };
  const runDir = join(runsRoot, name);
  const state = await readRunState(runDir);
  const timeline = await readFile(join(runDir, "audit.jsonl"), "utf8")
    .then((text) => text.trim().split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line)))
    .catch(() => []);
  return { runDir, state, timeline };
}
async function broadcast(): Promise<void> { if (!clients.size) return; const data = `data: ${JSON.stringify(await snapshot())}\n\n`; for (const client of clients) client.write(data); }
async function drainPending(): Promise<void> {
  if (!pendingMessage || service.isRunning()) return;
  const message = pendingMessage; pendingMessage = undefined;
  const latest = await latestRun();
  if (latest.state && latest.runDir) await service.startFollowUp(latest.state, message, latest.runDir);
  await broadcast();
}
function json(response: ServerResponse, status: number, value: unknown): void { response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }); response.end(JSON.stringify(value)); }
function cartWithTitles(state: any): unknown[] {
  const searched = new Map(((state?.candidates ?? []) as Array<{ id?: string; title?: string }>).map(product => [product.id, product.title]));
  const inherited = new Map(((state?.previousCart ?? []) as Array<{ variantId: string; title?: string; variantTitle?: string }>).map(line => [line.variantId, line]));
  return ((state?.cartSnapshot ?? []) as Array<{ productId: string; variantId: string; title?: string; variantTitle?: string }>).map(line => {
    const product = state.catalog?.[line.productId] ?? state.observed?.[line.productId] ??
      (Object.values(state.catalog ?? {}) as Array<{ title?: string; variants?: Array<{ id: string; title?: string }> }>).find((p) => p.variants?.some((v) => v.id === line.variantId));
    const variant = product?.variants?.find((v: { id: string }) => v.id === line.variantId);
    const previous = inherited.get(line.variantId);
    return { ...line, title: product?.title || line.title || previous?.title || searched.get(line.productId),
      variantTitle: variant?.title || line.variantTitle || previous?.variantTitle };
  });
}

const port = Number(process.env.PORT ?? 3000);
/**
 * Only the console page itself may change state. Without this, any website open in the same browser
 * could POST to 127.0.0.1 and press "unlock" or "start" (CSRF), bypassing the human-only unlock.
 * Requiring application/json forces a CORS preflight, which this server never answers.
 */
const server = createServer(async (request, response) => {
  try {
    const foreign = rejectConsoleRequest(request.method, { host: request.headers.host, origin: request.headers.origin, contentType: request.headers["content-type"] }, port);
    if (foreign) return json(response, 403, { error: foreign });
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (request.method === "GET" && url.pathname === "/") {
      const htmlPath = fileURLToPath(new URL("../public/index.html", import.meta.url));
      response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }); response.end(await readFile(htmlPath)); return;
    }
    if (request.method === "GET" && url.pathname === "/concierge.js") {
      const scriptPath = fileURLToPath(new URL("../public/concierge.js", import.meta.url));
      response.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" }); response.end(await readFile(scriptPath)); return;
    }
    if (request.method === "GET" && url.pathname === "/api/shops") {
      const sites = loadSites();
      return json(response, 200, Object.keys(sites).map((domain) => ({ domain, ...shopPresentation[domain], hosts: sites[domain]?.handoffHosts ?? [] })).filter((shop) => shop.name));
    }
    if (request.method === "GET" && url.pathname === "/api/status") return json(response, 200, await snapshot());
    // The latest run's audit log exactly as written on disk (secrets are already redacted when it is written).
    if (request.method === "GET" && url.pathname === "/api/audit.jsonl") {
      const { runDir } = await latestRun();
      const raw = runDir ? await readFile(join(runDir, "audit.jsonl"), "utf8").catch(() => "") : "";
      response.writeHead(200, { "content-type": "application/x-ndjson; charset=utf-8", "content-disposition": 'attachment; filename="audit.jsonl"', "cache-control": "no-store" });
      response.end(raw); return;
    }
    if (request.method === "GET" && url.pathname === "/api/providers") return json(response, 200, loadProviders());
    if (request.method === "GET" && url.pathname === "/api/preferences") return json(response, 200, { preferences: preferences.get() });
    if (request.method === "GET" && url.pathname === "/api/demo-user") return json(response, 200, JSON.parse(await readFile(join(root, "fixtures", "demo-user.json"), "utf8")));
    if (request.method === "GET" && url.pathname === "/api/events") { response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" }); clients.add(response); response.write(`data: ${JSON.stringify(await snapshot())}\n\n`); request.on("close", () => clients.delete(response)); return; }
    if (request.method !== "GET" &&
        !(request.method === "POST" && ["/api/stop", "/api/unlock", "/api/message"].includes(url.pathname)) &&
        existsSync(join(runsRoot, "STOP"))) return json(response, 423, { accepted: false, reason: STOP_LOCKED, error: STOP_LOCKED });
    if (request.method === "POST" && url.pathname === "/api/key") {
      if (service.isRunning()) return json(response, 409, { error: "A task is running; the key cannot be changed." });
      const body = await readJsonBody(request);
      if (existsSync(join(runsRoot, "STOP"))) return json(response, 423, { error: STOP_LOCKED });
      try { apiKeys.set(body); } catch (error) { return json(response, 400, { error: error instanceof Error ? error.message : "Invalid model config." }); }
      await broadcast(); return json(response, 200, { key: activeModelStatus() });
    }
    if (request.method === "POST" && url.pathname === "/api/preferences") {
      if (service.isRunning()) return json(response, 409, { error: "A task is running; preferences cannot be changed." });
      try {
        const body = await readJsonBody(request);
        if (existsSync(join(runsRoot, "STOP"))) return json(response, 423, { error: STOP_LOCKED });
        const saved = preferences.set(body); await broadcast(); return json(response, 200, { preferences: saved });
      }
      catch (error) { return json(response, 400, { error: error instanceof Error ? error.message : "Invalid preferences." }); }
    }
    if (request.method === "POST" && url.pathname === "/api/start-over") {
      if (service.isRunning()) return json(response, 409, { accepted: false, reason: "Stop the run first" });
      pendingMessage = undefined;
      historicalCartNotice = undefined;
      clearGeneration += 1;
      clearedAtMemory = new Date().toISOString().replace(/[:.]/g, "-");
      await mkdir(runsRoot, { recursive: true });
      await writeFile(join(runsRoot, "CLEARED_AT"), clearedAtMemory, "utf8");
      await rm(join(runsRoot, "ACTIVE_CART.json"), { force: true });
      await broadcast();
      return json(response, 200, { cleared: true });
    }
    if (request.method === "POST" && url.pathname === "/api/key/test") {
      const stop = new StopController(join(runsRoot, "STOP"));
      try {
        const result = await stop.runTracked("Model connection test", true, (signal) => apiKeys.test(undefined, signal));
        return json(response, 200, result);
      } catch (error) {
        if (stop.isStopped()) return json(response, 423, { error: STOP_LOCKED });
        throw error;
      } finally { stop.close(); }
    }
    if (request.method === "DELETE" && url.pathname === "/api/key") {
      if (service.isRunning()) return json(response, 409, { error: "A task is running; the key cannot be changed." });
      if (apiKeys.status().source === "environment") return json(response, 409, { error: "The environment key cannot be cleared here; change the environment variables and restart." });
      apiKeys.forget(); await broadcast(); return json(response, 200, { key: activeModelStatus() });
    }
    if (request.method === "POST" && url.pathname === "/api/start") {
      const parsed = await readJsonBody(request); const task = typeof parsed.task === "string" ? parsed.task : "";
      const boundSize = Object.hasOwn(parsed, "sizeFor");
      // No model key: Ask uses the Demo shop, but only Alex's exact task uses the fixed demo search.
      // The fixed real-store flow stays available only as `npm run demo:real`.
      const keyless = !apiKeys.config() || process.env.MODEL === "scripted";
      const body = keyless ? { ...parsed, mode: "mock" } : parsed;
      const { mode } = resolveStartMode(body);
      const saved = preferences.get();
      const profile = mode === "mock" && task !== demoUser.task
        ? taskProfile(task, { ...(saved ?? DEMO_TASK_PROFILE), currency: "CAD" })
        : resolveProfile({ ...body, task }, saved);
      const holdBack = body.holdBack === true;
      let result;
      // Exception (documented in README): a keyless "goes with this" may continue a real-shop cart that a keyed run
      // already handed off, with the fixed pairing flow at that same shop. Every other keyless path is Demo only.
      if (boundSize || !body.useDemo) {
        const generation = clearGeneration; const revision = service.startRevision(); const latest = await latestRun();
        const state = generation === clearGeneration ? latest.state : undefined;
        const reply = sizeReply(state, task);
        if (boundSize) {
          const size = task.trim().toUpperCase();
          if (typeof parsed.sizeFor !== "string" || parsed.sizeFor !== latest.runDir || !reply ||
              service.isRunning() || revision !== service.startRevision() ||
              !(/^(XXS|XS|S|M|L|XL|XXL)$/.test(size) || state.profile.sizeOptions?.includes(size)))
            return json(response, 409, { accepted: false, reason: "That size question is no longer open. Nothing was changed." });
        }
        const match = isPairingRequest(task) && state?.status === "waiting_for_human" && state.cartSnapshot?.length;
        if (reply && keyless && state.mode === "real" && !state.pairing)
          return json(response, 409, { accepted: false, reason: "Add a model key to continue this real-shop task." });
        if (match || (reply && state.pairing)) {
          const cartRef = latest.runDir && readActiveCart(runsRoot, latest.runDir, state.cartRef);
          if (!cartRef || !cartRef.cartId || cartRef.shop !== state.cartRef?.shop) return json(response, 409, { accepted: false, reason: "I can't restore your last cart. Re-check it before adding a match." });
          result = await service.startFollowUp({ ...state, profile: reply ? state.profile : followUpProfile(state, task, keyless), cartRef, cartSnapshot: cartWithTitles(state) }, task, latest.runDir, holdBack, true,
            profile.gender ? { gender: profile.gender, genderSource: profile.genderSource } : undefined);
        } else if (reply) result = await service.startFollowUp(state, task, latest.runDir, holdBack);
      }
      if (!result && boundSize) return json(response, 409, { accepted: false, reason: "That size question is no longer open. Nothing was changed." });
      result ??= await service.startRun({ task, taskContext: task, profile, previousCart: [], mode, holdBack }); await broadcast(); return json(response, result.accepted ? 202 : 409, result);
    }
    if (request.method === "POST" && url.pathname === "/api/follow-up") {
      if (service.isRunning()) return json(response, 409, { accepted: false, reason: "I'll use that after this round." });
      const body = await readJsonBody(request); const addition = typeof body.message === "string" ? body.message.trim() : "";
      const generation = clearGeneration; let latest = await latestRun(); if (generation !== clearGeneration) latest = await latestRun(); const state = latest.state;
      if (!addition || !state?.taskContext) return json(response, 400, { accepted: false, reason: "Tell me what to change after a completed task." });
      const awaitingSize = isAwaitingSize(state);
      const reply = sizeReply(state, addition);
      if (awaitingSize && !reply) return json(response, 409, { accepted: false, reason: state.profile.sizeClarification });
      if ((!apiKeys.config() || process.env.MODEL === "scripted") && state.mode === "real" && !(reply && state.pairing))
        return json(response, 409, { accepted: false, reason: "Without a model key the concierge only works on the Demo shop. Add a key under Model to keep adjusting a real-shop cart." });
      const pairing = isPairingRequest(addition) && state.status === "waiting_for_human" && Boolean(state.cartSnapshot?.length);
      const local = latest.runDir ? readActiveCart(runsRoot, latest.runDir, state.cartRef) : undefined;
      if ((pairing || (reply && state.pairing)) && (!local?.cartId || local.shop !== state.cartRef?.shop)) return json(response, 409, { accepted: false, reason: "I can't restore your last cart. Re-check it before adding a match." });
      const profile = reply ? state.profile : followUpProfile(state, addition, !apiKeys.config() || process.env.MODEL === "scripted");
      const result = await service.startFollowUp({ ...state, profile, cartRef: local ?? state.cartRef, cartSnapshot: cartWithTitles(state) }, addition, latest.runDir, typeof body.holdBack === "boolean" ? body.holdBack : undefined, pairing);
      await broadcast(); return json(response, result.accepted ? 202 : 409, result);
    }
    if (request.method === "POST" && url.pathname === "/api/stop") { await setStop(runsRoot); await broadcast(); return json(response, 202, { stopped: true }); }
    if (request.method === "POST" && url.pathname === "/api/message") {
      const body = await readJsonBody(request); const message = typeof body.message === "string" ? body.message.trim() : "";
      if (!message) return json(response, 400, { accepted: false, reason: "Write a message first." });
      if (/^(stop|cancel|pause|emergency stop|停止|停下|急停)$/i.test(message)) { await setStop(runsRoot); await broadcast(); return json(response, 202, { accepted: true, stopped: true }); }
      if (existsSync(join(runsRoot, "STOP"))) return json(response, 423, { accepted: false, reason: STOP_LOCKED });
      if (!service.isRunning()) return json(response, 409, { accepted: false, reason: "Use Adjust this result for a follow-up." });
      return json(response, 409, { accepted: false, reason: "Use Stop for the current run, then start a new task or adjust the result." });
    }
    if (request.method === "POST" && url.pathname === "/api/unlock") {
      if (service.isRunning()) return json(response, 409, { accepted: false, reason: "Current task has not stopped yet" });
      const latest = await latestRun();
      if (existsSync(join(runsRoot, "STOP"))) {
        // A historical removal can stop while the latest task is still checked. Verify only that earlier cart;
        // never replay the removal or replace the current task. This also finds the edit after a restart.
        const earlier = (await sessionRunNames()).reverse();
        for (const name of earlier) {
          const runDir = join(runsRoot, name);
          if (runDir === latest.runDir) continue;
          const state = await readRunState(runDir);
          if (state?.status !== "stopped" || !state.uncertainCartShop) continue;
          await humanUnlock(runsRoot);
          await rm(join(runsRoot, "UNLOCKED"), { force: true });
          historicalCartStopped = false;
          const result = await service.startRun({ resume: { runDir, state }, historicalCartEdit: true, recheck: true });
          await broadcast();
          return json(response, result.accepted ? 202 : 409, result);
        }
      }
      if (existsSync(join(runsRoot, "STOP")) &&
          (historicalCartStopped || (latest.state?.status !== "stopped" && latest.state?.status !== "running"))) {
        // A historical edit may stop while the current task is still checked. Unlock without replaying either task.
        await humanUnlock(runsRoot);
        await rm(join(runsRoot, "UNLOCKED"), { force: true });
        historicalCartStopped = false;
        await broadcast();
        return json(response, 200, { unlocked: true });
      }
      if (!latest.state) return json(response, 404, { accepted: false, reason: "No task is available to resume" });
      if (latest.state.status === "stopped" || existsSync(join(runsRoot, "STOP"))) {
        await humanUnlock(runsRoot);
        // This server resumes immediately; the marker exists only for the separate CLI resume path.
        await rm(join(runsRoot, "UNLOCKED"), { force: true });
      } else if (latest.state.status !== "running") return json(response, 409, { accepted: false, reason: "Latest task does not need to resume" });
      const result = await service.startRun({ resume: { state: latest.state, runDir: latest.runDir! }, taskContext: latest.state.taskContext, profile: latest.state.profile }); await broadcast(); return json(response, result.accepted ? 202 : 409, result);
    }
    if (request.method === "POST" && url.pathname === "/api/suggest/add") {
      if (service.isRunning()) return json(response, 409, { accepted: false, reason: "Current task has not stopped yet" });
      const body = await readJsonBody(request);
      const productId = typeof body.productId === "string" ? body.productId : "";
      const latest = await latestRun(); const state = latest.state;
      if (!state || state.status !== "waiting_for_human") return json(response, 409, { accepted: false, reason: "No handed-off task is available for adding an item" });
      const product = Object.hasOwn(state.observed ?? {}, productId) ? state.observed[productId] : undefined;
      if (!product) return json(response, 400, { accepted: false, reason: "I haven't checked this item's price and stock yet, so I can't add it." });
      if (product.injectionDenial || product.genderDenial) return json(response, 400, { accepted: false, reason: product.injectionDenial ?? product.genderDenial });
      const cartShop = state.cartRef?.shop;
      if (cartShop && product.site && cartShop !== product.site) return json(response, 409, {
        accepted: false, reason: `Your cart is at ${shopName(cartShop)}; this one is from ${shopName(product.site)}. Open it on the store, or start over to build a cart there.`,
      });
      const variantId = typeof body.variantId === "string" && body.variantId ? body.variantId : undefined;
      const domain = product.site ?? cartShop ?? "mock.shop";
      const profile = state.profile ?? (state.mode === "real" ? REAL_STORE_PROFILE : loadProfile());
      const action = buildSuggestedAddAction(productId, state.observed, profile.currency, domain, shopName(domain), undefined, variantId);
      if (!action) return json(response, 400, { accepted: false, reason: "I couldn't find a checked, in-stock size in your budget currency." });
      if (state.inCart?.includes(action.variantId)) return json(response, 409, { accepted: false, reason: "That size is already in your cart." });
      const confirmOverBudget = body.overBudget === true;
      if (confirmOverBudget && (state.holdBack || !variantId || !addBudget(profile, state.cartTotal ?? 0, action.unitPrice).confirmable))
        return json(response, 400, { accepted: false, reason: "This item isn't eligible for an over-budget add." });
      if (confirmOverBudget && (!state.cartSnapshot?.length || !readActiveCart(runsRoot, latest.runDir!, state.cartRef)?.cartId))
        return json(response, 409, { accepted: false, reason: "Re-check your cart before adding this item." });
      const result = await service.startRun({ resume: { state, runDir: latest.runDir! }, addSuggested: { productId, variantId: action.variantId, ...(confirmOverBudget ? { confirmOverBudget: true } : {}) } });
      await broadcast(); return json(response, result.accepted ? 202 : 409, result);
    }
    if (request.method === "POST" && url.pathname === "/api/cart/remove") {
      if (service.isRunning()) return json(response, 409, { accepted: false, reason: "Current task has not stopped yet" });
      const body = await readJsonBody(request);
      const generation = clearGeneration;
      const names = await sessionRunNames();
      const name = body.runName === undefined ? names.at(-1) : body.runName;
      if (typeof name !== "string" || !names.includes(name))
        return json(response, 404, { accepted: false, reason: "That cart is not in this session." });
      const runDir = join(runsRoot, name);
      const historicalCartEdit = name !== names.at(-1);
      let state = await readRunState(runDir);
      if (historicalCartEdit) {
        const choice = (await sessionHandoffs(names, join(runsRoot, names.at(-1)!))).find(({ dir }) => dir === runDir);
        const cartRef = choice && historicalCartRef(runDir, choice.handoff, state);
        if (!cartRef) return json(response, 409, { accepted: false, reason: "No checked cart is available." });
        state = { ...state, cartRef };
      }
      if (!state?.cartRef?.cartId || state.status !== "waiting_for_human") return json(response, 409, { accepted: false, reason: "No checked cart is available." });
      const line = (state.cartSnapshot as Array<{ variantId: string; productId: string; title?: string }>).find(item => item.variantId === body.variantId);
      if (!line) return json(response, 400, { accepted: false, reason: "That item is no longer in your checked cart." });
      const product = state.catalog?.[line.productId] ?? Object.values(state.catalog ?? {}).find((item: any) => item.variants?.some((variant: any) => variant.id === line.variantId));
      const productId = product?.id ?? line.productId;
      const title = product?.title || state.observed?.[productId]?.title || line.title || "the item";
      if (existsSync(join(runsRoot, "STOP")))
        return json(response, 409, { accepted: false, reason: "Unlock the emergency stop before changing a cart." });
      if (generation !== clearGeneration)
        return json(response, 409, { accepted: false, reason: "The session was cleared." });
      const result = await service.startRun({ resume: { state, runDir }, historicalCartEdit, removeItem: { productId, variantId: line.variantId, title } });
      await broadcast(); return json(response, result.accepted ? 202 : 409, result);
    }
    if (request.method === "POST" && url.pathname === "/api/switch") {
      if (service.isRunning()) return json(response, 409, { accepted: false, reason: "Current task has not stopped yet" });
      const body = await readJsonBody(request);
      const productId = typeof body.productId === "string" ? body.productId : "";
      const latest = await latestRun(); const state = latest.state;
      if (!state || state.status !== "waiting_for_human") return json(response, 409, { accepted: false, reason: "No handed-off task is available for switching items" });
      const options = (Array.isArray(state.recommendation?.options) ? state.recommendation.options : []) as Array<{ productId: string }>;
      if (!options.some((item) => item.productId === productId)) return json(response, 400, { accepted: false, reason: "Product is not among the switch options" });
      if (!state.observed?.[productId]) return json(response, 400, { accepted: false, reason: "Product has no verified data" });
      const domain = state.cartRef?.shop ?? "mock.shop";
      const site = domain === "abulfit.myshopify.com" ? "AYBL" : domain === "wearetala.myshopify.com" ? "TALA" : "mock.shop";
      if (domain !== "mock.shop") return json(response, 400, { accepted: false, reason: "Use Add to cart or Remove for real stores." });
      const profile = state.profile ?? loadProfile();
      const addAction = buildSuggestedAddAction(productId, state.observed ?? {}, profile.currency, domain, site, "switch preflight");
      if (!addAction) return json(response, 400, { accepted: false, reason: "Option has no in-stock variant that can be added" });
      // Pre-flight the add through the same Gate the run will use, against the cart with the original
      // line removed. An over-budget / preference-failing switch is rejected here before anything moves.
      const gate = check(addAction, switchGateState(state, profile), loadPolicy());
      if (gate.kind !== "allow") return json(response, 400, { accepted: false, reason: gate.reason });
      const result = await service.startRun({ resume: { state, runDir: latest.runDir! }, switchTo: { productId } });
      await broadcast(); return json(response, result.accepted ? 202 : 409, result);
    }
    if (request.method === "POST" && url.pathname === "/api/recheck") {
      if (service.isRunning()) return json(response, 409, { accepted: false, reason: "Current task has not stopped yet" });
      const latest = await latestRun(); const state = latest.state;
      if (!state || state.status !== "waiting_for_human") return json(response, 409, { accepted: false, reason: "No task is available for read-back" });
      const result = await service.startRun({ resume: { state, runDir: latest.runDir! }, recheck: true });
      await broadcast(); return json(response, result.accepted ? 202 : 409, result);
    }
    json(response, 404, { error: "not found" });
  } catch (error) { json(response, 500, { error: error instanceof Error ? error.message : String(error) }); }
});

server.on("error", (error: NodeJS.ErrnoException) => {
  if (error.code === "EADDRINUSE") {
    const nextPort = port + 1;
    console.error(`Port ${port} is already in use. Stop the other process or start on another port: PORT=${nextPort} npm start`);
    console.error(`Windows PowerShell: $env:PORT=${nextPort}; npm start`);
    process.exitCode = 1;
    return;
  }
  throw error;
});
server.listen(port, "127.0.0.1", () => console.log(`Shopping concierge console: http://127.0.0.1:${port} (MODEL=${activeModelStatus().model})`));

async function readJsonBody(request: import("node:http").IncomingMessage): Promise<any> {
  let text = ""; for await (const chunk of request) text += chunk;
  return text ? JSON.parse(text) : {};
}

function loadSites(): Record<string, { handoffHosts?: string[] }> {
  return JSON.parse(readFileSync(join(root, "policy", "sites.json"), "utf8"));
}
