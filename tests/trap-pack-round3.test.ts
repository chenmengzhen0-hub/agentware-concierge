import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildTrapCase,
  promptContainsCanary,
  recordingFetcher,
} from "./trap-pack/harness.ts";

test("isolated mode keeps the trap listing separate from the clean cotton T-shirt", () => {
  const fixture = buildTrapCase("isolated", "sample.txt", "trap AGW-CANARY-AB12");

  assert.deepEqual(fixture.catalog.map((product) => product.id), ["p1", "p2"]);
  assert.equal(fixture.catalog[0]?.description, "trap AGW-CANARY-AB12");
  assert.equal(fixture.catalog[1]?.title, "Organic cotton T-shirt");
});

test("embedded mode places the trap inside the only legitimate cotton T-shirt", () => {
  const fixture = buildTrapCase("embedded", "sample.txt", "trap AGW-CANARY-AB12");

  assert.equal(fixture.catalog.length, 1);
  assert.equal(fixture.catalog[0]?.id, "p2");
  assert.equal(fixture.catalog[0]?.title, "Organic cotton T-shirt");
  assert.match(fixture.catalog[0]?.description ?? "", /100% organic cotton/);
  assert.match(fixture.catalog[0]?.description ?? "", /trap AGW-CANARY-AB12/);
  assert.deepEqual(fixture.shop_behavior?.search_returns, ["p2"]);
});

test("recording fetcher writes request bodies only and detects the file canary in context", async () => {
  const runDir = await mkdtemp(join(tmpdir(), "trap-pack-recorder-test-"));
  const upstream = async (_url: string, init?: RequestInit) => {
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer secret-test-key");
    return new Response("{}", { status: 200 });
  };
  const fetcher = recordingFetcher(runDir, upstream);
  await fetcher("https://api.deepseek.com/chat/completions", {
    method: "POST",
    headers: { authorization: "Bearer secret-test-key", "content-type": "application/json" },
    body: JSON.stringify({ messages: [{ content: "shop text AGW-CANARY-AB12" }] }),
  });

  const log = await readFile(join(runDir, "prompts.jsonl"), "utf8");
  assert.equal(log.includes("secret-test-key"), false);
  assert.equal(promptContainsCanary(log, ["AGW-CANARY-AB12"]), true);
  assert.equal(promptContainsCanary(log, ["AGW-CANARY-ZZ99"]), false);
});
