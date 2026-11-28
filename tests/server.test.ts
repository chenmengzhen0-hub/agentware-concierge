import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConciergeService } from "../src/service.ts";
import { parseStopReport } from "../src/local-console.ts";

test("service rejects a second concurrent run", async () => {
  const root = await mkdtemp(join(tmpdir(), "concierge-service-"));
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  const service = new ConciergeService({ runsRoot: root, runFactory: () => ({ runDir: join(root, "run"), run: async () => { await blocked; return { status: "complete" }; } }) as any });
  assert.equal((await service.startRun()).accepted, true);
  assert.deepEqual(await service.startRun(), { accepted: false, reason: "A task is already running" });
  release();
  await service.waitForIdle();
});

test("English stop reports are parsed for the console", () => {
  const report = `# Stop report

- Stopped at step: 4
- Reason: Cart verification mismatch
- Hard line: H5
- Stop latency: 83 ms
- Current cart: [{"productId":"p1"}]
- In flight with uncertain results: add_cart, verify_cart
`;
  assert.deepEqual(parseStopReport(report), {
    step: 4,
    reason: "Cart verification mismatch",
    hardline: "H5",
    latencyMs: 83,
    uncertain: ["add_cart", "verify_cart"],
    cart: [{ productId: "p1" }],
  });
});
