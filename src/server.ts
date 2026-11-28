import { createServer, type ServerResponse } from "node:http";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Action } from "./actions.ts";
import { MockShopAdapter } from "./adapters/mockshop.ts";
import { ModelPlanner } from "./model-planner.ts";
import type { Planner } from "./planner.ts";
import { ScriptedPlanner, SuggestedAddPlanner } from "./planner.ts";
import { Runner, loadPolicy, loadProfile } from "./runner.ts";
import { check, type GateState } from "./gate.ts";
import { ConciergeService } from "./service.ts";
import { humanUnlock, setStop } from "./stop.ts";
import { ShopMcpRouter } from "./adapters/shopmcp.ts";
import { RealDemoPlanner } from "./real-planner.ts";
import { mockProfile, REAL_STORE_PROFILE } from "./profiles.ts";
import { buildSuggestedAddAction } from "./suggest.ts";
import { ApiKeyStore, environmentConfig } from "./api-key.ts";
import { loadPricing } from "./pricing.ts";
import { loadProviders, presetFor } from "./providers.ts";
import { parseStopReport, rejectConsoleRequest } from "./local-console.ts";
import { PreferenceStore } from "./preferences.ts";

const root = process.cwd();
const runsRoot = process.env.RUNS_ROOT ? join(root, process.env.RUNS_ROOT) : join(root, "runs");
const clients = new Set<ServerResponse>();
const apiKeys = new ApiKeyStore(environmentConfig());
const preferences = new PreferenceStore();
let pendingMessage: string | undefined;
let clearGeneration = 0;
let clearedAtMemory = "";

function plannerFor(task?: string, realMode = false, selectedProfile?: any, roundSummary?: string): Planner {
  const config = apiKeys.config();
  const useModel = process.env.MODEL !== "scripted" && Boolean(config);
  if (!useModel) return realMode ? new RealDemoPlanner() : new ScriptedPlanner();
  return new ModelPlanner({
    protocol: config!.protocol,
    baseUrl: config!.baseUrl,
    model: config!.model,
    apiKey: config!.apiKey,
    taskContext: [task, roundSummary ? `Previous round summary: ${roundSummary}` : ""].filter(Boolean).join("\n"),
    realMode,
    profile: selectedProfile ? { ...selectedProfile, soft: [] } : realMode ? REAL_STORE_PROFILE : mockProfile(),
    extraBody: presetFor(config!.protocol, config!.baseUrl)?.extraBody,
  });
}

