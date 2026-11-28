import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApiKeyStore, environmentConfig, validateApiKey, validateBaseUrl } from "../src/api-key.ts";
import { rejectConsoleRequest } from "../src/local-console.ts";
import { appendAudit, writeState } from "../src/audit.ts";

const INPUT_KEY = "sk-interface-1234567890abcd";
const ENV_KEY = "sk-environment-1234567890wxyz";
const CONFIG = { protocol: "openai" as const, baseUrl: "https://api.deepseek.com", model: "deepseek-flash" };

test("API key validation trims valid input and rejects unsafe formats without echoing them", () => {
  assert.equal(validateApiKey(`  ${INPUT_KEY}  `), INPUT_KEY);
  for (const value of ["short", `sk-${"a".repeat(198)}`, "sk-has space-1234567890", "sk-line\nbreak-1234567890", "sk-é-12345678901234567890"]) {
    assert.throws(() => validateApiKey(value), (error: unknown) => error instanceof Error && !error.message.includes(value));
  }
});

test("base URLs must be https (local http allowed) and never carry credentials", () => {
  assert.equal(validateBaseUrl("https://api.example.com/"), "https://api.example.com");
  assert.equal(validateBaseUrl("http://127.0.0.1:8080"), "http://127.0.0.1:8080");
  assert.equal(validateBaseUrl("http://localhost:3000"), "http://localhost:3000");
  for (const value of ["http://api.example.com", "https://user:pass@api.example.com", "ftp://api.example.com", "not a url"]) {
    assert.throws(() => validateBaseUrl(value));
  }
});

test("changing protocol or base URL clears the old interface key, and status shows only the last 4", () => {
  const store = new ApiKeyStore();
  store.set({ ...CONFIG, key: INPUT_KEY });
  assert.equal(store.status().last4, "abcd");
  assert.equal(JSON.stringify(store.status()).includes(INPUT_KEY), false);

  // Same endpoint, no key: the interface key is cleared entirely.
  store.set({ ...CONFIG, key: "" });
  assert.deepEqual(store.status(), { hasKey: false, source: "none", model: "scripted" });

  // A new protocol/base URL replaces any previous key rather than keeping it around.
  store.set({ protocol: "anthropic", baseUrl: "https://api.anthropic.com", model: "claude-sonnet-5-5", key: "sk-ant-interface-1234567890zzzz" });
  assert.equal(store.status().last4, "zzzz");
  assert.equal(store.status().protocol, "anthropic");
  assert.equal(store.status().baseUrl, "https://api.anthropic.com");
  assert.equal(JSON.stringify(store.status()).includes("sk-ant-interface-1234567890zzzz"), false);
});

test("interface config overrides the environment and Forget falls back without clearing the environment", () => {
  const store = new ApiKeyStore({ ...CONFIG, apiKey: ENV_KEY });
  assert.deepEqual(store.status(), { hasKey: true, source: "environment", last4: "wxyz", ...CONFIG });
  store.set({ ...CONFIG, key: INPUT_KEY });
  assert.equal(store.value(), INPUT_KEY);
  assert.deepEqual(store.status(), { hasKey: true, source: "interface", last4: "abcd", ...CONFIG });
  store.forget();
  assert.equal(store.value(), ENV_KEY);
  assert.deepEqual(store.status(), { hasKey: true, source: "environment", last4: "wxyz", ...CONFIG });
});

test("key test routes by protocol: openai GETs /models, anthropic POSTs /v1/messages", async () => {
  const store = new ApiKeyStore();
  store.set({ ...CONFIG, key: INPUT_KEY });
  let url = ""; let auth = "";
  assert.deepEqual(await store.test(async (u, init) => { url = u; auth = String((init?.headers as Record<string, string>)?.authorization); return new Response(null, { status: 200 }); }), { result: "usable" });
  assert.equal(url, "https://api.deepseek.com/models");
  assert.equal(auth, `Bearer ${INPUT_KEY}`);

  store.set({ protocol: "anthropic", baseUrl: "https://api.anthropic.com", model: "claude-sonnet-5-5", key: "sk-ant-test-1234567890abcd" });
  let url2 = ""; let key2 = ""; let version = ""; let body2: any;
  assert.deepEqual(await store.test(async (u, init) => { url2 = u; const h = init?.headers as Record<string, string>; key2 = h["x-api-key"]; version = h["anthropic-version"]; body2 = JSON.parse(String(init?.body)); return new Response("raw rejection", { status: 401 }); }), { result: "rejected" });
  assert.equal(url2, "https://api.anthropic.com/v1/messages");
  assert.equal(key2, "sk-ant-test-1234567890abcd");
  assert.equal(version, "2023-06-01");
  assert.equal(body2.max_tokens, 1);

  assert.deepEqual(await store.test(async () => { throw new Error("network"); }), { result: "network_error" });
});

test("environmentConfig maps DEEPSEEK_API_KEY to the DeepSeek OpenAI preset and MODEL_* to a full config", () => {
  assert.deepEqual(environmentConfig({ DEEPSEEK_API_KEY: ENV_KEY }), { ...CONFIG, apiKey: ENV_KEY });
  assert.deepEqual(environmentConfig({ MODEL_API_KEY: ENV_KEY, MODEL_PROTOCOL: "anthropic", MODEL_BASE_URL: "https://api.anthropic.com", MODEL_NAME: "claude-sonnet-5-5" }), { protocol: "anthropic", baseUrl: "https://api.anthropic.com", model: "claude-sonnet-5-5", apiKey: ENV_KEY });
  assert.equal(environmentConfig({}), undefined);
});

test("foreign pages cannot set or delete a key and mutations require JSON", () => {
  const foreign = { host: "127.0.0.1:3000", origin: "https://evil.example", contentType: "application/json" };
  assert.match(rejectConsoleRequest("POST", foreign, 3000) ?? "", /console page/);
  assert.match(rejectConsoleRequest("DELETE", foreign, 3000) ?? "", /console page/);
  assert.match(rejectConsoleRequest("POST", { host: "127.0.0.1:3000", origin: "http://127.0.0.1:3000", contentType: "text/plain" }, 3000) ?? "", /application\/json/);
  assert.equal(rejectConsoleRequest("DELETE", { host: "localhost:3000", origin: "http://localhost:3000", contentType: "application/json" }, 3000), undefined);
});

test("status and persisted run files never contain a configured key", async () => {
  const root = await mkdtemp(join(tmpdir(), "concierge-key-redact-"));
  const store = new ApiKeyStore(); store.set({ ...CONFIG, key: INPUT_KEY });
  const statusBody = JSON.stringify({ key: store.status() });
  await writeState(root, { error: `provider echoed ${INPUT_KEY}` });
  await appendAudit(root, { timestamp: "now", step: 1, channel: "test", action: "stop", params: {}, reason: `provider echoed ${INPUT_KEY}`, gate: "stop", adapterSummary: "stopped", stepCost: { modelTokens: 0, upstreamApiCalls: 0, estimatedUsd: 0 }, cumulativeCost: { modelTokens: 0, upstreamApiCalls: 0, estimatedUsd: 0 } });
  const persisted = `${await readFile(join(root, "state.json"), "utf8")}\n${await readFile(join(root, "audit.jsonl"), "utf8")}`;
  assert.equal(statusBody.includes(INPUT_KEY), false);
  assert.equal(persisted.includes(INPUT_KEY), false);
});
