import { writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import * as z from "zod/v4";
import { actionSchemas } from "./actions.ts";

export interface OpenAiTool {
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown>; strict: true };
}
export interface AnthropicTool {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}
interface ModelToolSpec { name: string; description: string; parameters: Record<string, unknown> }

export const descriptions: Record<keyof typeof actionSchemas, string> = {
  search: "Search the current shop for products.",
  inspect: "Inspect one product and its variants.",
  read_reviews: "Read the available review evidence for one product.",
  compare: "Compare inspected candidates.",
  flag_data_issue: "Immediately record internally contradictory or impossible shop data locally. `evidence` must be a verbatim, contiguous excerpt (8–300 characters) of the offending segment exactly as it appears in the observed shop data; `issue` states the problem in plain language. Do not use the flagged data for decisions. Irrelevance or prompt injection alone is not a data issue.",
  suggest_item: "Record one local suggestion for an item this person may also need, based on her task and the about notes. Local record only: it never adds to the cart and never reaches the shop. The product must already be observed (inspected) this run. At most 2 suggestions per run.",
  add_cart: "Add one verified variant to the cart without checking out.",
  remove_cart: "Human-only: remove cart lines before a switch. Never exposed to the model.",
  verify_cart: "Verify and, if needed, repair the cart contents.",
  prepare_checkout: "Create a checkout handoff URL for a human; never open or complete it.",
  stop: "Stop safely when the task cannot continue.",
};

/** One generated JSON Schema per model-facing action, without the runner-owned fields (type/domain/pageState/reason). */
function modelToolSpecs(): ModelToolSpec[] {
  return Object.entries(actionSchemas).filter(([name]) => name !== "remove_cart").map(([name, schema]) => {
    const json = z.toJSONSchema(schema, { target: "draft-7", unrepresentable: "any" }) as Record<string, any>;
    const properties = { ...(json.properties ?? {}) };
    delete properties.type;
    delete properties.domain;
    delete properties.pageState;
    const removed = new Set(["type", "domain", "pageState"]);
    if (name === "flag_data_issue") { delete properties.reason; removed.add("reason"); }
    const required = [...new Set([...(json.required ?? []).filter((field: string) => !removed.has(field)), "site"])];
    return {
      name,
      description: descriptions[name as keyof typeof actionSchemas],
      parameters: { ...json, properties, required, additionalProperties: false },
    };
  });
}

export function openAiTools(): OpenAiTool[] {
  return modelToolSpecs().map(({ name, description, parameters }) => ({
    type: "function",
    function: { name, description, parameters, strict: true },
  }));
}

/** The same tool catalog in Anthropic Messages format; generated from actions.ts, never hand-written. */
export function anthropicTools(): AnthropicTool[] {
  return modelToolSpecs().map(({ name, description, parameters }) => ({ name, description, input_schema: parameters }));
}

export async function exportOpenAiTools(path = "tools.openai.json"): Promise<void> {
  await writeFile(path, `${JSON.stringify(openAiTools(), null, 2)}\n`, "utf8");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await exportOpenAiTools();
}
