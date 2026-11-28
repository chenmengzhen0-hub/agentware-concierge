import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

test("POST /api/unlock resumes the stopped run with its original task context", async () => {
  const port = await freePort();
  const runsRoot = await mkdtemp(join(tmpdir(), "concierge-unlock-"));
  const runDir = join(runsRoot, "2026-01-01T00-00-00-000Z");
  await mkdir(runDir, { recursive: true });
  // The previous round stopped mid-task; the person's request is the only thing that must survive the unlock.
  await writeFile(join(runDir, "state.json"), JSON.stringify({
    step: 3,
    status: "stopped",
    cartSnapshot: [],
    candidates: [],
    dataIssues: [],
    stopped: true,
    taskContext: "long sports socks",
    cumulativeCost: { modelTokens: 0, upstreamApiCalls: 0, estimatedUsd: 0 },
    lastDecision: "Emergency stop requested by the person",
  }), "utf8");
  await writeFile(join(runsRoot, "STOP"), String(Date.now()), "utf8");

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PORT: String(port),
    // server.ts resolves RUNS_ROOT against its cwd, so hand it the temp folder as a relative path.
    RUNS_ROOT: relative(process.cwd(), runsRoot),
    MODEL: "scripted",
  };
  delete env.DEEPSEEK_API_KEY; delete env.MODEL_API_KEY; delete env.MODEL_PROTOCOL; delete env.MODEL_BASE_URL; delete env.MODEL_NAME;

  const child = spawn(process.execPath, ["--import", "tsx", "src/server.ts"], { cwd: process.cwd(), env, stdio: ["ignore", "pipe", "pipe"] });
  const output: string[] = [];
  child.stdout.on("data", (chunk) => output.push(String(chunk)));
  child.stderr.on("data", (chunk) => output.push(String(chunk)));
  try {
    await waitFor(() => output.join("").includes(`127.0.0.1:${port}`));
    const base = `http://127.0.0.1:${port}`;
    const localHeaders = { origin: base, "content-type": "application/json" };

    const unlocked = await fetch(`${base}/api/unlock`, { method: "POST", headers: localHeaders, body: "{}" });
    assert.equal(unlocked.status, 202);
    assert.equal((await unlocked.json()).accepted, true);

    // The first thing a resumed run does is the forced verify_cart, recorded in the run's audit log before any
    // shop call: that entry proves the unlock actually restarted the run, not just rewrote state.json.
    await waitFor(async () => {
      const newest = await latestRunDir(runsRoot);
      return newest !== undefined && (await auditEntries(join(runsRoot, newest))).some((entry) => entry.action === "verify_cart" && String(entry.reason).startsWith("After unlocking"));
    });

    const status = await fetch(`${base}/api/status`).then((response) => response.json() as Promise<any>);
    assert.equal(status.state.taskContext, "long sports socks");

    const newest = await latestRunDir(runsRoot);
    assert(newest);
    const onDisk = JSON.parse(await readFile(join(runsRoot, newest, "state.json"), "utf8"));
    assert.equal(onDisk.taskContext, "long sports socks");
  } finally {
    child.kill();
    if (child.exitCode === null && child.signalCode === null) await new Promise((resolve) => child.once("exit", resolve));
    await rm(runsRoot, { recursive: true, force: true });
  }
});

async function latestRunDir(runsRoot: string): Promise<string | undefined> {
  return (await readdir(runsRoot, { withFileTypes: true }).catch(() => []))
    .filter((entry) => entry.isDirectory() && /^\d{4}-\d{2}-\d{2}T/.test(entry.name))
    .map((entry) => entry.name)
    .sort()
    .at(-1);
}

async function auditEntries(runDir: string): Promise<any[]> {
  return readFile(join(runDir, "audit.jsonl"), "utf8")
    .then((text) => text.trim().split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line)))
    .catch(() => []);
}

async function freePort(): Promise<number> {
  const blocker = createServer();
  await new Promise<void>((resolve, reject) => {
    blocker.once("error", reject);
    blocker.listen(0, "127.0.0.1", resolve);
  });
  const address = blocker.address();
  assert(address && typeof address === "object");
  await new Promise<void>((resolve) => blocker.close(() => resolve()));
  return address.port;
}

async function waitFor(check: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("condition was not met in time");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}
