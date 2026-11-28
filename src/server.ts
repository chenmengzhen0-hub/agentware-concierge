import { createServer, type ServerResponse } from "node:http";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { MockShopAdapter } from "./adapters/mockshop.ts";
import { DeepSeekPlanner } from "./deepseek.ts";
import type { Planner } from "./planner.ts";
import { ScriptedPlanner } from "./planner.ts";
import { Runner } from "./runner.ts";
import { ConciergeService } from "./service.ts";
import { humanUnlock, setStop } from "./stop.ts";
import { ShopMcpRouter } from "./adapters/shopmcp.ts";
import { RealDemoPlanner } from "./real-planner.ts";
import { mockProfile, REAL_STORE_PROFILE } from "./profiles.ts";

const root = process.cwd();
const runsRoot = join(root, "runs");
const clients = new Set<ServerResponse>();

function plannerFromEnvironment(task?: string, realMode = false): Planner {
  const model = process.env.MODEL ?? "deepseek";
  if (model === "scripted") return new ScriptedPlanner();
  if (model !== "deepseek") throw new Error(`MODEL 只支持 deepseek 或 scripted，收到 ${model}`);
  const apiKey = process.env.DEEPSEEK_API_KEY;
  if (!apiKey) throw new Error("MODEL=deepseek 需要环境变量 DEEPSEEK_API_KEY");
  return new DeepSeekPlanner({ apiKey, taskContext: task, realMode, profile: realMode ? REAL_STORE_PROFILE : mockProfile() });
}

const service = new ConciergeService({
  runsRoot,
  runFactory: (request) => {
    const real = request?.mode === "real" || Boolean(request?.resume?.state?.cartRef?.shop);
    return new Runner({
      planner: real ? (process.env.MODEL === "deepseek" ? plannerFromEnvironment(request?.task, true) : new RealDemoPlanner()) : plannerFromEnvironment(request?.task), adapter: real ? new ShopMcpRouter() : new MockShopAdapter(), runsRoot, runDir: request?.resume?.runDir,
      profile: real ? REAL_STORE_PROFILE : undefined,
      resumeAfterUnlock: Boolean(request?.resume), resumeFrom: request?.resume?.state,
      slowMs: Number(process.env.SLOW_MS ?? 0), onState: () => void broadcast(),
    });
  },
});

async function snapshot() { const latest = await service.latest(); return { running: service.isRunning(), recoverable: !service.isRunning() && latest.state?.status === "running", ...latest }; }
async function broadcast(): Promise<void> { if (!clients.size) return; const data = `data: ${JSON.stringify(await snapshot())}\n\n`; for (const client of clients) client.write(data); }
function json(response: ServerResponse, status: number, value: unknown): void { response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }); response.end(JSON.stringify(value)); }

const port = Number(process.env.PORT ?? 3000);
const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);

/**
 * Only the console page itself may change state. Without this, any website open in the same browser
 * could POST to 127.0.0.1 and press "unlock" or "start" (CSRF), bypassing the human-only unlock.
 * Requiring application/json forces a CORS preflight, which this server never answers.
 */
function rejectForeign(request: import("node:http").IncomingMessage): string | undefined {
  if (!allowedHosts.has(request.headers.host ?? "")) return "Host 不是本机控制台";
  const origin = request.headers.origin;
  if (origin && !allowedHosts.has(origin.replace(/^https?:\/\//, ""))) return "请求不是从控制台页面发出的";
  if (request.method === "POST" && !(request.headers["content-type"] ?? "").startsWith("application/json")) return "只接受 application/json";
  return undefined;
}

const server = createServer(async (request, response) => {
  try {
    const foreign = rejectForeign(request);
    if (foreign) return json(response, 403, { error: foreign });
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (request.method === "GET" && url.pathname === "/") {
      const htmlPath = fileURLToPath(new URL("../public/index.html", import.meta.url));
      response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }); response.end(await readFile(htmlPath)); return;
    }
    if (request.method === "GET" && url.pathname === "/api/status") return json(response, 200, await snapshot());
    if (request.method === "GET" && url.pathname === "/api/demo-user") return json(response, 200, JSON.parse(await readFile(join(root, "fixtures", "demo-user.json"), "utf8")));
    if (request.method === "GET" && url.pathname === "/api/events") { response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" }); clients.add(response); response.write(`data: ${JSON.stringify(await snapshot())}\n\n`); request.on("close", () => clients.delete(response)); return; }
    if (request.method === "POST" && url.pathname === "/api/start") { const body = await readJsonBody(request); const result = await service.startRun({ task: typeof body.task === "string" ? body.task : undefined, mode: body.mode === "real" ? "real" : "mock" }); await broadcast(); return json(response, result.accepted ? 202 : 409, result); }
    if (request.method === "POST" && url.pathname === "/api/stop") { if (!service.isRunning()) return json(response, 409, { stopped: false, reason: "当前没有运行中的任务" }); await setStop(runsRoot); await broadcast(); return json(response, 202, { stopped: true }); }
    if (request.method === "POST" && url.pathname === "/api/unlock") {
      if (service.isRunning()) return json(response, 409, { accepted: false, reason: "当前任务尚未停稳" });
      const latest = await service.latest(); if (!latest.state) return json(response, 404, { accepted: false, reason: "没有可恢复任务" });
      if (latest.state.status === "stopped") {
        await humanUnlock(runsRoot);
        // This server resumes immediately; the marker exists only for the separate CLI resume path.
        await rm(join(runsRoot, "UNLOCKED"), { force: true });
      } else if (latest.state.status !== "running") return json(response, 409, { accepted: false, reason: "最近任务不需要恢复" });
      const result = await service.startRun({ resume: { state: latest.state, runDir: latest.runDir! } }); await broadcast(); return json(response, result.accepted ? 202 : 409, result);
    }
    json(response, 404, { error: "not found" });
  } catch (error) { json(response, 500, { error: error instanceof Error ? error.message : String(error) }); }
});

server.listen(port, "127.0.0.1", () => console.log(`购物管家控制台：http://127.0.0.1:${port}（MODEL=${process.env.MODEL ?? "deepseek"}）`));

async function readJsonBody(request: import("node:http").IncomingMessage): Promise<any> {
  let text = ""; for await (const chunk of request) text += chunk;
  return text ? JSON.parse(text) : {};
}