const service = new ConciergeService({
  runsRoot,
  runFactory: (request) => {
    const real = request?.mode === "real" || Boolean(request?.resume?.state?.cartRef?.shop);
    const adapter = real ? new ShopMcpRouter() : new MockShopAdapter();
    const selectedProfile = request?.profile ?? request?.resume?.state?.profile ?? (real ? REAL_STORE_PROFILE : undefined);
    const taskContext = request?.taskContext ?? request?.task ?? request?.resume?.state?.taskContext;
    let planner: Planner = plannerFor(taskContext, real, selectedProfile, request?.roundSummary);
    if (request?.followUp && !apiKeys.config()) planner = new ScriptedPlanner([
      { type: "search", domain: real ? "wearetala.myshopify.com" : "mock.shop", query: request.adjustment ?? taskContext ?? "adjustment", reason: "Search for the requested adjustment" },
      { type: "prepare_checkout", domain: real ? "wearetala.myshopify.com" : "mock.shop", reason: "Only hand off if this round added a matching item" },
    ]);
    if (request?.addSuggested && request?.resume) {
      const profile = real ? REAL_STORE_PROFILE : loadProfile();
      // Add to the store that already holds the cart, never a hard-coded one.
      const domain: string = request.resume.state?.cartRef?.shop ?? "mock.shop";
      const site = domain === "abulfit.myshopify.com" ? "AYBL" : domain === "wearetala.myshopify.com" ? "TALA" : "mock.shop";
      const addAction = buildSuggestedAddAction(request.addSuggested.productId, request.resume.state?.observed ?? {}, profile.currency, domain, site);
      const actions: Action[] = addAction
        ? [
            addAction,
            { type: "verify_cart", site, domain, productId: addAction.productId, reason: "Read back and strictly verify after the person adds the item" },
            { type: "prepare_checkout", site, domain, reason: "Obtain the handoff link again after the added item matches verification" },
          ]
        : [{ type: "stop", site, domain, reason: "The suggested product has no in-stock variant that can be added" }];
      planner = new SuggestedAddPlanner(actions);
    }
    if (request?.recheck && request?.resume) {
      const domain: string = request.resume.state?.cartRef?.shop ?? "mock.shop";
      const site = domain === "abulfit.myshopify.com" ? "AYBL" : domain === "wearetala.myshopify.com" ? "TALA" : "mock.shop";
      // Re-check only re-reads the existing cart and hands back a fresh link; it never builds a new cart.
      planner = new SuggestedAddPlanner([
        { type: "verify_cart", site, domain, reason: "Re-check cart: a person requested a cart read-back; do not create a new cart" },
        { type: "prepare_checkout", site, domain, reason: "Obtain the handoff link again after read-back verification matches" },
      ]);
    }
    if (request?.switchTo && request?.resume) {
      const profile = real ? REAL_STORE_PROFILE : loadProfile();
      const domain: string = request.resume.state?.cartRef?.shop ?? "mock.shop";
      const site = domain === "abulfit.myshopify.com" ? "AYBL" : domain === "wearetala.myshopify.com" ? "TALA" : "mock.shop";
      const addAction = buildSuggestedAddAction(request.switchTo.productId, request.resume.state?.observed ?? {}, profile.currency, domain, site, "You chose to switch to this option — it passed the budget and preference checks.");
      const lineIds = ((request.resume.state?.cartSnapshot ?? []) as Array<{ lineId?: string }>).map((line) => String(line.lineId)).filter(Boolean);
      const actions: Action[] = addAction && lineIds.length
        ? [
            { type: "remove_cart", site, domain, productId: addAction.productId, lineIds, reason: "The person clicked Switch to this: remove the original item first" },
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
      followUp: request?.followUp, followUpFrom: request?.followUpFrom, adjustment: request?.adjustment, mode: real ? "real" : "mock",
      resumeAfterUnlock: Boolean(request?.resume && !request?.followUp && !request?.addSuggested && !request?.switchTo && !request?.recheck), resumeFrom: request?.resume?.state,
      slowMs: Number(process.env.SLOW_MS ?? 0),
      onState: (s) => { if (s.checkoutUrl) handoffs.set(runner.runDir, s.checkoutUrl); void broadcast(); if (pendingMessage && (s.status === "waiting_for_human" || s.status === "stopped")) setTimeout(() => void drainPending(), 0); },
    });
    return runner;
  },
});

/**
 * Files on disk hold the redacted handoff link. The full one lives only in this process's memory and is shown
 * only on the console page, which is served to 127.0.0.1 alone: the person it is meant for.
 */
const handoffs = new Map<string, string>();
const shopPresentation: Record<string, { name: string; homeUrl: string; currency: string; capability: string; productHosts: string[]; imageHosts: string[] }> = {
  "mock.shop": { name: "mock.shop", homeUrl: "https://mock.shop", currency: "CAD", capability: "Browse, cart & hand off", productHosts: ["mock.shop"], imageHosts: ["mock.shop", "cdn.shopify.com"] },
  "wearetala.myshopify.com": { name: "TALA", homeUrl: "https://wearetala.com", currency: "GBP", capability: "Browse, cart & hand off", productHosts: ["wearetala.com", "wearetala.myshopify.com"], imageHosts: ["wearetala.com", "cdn.shopify.com"] },
  "abulfit.myshopify.com": { name: "AYBL", homeUrl: "https://aybl.com", currency: "GBP", capability: "Browse, cart & hand off", productHosts: ["aybl.com", "abulfit.myshopify.com"], imageHosts: ["aybl.com", "cdn.shopify.com"] },
};

/** Gate state for a switch pre-flight: the person's cart with the original line removed. */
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
    inCart: (state.inCart ?? []).filter((variantId: string) => !originalVariants.has(variantId)),
    cartUnverified: false,
  };
}

