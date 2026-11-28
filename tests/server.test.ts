import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConciergeService } from "../src/service.ts";

test("service rejects a second concurrent run", async () => {
  const root = await mkdtemp(join(tmpdir(), "concierge-service-"));
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  const service = new ConciergeService({ runsRoot: root, runFactory: () => ({ runDir: join(root, "run"), run: async () => { await blocked; return { status: "complete" }; } }) as any });
  assert.equal((await service.startRun()).accepted, true);
  assert.deepEqual(await service.startRun(), { accepted: false, reason: "已有任务正在运行" });
  release();
  await service.waitForIdle();
});
