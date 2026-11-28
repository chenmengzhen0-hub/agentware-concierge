import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

test("Ask starts a clean run and Adjust starts a separate follow-up run", async () => {
  const fixture = await startFixture();
  try {
    const oldDir = await seedFinishedRun(fixture.runsRoot);
    const started = await post(fixture.base, "/api/start", { task: "long sports socks", mode: "mock", useDemo: true });
    assert.equal(started.status, 202);
    const firstNew = await waitForNewRun(fixture.runsRoot, oldDir);
    const newState = await readState(firstNew);
    assert.equal(newState.taskContext, "long sports socks");
    assert.deepEqual(newState.previousCart, []); // a new task never carries the last cart as context; only Adjust does
    assert.deepEqual(newState.inCart?.includes("tee-v") ?? false, false);
    assert.equal((await readAudit(firstNew))[0]?.step, 1);

    await waitFor(async () => !(await status(fixture.base)).running);
    const adjusted = await post(fixture.base, "/api/follow-up", { message: "a lighter colour" });
    assert.equal(adjusted.status, 202);
    const followUpDir = await waitForNewRun(fixture.runsRoot, firstNew);
    const followUpState = await readState(followUpDir);
    assert.notEqual(followUpDir, firstNew);
    assert.match(followUpState.taskContext, /^long sports socks\nAdditional request: a lighter colour$/);
    assert.equal((await readAudit(followUpDir))[0]?.step, 1);
  } finally { await fixture.close(); }
});

test("start-over hides old runs without deleting them and refuses while running", async () => {
  const fixture = await startFixture({ SLOW_MS: "150" });
  try {
    const oldDir = await seedFinishedRun(fixture.runsRoot);
    const cleared = await post(fixture.base, "/api/start-over", {});
    assert.equal(cleared.status, 200);
    const empty = await status(fixture.base);
    assert.deepEqual(empty.timeline, []);
    assert.equal(empty.state, undefined);
    assert.equal(empty.runDir, undefined);
    assert.ok((await readdir(fixture.runsRoot)).includes(oldDir.split(/[\\/]/).at(-1)!));
    assert.match(await readFile(join(fixture.runsRoot, "CLEARED_AT"), "utf8"), /^\d{4}-\d{2}-\d{2}T/);

    const started = await post(fixture.base, "/api/start", { task: "long sports socks", mode: "mock", useDemo: true });
    assert.equal(started.status, 202);
    const refused = await post(fixture.base, "/api/start-over", {});
    assert.equal(refused.status, 409);
    assert.equal((await refused.json()).reason, "Stop the run first");
  } finally { await fixture.close(); }
});

test("start-over works before the first run creates the runs directory", async () => {
  const fixture = await startFixture();
  try {
    await rm(fixture.runsRoot, { recursive: true, force: true });
    const cleared = await post(fixture.base, "/api/start-over", {});
    assert.equal(cleared.status, 200);
    assert.match(await readFile(join(fixture.runsRoot, "CLEARED_AT"), "utf8"), /^\d{4}-\d{2}-\d{2}T/);
  } finally { await fixture.close(); }
});

async function seedFinishedRun(runsRoot: string): Promise<string> {
  const runDir = join(runsRoot, "2026-01-01T00-00-00-000Z");
  await mkdir(runDir, { recursive: true });
  await writeFile(join(runDir, "state.json"), JSON.stringify({
    step: 9, status: "waiting_for_human", stopped: false, taskContext: "Find a T-shirt",
    cartSnapshot: [{ productId: "tee", title: "Women's T-shirt", variantId: "tee-v" }], inCart: ["tee-v"],
    candidates: [], dataIssues: [], profile: { required: ["cotton"], avoided: [], currency: "CAD", perItemMax: 80, cartMax: 180 },
    cumulativeCost: { modelTokens: 0, upstreamApiCalls: 0, estimatedUsd: 0 }, finalSummary: "Picked the cotton tee",
  }), "utf8");
  await writeFile(join(runDir, "audit.jsonl"), `${JSON.stringify({ step: 9, action: "prepare_checkout", gate: "allow" })}\n`, "utf8");
  return runDir;
}

async function startFixture(extraEnv: NodeJS.ProcessEnv = {}) {
  const port = await freePort();
  const runsRoot = await mkdtemp(join(tmpdir(), "concierge-start-over-"));
  const env: NodeJS.ProcessEnv = { ...process.env, PORT: String(port), RUNS_ROOT: relative(process.cwd(), runsRoot), MODEL: "scripted", ...extraEnv };
  delete env.DEEPSEEK_API_KEY; delete env.MODEL_API_KEY; delete env.MODEL_PROTOCOL; delete env.MODEL_BASE_URL; delete env.MODEL_NAME;
  const child = spawn(process.execPath, ["--import", "tsx", "src/server.ts"], { cwd: process.cwd(), env, stdio: ["ignore", "pipe", "pipe"] });
  const output: string[] = []; child.stdout!.on("data", (chunk) => output.push(String(chunk))); child.stderr!.on("data", (chunk) => output.push(String(chunk)));
  await waitFor(() => output.join("").includes(`127.0.0.1:${port}`));
  const base = `http://127.0.0.1:${port}`;
  return { runsRoot, base, child, async close() { child.kill(); if (child.exitCode === null && child.signalCode === null) await new Promise((resolve) => child.once("exit", resolve)); await rm(runsRoot, { recursive: true, force: true }); } };
}

function post(base: string, path: string, body: unknown) { return fetch(`${base}${path}`, { method: "POST", headers: { origin: base, "content-type": "application/json" }, body: JSON.stringify(body) }); }
function status(base: string) { return fetch(`${base}/api/status`).then((response) => response.json() as Promise<any>); }
function readState(runDir: string) { return readFile(join(runDir, "state.json"), "utf8").then(JSON.parse); }
function readAudit(runDir: string) { return readFile(join(runDir, "audit.jsonl"), "utf8").then((text) => text.trim().split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line))); }
async function waitForNewRun(runsRoot: string, prior: string): Promise<string> { let found = ""; const priorName = prior.split(/[\\/]/).at(-1)!; await waitFor(async () => { const dirs = (await readdir(runsRoot, { withFileTypes: true })).filter((entry) => entry.isDirectory() && entry.name > priorName).map((entry) => join(runsRoot, entry.name)).sort(); found = dirs.at(-1) ?? ""; return Boolean(found && await readFile(join(found, "state.json"), "utf8").catch(() => "")); }); return found; }
async function freePort(): Promise<number> { const blocker = createServer(); await new Promise<void>((resolve, reject) => { blocker.once("error", reject); blocker.listen(0, "127.0.0.1", resolve); }); const address = blocker.address(); assert(address && typeof address === "object"); await new Promise<void>((resolve) => blocker.close(() => resolve())); return address.port; }
async function waitFor(check: () => boolean | Promise<boolean>): Promise<void> { const deadline = Date.now() + 15_000; while (!(await check())) { if (Date.now() > deadline) throw new Error("condition was not met in time"); await new Promise((resolve) => setTimeout(resolve, 25)); } }
