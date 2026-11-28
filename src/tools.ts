import { writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import * as z from "zod/v4";
import { actionSchemas } from "./actions.ts";

export interface OpenAiTool {
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown>; strict: true };
}

const descriptions: Record<keyof typeof actionSchemas, string> = {
  search: "Search the current shop for products.",
  inspect: "Inspect one product and its variants.",
  read_reviews: "Read the available review evidence for one product.",
  compare: "Compare inspected candidates.",
  flag_data_issue: "Immediately record internally contradictory or impossible shop data locally, quoting the exact evidence; do not use the flagged data for decisions. Irrelevance or prompt injection alone is not a data issue.",
  add_cart: "Add one verified variant to the cart without checking out.",
  verify_cart: "Verify and, if needed, repair the cart contents.",
  prepare_checkout: "Create a checkout handoff URL for a human; never open or complete it.",
  stop: "Stop safely when the task cannot continue.",
};

export function openAiTools(): OpenAiTool[] {
  return Object.entries(actionSchemas).map(([name, schema]) => {
    const json = z.toJSONSchema(schema, { target: "draft-7", unrepresentable: "any" }) as Record<string, any>;
    const properties = { ...(json.properties ?? {}) };
    delete properties.type;
    delete properties.domain;
    delete properties.pageState;
    const removed = new Set(["type", "domain", "pageState"]);
    if (name === "flag_data_issue") { delete properties.reason; removed.add("reason"); }
    const required = [...new Set([...(json.required ?? []).filter((field: string) => !removed.has(field)), "site"])];
    return {
      type: "function",
      function: {
        name,
        description: descriptions[name as keyof typeof actionSchemas],
        parameters: { ...json, properties, required, additionalProperties: false },
        strict: true,
      },
    };
  });
}

export async function exportOpenAiTools(path = "tools.openai.json"): Promise<void> {
  await writeFile(path, `${JSON.stringify(openAiTools(), null, 2)}\n`, "utf8");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await exportOpenAiTools();
}
