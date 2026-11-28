// Re-applies the runtime redaction to every file under traces/, so traces copied from older runs follow the same rule.
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { redactSecrets } from "../src/audit.ts";

const root = join(process.cwd(), "traces");
for (const dir of await readdir(root)) {
  const state = join(root, dir, "state.json");
  await writeFile(state, `${JSON.stringify(redactSecrets(JSON.parse(await readFile(state, "utf8"))), null, 2)}\n`, "utf8");
  const audit = join(root, dir, "audit.jsonl");
  const lines = (await readFile(audit, "utf8")).trim().split(/\r?\n/).map((line) => JSON.stringify(redactSecrets(JSON.parse(line))));
  await writeFile(audit, `${lines.join("\n")}\n`, "utf8");
}
console.log("traces redacted");
