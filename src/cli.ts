import { readdir, readFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { MockShopAdapter } from "./adapters/mockshop.ts";
import { ScriptedPlanner } from "./planner.ts";
import { environmentConfig } from "./api-key.ts";
import { ModelPlanner } from "./model-planner.ts";
import { presetFor } from "./providers.ts";
import { Runner, type RunState } from "./runner.ts";
import { configuredRunsRoot, humanUnlock, setStop, STOP_LOCKED } from "./stop.ts";
import { ShopMcpRouter } from "./adapters/shopmcp.ts";
import { RealDemoPlanner } from "./real-planner.ts";
import { mockProfile, REAL_STORE_PROFILE } from "./profiles.ts";

const command = process.argv[2] ?? "demo";
const runsRoot = configuredRunsRoot();

async function latestRunDir(): Promise<string | undefined> {
  const dirs = (await readdir(runsRoot, { withFileTypes: true }).catch(() => [])).filter((e) => e.isDirectory()).map((e) => e.name).sort();
  return dirs.at(-1);
}

if (command === "stop") {
  console.log(`Emergency-stop marker written to ${await setStop(runsRoot)}`);
} else if (command === "unlock") {
  await humanUnlock(runsRoot); console.log("Emergency stop unlocked by a person; the next resume will run verify_cart first");
} else if (command === "status") {
  const latest = await latestRunDir(); if (!latest) { console.log("No runs yet"); process.exit(0); }
  const state = JSON.parse(await readFile(join(runsRoot, latest, "state.json"), "utf8"));
  console.log(`Run: ${latest}\nCurrent step: ${state.step}\nLatest tool call: ${state.lastToolCall ?? "none"}\nLatest decision: ${state.lastDecision ?? "none"}\nCumulative cost: $${state.cumulativeCost.estimatedUsd.toFixed(6)}\nStatus: ${state.status}`);
} else if (["demo", "live-test", "live-test-ds", "demo-real", "live-test-real"].includes(command)) {
  if (existsSync(join(runsRoot, "STOP"))) { console.error(STOP_LOCKED); process.exit(1); }
  const slowIndex = process.argv.indexOf("--slow"); const slowMs = slowIndex >= 0 ? Number(process.argv[slowIndex + 1]) : 0;
  const resumeAfterUnlock = await readFile(join(runsRoot, "UNLOCKED"), "utf8").then(() => true).catch(() => false);
  let resumeFrom: RunState | undefined;
  let runDir: string | undefined;
  if (resumeAfterUnlock) {
    await rm(join(runsRoot, "UNLOCKED"), { force: true });
    const latest = await latestRunDir();
    if (latest) {
      runDir = join(runsRoot, latest);
      resumeFrom = JSON.parse(await readFile(join(runDir, "state.json"), "utf8")) as RunState;
    }
  }
  const real = resumeFrom?.mode ? resumeFrom.mode === "real" : command === "demo-real" || command === "live-test-real";
  const planner = command === "live-test-ds"
    ? liveModelPlanner()
    : real ? new RealDemoPlanner() : new ScriptedPlanner();
  const runner = new Runner({ planner, adapter: real ? new ShopMcpRouter() : new MockShopAdapter(), runsRoot, runDir, slowMs, resumeAfterUnlock, resumeFrom, mode: real ? "real" : "mock", profile: real ? REAL_STORE_PROFILE : undefined });
  const state = await runner.run();
  console.log(`Run directory: ${runner.runDir}`);
  console.log(`Final status: ${state.status}`);
  console.log(state.finalSummary ?? (state.dataIssues.length ? `I noticed these data issues and did not rely on them: ${state.dataIssues.map((item) => `${item.issue} (${item.evidence})`).join("; ")}` : "No contradictory store data found"));
  if (state.checkoutUrl) console.log(`Checkout link for the person (not opened): ${state.checkoutUrl}`);
  if (state.status !== "waiting_for_human") process.exitCode = 1;
} else {
  console.error(`Unknown command: ${command}`); process.exitCode = 1;
}


/** test:live:ds uses the developer environment route (MODEL_* or DEEPSEEK_API_KEY), so either protocol can be run live. */
function liveModelPlanner(): ModelPlanner {
  const config = environmentConfig();
  if (!config) throw new Error("test:live:ds requires MODEL_API_KEY (optionally with MODEL_PROTOCOL / MODEL_BASE_URL / MODEL_NAME) or DEEPSEEK_API_KEY");
  console.log(`Model: ${config.protocol} · ${config.baseUrl} · ${config.model}`);
  return new ModelPlanner({ ...config, profile: mockProfile(), extraBody: presetFor(config.protocol, config.baseUrl)?.extraBody });
}
