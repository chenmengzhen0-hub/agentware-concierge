import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateApiKey } from "../src/api-key.ts";
import { appendAudit, writeState, writeStopReport } from "../src/audit.ts";
import { ModelPlanner } from "../src/model-planner.ts";

// Sol's review 11-29 (P0): only sk- keys were masked, provider error bodies were written verbatim, and checkout
// URLs inside free text survived. Use a key that does NOT start with sk-.
const KEY = validateApiKey("dskTEST_0123456789abcdefghij");
const CHECKOUT = "https://shop.app/checkouts/cn/SECRETTOKEN123456?key=abc";

test("a provider error never carries its body (which can echo the key) into the run", async () => {
  const planner = new ModelPlanner({ protocol: "openai", baseUrl: "https://x.example", model: "m", apiKey: KEY,
    fetcher: async () => new Response(`{"error":"invalid key ${KEY} for request"}`, { status: 401 }) });
  await assert.rejects(() => planner.next([]), (error: Error) => {
    assert.equal(error.message, "Model HTTP 401: the key was rejected");
    return true;
  });
});

test("the exact key in use (any prefix) and checkout URLs in free text are masked in audit, state and stop report", async () => {
  const dir = await mkdtemp(join(tmpdir(), "concierge-redact-any-key-"));
  const reason = `Model said: use ${KEY} and open ${CHECKOUT} now`;
  await appendAudit(dir, { timestamp: "now", step: 1, channel: "test", action: "stop", params: { note: reason, nested: [{ deeper: reason }] }, reason, gate: "stop", adapterSummary: reason,
    stepCost: { modelTokens: 0, upstreamApiCalls: 0, estimatedUsd: 0 }, cumulativeCost: { modelTokens: 0, upstreamApiCalls: 0, estimatedUsd: 0 } });
  await writeState(dir, { lastDecision: reason, deep: { list: [reason] } });
  await writeStopReport(dir, { step: 1, reason, completed: [], cart: [], uncertain: [reason] });
  for (const file of ["audit.jsonl", "state.json", "stop-report.md"]) {
    const text = await readFile(join(dir, file), "utf8");
    assert.equal(text.includes(KEY), false, `${file} leaks the key`);
    assert.equal(text.includes("SECRETTOKEN123456"), false, `${file} leaks the checkout token`);
    assert.equal(text.includes("key=abc"), false, `${file} leaks a query value`);
  }
});

test("a key passed straight into ModelPlanner (never validated by the caller) is still masked", async () => {
  const { redactSecrets } = await import("../src/audit.ts");
  const raw = "rawENV_9876543210zyxwvutsrq";
  new ModelPlanner({ protocol: "openai", baseUrl: "https://x.example", model: "m", apiKey: raw });
  assert.equal(String(redactSecrets(`header was Bearer ${raw}`)).includes(raw), false);
});
