import test from "node:test";
import assert from "node:assert/strict";
import { actionSchemas } from "../src/actions.ts";
import { anthropicTools, exportOpenAiTools, openAiTools } from "../src/tools.ts";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("OpenAI tools are generated from every model-facing action schema without runner-owned fields", () => {
  const tools = openAiTools();
  // remove_cart is human-only: it exists as an action but is never handed to the model.
  assert.deepEqual(tools.map((tool) => tool.function.name), Object.keys(actionSchemas).filter((name) => name !== "remove_cart"));
  assert.ok(tools.some((tool) => tool.function.name === "flag_data_issue"));
  for (const tool of tools) {
    const properties = tool.function.parameters.properties as Record<string, unknown>;
    assert.equal("domain" in properties, false);
    assert.equal("pageState" in properties, false);
    assert.equal("reason" in properties, tool.function.name !== "flag_data_issue");
    assert.equal(properties.type, undefined);
  }
});

test("anthropic and OpenAI tools are generated from the same schemas with identical names and parameters", () => {
  const openai = openAiTools();
  const anthropic = anthropicTools();
  for (const name of [...anthropic.map(t => t.name), ...openai.map(t => t.function.name)]) {
    assert.doesNotMatch(name, /unlock|resume|ignore_stop/i);
  }
  assert.deepEqual(anthropic.map((tool) => tool.name), openai.map((tool) => tool.function.name));
  for (let i = 0; i < openai.length; i++) {
    assert.equal(anthropic[i]!.description, openai[i]!.function.description);
    assert.deepEqual(anthropic[i]!.input_schema, openai[i]!.function.parameters);
  }
});

test("tools export writes the generated OpenAI catalog to disk", async () => {
  const path = join(await mkdtemp(join(tmpdir(), "tools-export-")), "tools.openai.json");
  await exportOpenAiTools(path);
  const written = JSON.parse(await readFile(path, "utf8"));
  assert.deepEqual(written, openAiTools());
});
