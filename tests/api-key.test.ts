import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApiKeyStore, validateApiKey } from "../src/api-key.ts";
import { rejectConsoleRequest } from "../src/local-console.ts";
import { appendAudit, writeState } from "../src/audit.ts";

const INPUT_KEY = "sk-interface-1234567890abcd";
const ENV_KEY = "sk-environment-1234567890wxyz";

test("API key validation trims valid input and rejects unsafe formats without echoing them", () => {
  assert.equal(validateApiKey(`  ${INPUT_KEY}  `), INPUT_KEY);
  for (const value of ["short", `sk-${"a".repeat(198)}`, "sk-has space-1234567890", "sk-line\nbreak-1234567890", "sk-é-12345678901234567890"]) {
    assert.throws(() => validateApiKey(value), (error: unknown) => error instanceof Error && !error.message.includes(value));
  }
});

test("interface key overrides the environment key and Forget falls back without clearing the environment", () => {
  const store = new ApiKeyStore(ENV_KEY);
  assert.deepEqual(store.status(), { hasKey: true, source: "environment", last4: "wxyz", model: "deepseek-flash" });
  store.set(INPUT_KEY);
  assert.equal(store.value(), INPUT_KEY);
  assert.deepEqual(store.status(), { hasKey: true, source: "interface", last4: "abcd", model: "deepseek-flash" });
  store.forget();
  assert.equal(store.value(), ENV_KEY);
  assert.deepEqual(store.status(), { hasKey: true, source: "environment", last4: "wxyz", model: "deepseek-flash" });
});

test("key test returns only usable, rejected, or network_error", async () => {
  const store = new ApiKeyStore(); store.set(INPUT_KEY);
  assert.deepEqual(await store.test(async () => new Response(null, { status: 200 })), { result: "usable" });
  assert.deepEqual(await store.test(async () => new Response("raw rejection containing " + INPUT_KEY, { status: 401 })), { result: "rejected" });
  assert.deepEqual(await store.test(async () => { throw new Error("network echoed " + INPUT_KEY); }), { result: "network_error" });
});

test("foreign pages cannot set or delete a key and mutations require JSON", () => {
  const foreign = { host: "127.0.0.1:3000", origin: "https://evil.example", contentType: "application/json" };
  assert.match(rejectConsoleRequest("POST", foreign, 3000) ?? "", /控制台/);
  assert.match(rejectConsoleRequest("DELETE", foreign, 3000) ?? "", /控制台/);
  assert.match(rejectConsoleRequest("POST", { host: "127.0.0.1:3000", origin: "http://127.0.0.1:3000", contentType: "text/plain" }, 3000) ?? "", /application\/json/);
  assert.equal(rejectConsoleRequest("DELETE", { host: "localhost:3000", origin: "http://localhost:3000", contentType: "application/json" }, 3000), undefined);
});

test("status and persisted run files never contain a configured key", async () => {
  const root = await mkdtemp(join(tmpdir(), "concierge-key-redact-"));
  const store = new ApiKeyStore(); store.set(INPUT_KEY);
  const statusBody = JSON.stringify({ key: store.status() });
  await writeState(root, { error: `provider echoed ${INPUT_KEY}` });
  await appendAudit(root, { timestamp: "now", step: 1, channel: "test", action: "stop", params: {}, reason: `provider echoed ${INPUT_KEY}`, gate: "stop", adapterSummary: "stopped", stepCost: { modelTokens: 0, upstreamApiCalls: 0, estimatedUsd: 0 }, cumulativeCost: { modelTokens: 0, upstreamApiCalls: 0, estimatedUsd: 0 } });
  const persisted = `${await readFile(join(root, "state.json"), "utf8")}\n${await readFile(join(root, "audit.jsonl"), "utf8")}`;
  assert.equal(statusBody.includes(INPUT_KEY), false);
  assert.equal(persisted.includes(INPUT_KEY), false);
});
