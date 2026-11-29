import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("key routes expose metadata only and reject foreign or malformed mutations", async () => {
  const port = 34000 + Math.floor(Math.random() * 1000);
  const runsRoot = await mkdtemp(join(tmpdir(), "concierge-key-server-"));
  const env: NodeJS.ProcessEnv = { ...process.env, PORT: String(port), RUNS_ROOT: runsRoot };
  delete env.MODEL;
  delete env.DEEPSEEK_API_KEY; delete env.MODEL_API_KEY; delete env.MODEL_PROTOCOL; delete env.MODEL_BASE_URL; delete env.MODEL_NAME;
  const child = spawn(process.execPath, ["--import", "tsx", "src/server.ts"], { cwd: process.cwd(), env, stdio: ["ignore", "pipe", "pipe"] });
  const output: string[] = [];
  child.stdout.on("data", (chunk) => output.push(String(chunk)));
  child.stderr.on("data", (chunk) => output.push(String(chunk)));
  try {
    await waitFor(() => output.join("").includes(`127.0.0.1:${port}`));
    const base = `http://127.0.0.1:${port}`;
    const localHeaders = { origin: base, "content-type": "application/json" };
    const key = "sk-route-test-1234567890abcd";

    const set = await fetch(`${base}/api/key`, { method: "POST", headers: localHeaders, body: JSON.stringify({ protocol: "openai", baseUrl: "https://api.deepseek.com", model: "deepseek-flash", key }) });
    assert.equal(set.status, 200);
    assert.deepEqual(await set.json(), { key: { hasKey: true, source: "interface", last4: "abcd", protocol: "openai", baseUrl: "https://api.deepseek.com", model: "deepseek-flash" } });
    const statusText = await fetch(`${base}/api/status`).then((response) => response.text());
    assert.equal(statusText.includes(key), false);
    assert.deepEqual(JSON.parse(statusText).key, { hasKey: true, source: "interface", last4: "abcd", protocol: "openai", baseUrl: "https://api.deepseek.com", model: "deepseek-flash" });

    const foreign = await fetch(`${base}/api/key`, { method: "POST", headers: { origin: "https://evil.example", "content-type": "application/json" }, body: JSON.stringify({ protocol: "openai", baseUrl: "https://api.deepseek.com", model: "deepseek-flash", key: "sk-foreign-1234567890abcd" }) });
    assert.equal(foreign.status, 403);

    const invalidValue = "sk-invalid key value that must not echo";
    const invalid = await fetch(`${base}/api/key`, { method: "POST", headers: localHeaders, body: JSON.stringify({ protocol: "openai", baseUrl: "http://api.example.com", model: "deepseek-flash", key: invalidValue }) });
    assert.equal(invalid.status, 400);
    assert.equal((await invalid.text()).includes(invalidValue), false);

    const forgotten = await fetch(`${base}/api/key`, { method: "DELETE", headers: localHeaders, body: "{}" });
    assert.equal(forgotten.status, 200);
    assert.deepEqual(await forgotten.json(), { key: { hasKey: false, source: "none", model: "scripted" } });
  } finally {
    child.kill();
    await new Promise((resolve) => child.once("exit", resolve));
  }
});

async function waitFor(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("server did not start");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}
