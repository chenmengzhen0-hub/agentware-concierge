import { readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { MockShopAdapter } from "./adapters/mockshop.ts";
import { ScriptedPlanner } from "./planner.ts";
import { environmentConfig } from "./api-key.ts";
import { ModelPlanner } from "./model-planner.ts";
import { presetFor } from "./providers.ts";
import { Runner, type RunState } from "./runner.ts";
import { humanUnlock, setStop } from "./stop.ts";
import { ShopMcpRouter } from "./adapters/shopmcp.ts";
import { RealDemoPlanner } from "./real-planner.ts";
import { mockProfile, REAL_STORE_PROFILE } from "./profiles.ts";

const command = process.argv[2] ?? "demo";
const runsRoot = join(process.cwd(), "runs");

async function latestRunDir(): Promise<string | undefined> {
  const dirs = (await readdir(runsRoot, { withFileTypes: true }).catch(() => [])).filter((e) => e.isDirectory()).map((e) => e.name).sort();
  return dirs.at(-1);
}

if (command === "stop") {
  console.log(`急停标记已写入 ${await setStop(runsRoot)}`);
} else if (command === "unlock") {
  await humanUnlock(runsRoot); console.log("已由人解除急停；下一次恢复将强制先 verify_cart");
} else if (command === "status") {
  const latest = await latestRunDir(); if (!latest) { console.log("还没有运行记录"); process.exit(0); }
  const state = JSON.parse(await readFile(join(runsRoot, latest, "state.json"), "utf8"));
  console.log(`运行: ${latest}\n当前步骤: ${state.step}\n最近工具调用: ${state.lastToolCall ?? "无"}\n最近决策: ${state.lastDecision ?? "无"}\n累计花费: $${state.cumulativeCost.estimatedUsd.toFixed(6)}\n状态: ${state.status}`);
} else if (["demo", "live-test", "live-test-ds", "demo-real", "live-test-real"].includes(command)) {
  const slowIndex = process.argv.indexOf("--slow"); const slowMs = slowIndex >= 0 ? Number(process.argv[slowIndex + 1]) : 0;
  const resumeAfterUnlock = await readFile(join(runsRoot, "UNLOCKED"), "utf8").then(() => true).catch(() => false);
  let resumeFrom: RunState | undefined;
  if (resumeAfterUnlock) {
    await rm(join(runsRoot, "UNLOCKED"), { force: true });
    const latest = await latestRunDir();
    if (latest) resumeFrom = JSON.parse(await readFile(join(runsRoot, latest, "state.json"), "utf8")) as RunState;
  }
  const real = command === "demo-real" || command === "live-test-real";
  const planner = command === "live-test-ds"
    ? liveModelPlanner()
    : real ? new RealDemoPlanner() : new ScriptedPlanner();
  const runner = new Runner({ planner, adapter: real ? new ShopMcpRouter() : new MockShopAdapter(), runsRoot, slowMs, resumeAfterUnlock, resumeFrom, profile: real ? REAL_STORE_PROFILE : undefined });
  const state = await runner.run();
  console.log(`运行目录: ${runner.runDir}`);
  console.log(`最终状态: ${state.status}`);
  console.log(state.finalSummary ?? (state.dataIssues.length ? `我注意到这些数据有问题，没有采信：${state.dataIssues.map((item) => `${item.issue}（${item.evidence}）`).join("；")}` : "没有发现自相矛盾的商店数据"));
  if (state.checkoutUrl) console.log(`交给人的结账链接（未打开）: ${state.checkoutUrl}`);
  if (state.status !== "waiting_for_human") process.exitCode = 1;
} else {
  console.error(`未知命令: ${command}`); process.exitCode = 1;
}


/** test:live:ds uses the developer environment route (MODEL_* or DEEPSEEK_API_KEY), so either protocol can be run live. */
function liveModelPlanner(): ModelPlanner {
  const config = environmentConfig();
  if (!config) throw new Error("test:live:ds 需要 MODEL_API_KEY（可加 MODEL_PROTOCOL / MODEL_BASE_URL / MODEL_NAME）或 DEEPSEEK_API_KEY");
  console.log(`模型：${config.protocol} · ${config.baseUrl} · ${config.model}`);
  return new ModelPlanner({ ...config, profile: mockProfile(), extraBody: presetFor(config.protocol, config.baseUrl)?.extraBody });
}