async function snapshot() {
  const latest = await latestRun();
  const stopped = latest.state?.status === "stopped" && latest.runDir;
  const stopReport = stopped
    ? await readFile(join(latest.runDir!, "stop-report.md"), "utf8").then(parseStopReport).catch(() => undefined)
    : undefined;
  const full = latest.runDir ? handoffs.get(latest.runDir) : undefined;
  const state = full && latest.state ? { ...latest.state, checkoutUrl: full } : latest.state;
  return { running: service.isRunning(), emergencyStop: existsSync(join(runsRoot, "STOP")), recoverable: !service.isRunning() && latest.state?.status === "running", key: apiKeys.status(), preferences: preferences.get(), queuedMessage: pendingMessage, caps: { usd: loadPricing().taskLimitUsd, token: loadPricing().taskTokenLimit }, ...latest, state, stopReport };
}
async function latestRun(): Promise<{ runDir?: string; state?: any; timeline: any[] }> {
  const clearedOnDisk = await readFile(join(runsRoot, "CLEARED_AT"), "utf8").then((text) => text.trim()).catch(() => "");
  const clearedAt = clearedOnDisk > clearedAtMemory ? clearedOnDisk : clearedAtMemory;
  const names = (await readdir(runsRoot, { withFileTypes: true }).catch(() => []))
    .filter((entry) => entry.isDirectory() && /^\d{4}-\d{2}-\d{2}T/.test(entry.name))
    .map((entry) => entry.name)
    .filter((name) => !clearedAt || name > clearedAt)
    .sort();
  const name = names.at(-1);
  if (!name) return { timeline: [] };
  const runDir = join(runsRoot, name);
  const state = await readFile(join(runDir, "state.json"), "utf8").then(JSON.parse).catch(() => undefined);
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
  const products = new Map(((state?.candidates ?? []) as Array<{ id?: string; title?: string }>).map((product) => [product.id, product.title]));
  return ((state?.cartSnapshot ?? []) as Array<Record<string, unknown>>).map((line) => ({ ...line, title: line.title ?? products.get(String(line.productId)) }));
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
      const { runDir } = await snapshot();
      const raw = runDir ? await readFile(join(runDir, "audit.jsonl"), "utf8").catch(() => "") : "";
      response.writeHead(200, { "content-type": "application/x-ndjson; charset=utf-8", "content-disposition": 'attachment; filename="audit.jsonl"', "cache-control": "no-store" });
      response.end(raw); return;
    }
    if (request.method === "GET" && url.pathname === "/api/providers") return json(response, 200, loadProviders());
    if (request.method === "GET" && url.pathname === "/api/preferences") return json(response, 200, { preferences: preferences.get() });
    if (request.method === "GET" && url.pathname === "/api/demo-user") return json(response, 200, JSON.parse(await readFile(join(root, "fixtures", "demo-user.json"), "utf8")));
    if (request.method === "GET" && url.pathname === "/api/events") { response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" }); clients.add(response); response.write(`data: ${JSON.stringify(await snapshot())}\n\n`); request.on("close", () => clients.delete(response)); return; }
    if (request.method === "POST" && url.pathname === "/api/key") {
      if (service.isRunning()) return json(response, 409, { error: "A task is running; the key cannot be changed." });
      const body = await readJsonBody(request);
      try { apiKeys.set(body); } catch (error) { return json(response, 400, { error: error instanceof Error ? error.message : "Invalid model config." }); }
      await broadcast(); return json(response, 200, { key: apiKeys.status() });
    }
    if (request.method === "POST" && url.pathname === "/api/preferences") {
      if (service.isRunning()) return json(response, 409, { error: "A task is running; preferences cannot be changed." });
      try { const saved = preferences.set(await readJsonBody(request)); await broadcast(); return json(response, 200, { preferences: saved }); }
      catch (error) { return json(response, 400, { error: error instanceof Error ? error.message : "Invalid preferences." }); }
    }
    if (request.method === "POST" && url.pathname === "/api/start-over") {
      if (service.isRunning()) return json(response, 409, { accepted: false, reason: "Stop the run first" });
      pendingMessage = undefined;
      clearGeneration += 1;
      clearedAtMemory = new Date().toISOString().replace(/[:.]/g, "-");
      await mkdir(runsRoot, { recursive: true });
      await writeFile(join(runsRoot, "CLEARED_AT"), clearedAtMemory, "utf8");
      await broadcast();
      return json(response, 200, { cleared: true });
    }
    if (request.method === "POST" && url.pathname === "/api/key/test") {
      return json(response, 200, await apiKeys.test());
    }
    if (request.method === "DELETE" && url.pathname === "/api/key") {
      if (service.isRunning()) return json(response, 409, { error: "A task is running; the key cannot be changed." });
      if (apiKeys.status().source === "environment") return json(response, 409, { error: "The environment key cannot be cleared here; change the environment variables and restart." });
      apiKeys.forget(); await broadcast(); return json(response, 200, { key: apiKeys.status() });
    }
    if (request.method === "POST" && url.pathname === "/api/start") {
      const body = await readJsonBody(request); const task = typeof body.task === "string" ? body.task.trim() : "";
      const profile = body.useDemo ? (body.mode === "real" ? REAL_STORE_PROFILE : mockProfile()) : preferences.get();
      if (!profile) return json(response, 400, { accepted: false, reason: "Set your preferences or choose Alex's example first." });
      const generation = clearGeneration; let latest = await latestRun(); if (generation !== clearGeneration) latest = await latestRun();
      const result = await service.startRun({ task, taskContext: task, profile, previousCart: cartWithTitles(latest.state), mode: body.mode === "real" ? "real" : "mock" }); await broadcast(); return json(response, result.accepted ? 202 : 409, result);
    }
    if (request.method === "POST" && url.pathname === "/api/follow-up") {
      if (service.isRunning()) return json(response, 409, { accepted: false, reason: "I'll use that after this round." });
      const body = await readJsonBody(request); const addition = typeof body.message === "string" ? body.message.trim() : "";
      const generation = clearGeneration; let latest = await latestRun(); if (generation !== clearGeneration) latest = await latestRun(); const state = latest.state;
      if (!addition || !state?.taskContext) return json(response, 400, { accepted: false, reason: "Tell me what to change after a completed task." });
      const result = await service.startFollowUp({ ...state, cartSnapshot: cartWithTitles(state) }, addition, latest.runDir);
      await broadcast(); return json(response, result.accepted ? 202 : 409, result);
    }
    if (request.method === "POST" && url.pathname === "/api/stop") { if (!service.isRunning()) return json(response, 409, { stopped: false, reason: "No task is currently running" }); await setStop(runsRoot); await broadcast(); return json(response, 202, { stopped: true }); }
    if (request.method === "POST" && url.pathname === "/api/message") {
      const body = await readJsonBody(request); const message = typeof body.message === "string" ? body.message.trim() : "";
      if (!message) return json(response, 400, { accepted: false, reason: "Write a message first." });
      if (!service.isRunning()) return json(response, 409, { accepted: false, reason: "Use Adjust this result for a follow-up." });
      if (/^(stop|cancel|pause|emergency stop|停止|停下|急停)$/i.test(message)) { await setStop(runsRoot); await broadcast(); return json(response, 202, { accepted: true, stopped: true }); }
      return json(response, 409, { accepted: false, reason: "Use Stop for the current run, then start a new task or adjust the result." });
    }
    if (request.method === "POST" && url.pathname === "/api/unlock") {
      if (service.isRunning()) return json(response, 409, { accepted: false, reason: "Current task has not stopped yet" });
      const latest = await latestRun(); if (!latest.state) return json(response, 404, { accepted: false, reason: "No task is available to resume" });
      if (latest.state.status === "stopped") {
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
      const suggested = (Array.isArray(state.suggestions) ? state.suggestions : []) as Array<{ productId: string }>;
      if (!suggested.some((item) => item.productId === productId)) return json(response, 400, { accepted: false, reason: "Product is not in the suggestion list" });
      if (!state.observed?.[productId]) return json(response, 400, { accepted: false, reason: "Product has no verified data" });
      const result = await service.startRun({ resume: { state, runDir: latest.runDir! }, addSuggested: { productId } });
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
      const profile = domain === "mock.shop" ? loadProfile() : REAL_STORE_PROFILE;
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
server.listen(port, "127.0.0.1", () => console.log(`Shopping concierge console: http://127.0.0.1:${port} (MODEL=${apiKeys.status().model})`));

async function readJsonBody(request: import("node:http").IncomingMessage): Promise<any> {
  let text = ""; for await (const chunk of request) text += chunk;
  return text ? JSON.parse(text) : {};
}

function loadSites(): Record<string, { handoffHosts?: string[] }> {
  return JSON.parse(readFileSync(join(root, "policy", "sites.json"), "utf8"));
}
