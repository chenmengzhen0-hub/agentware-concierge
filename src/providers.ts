import { readFileSync } from "node:fs";
import { join } from "node:path";

export interface ProviderPreset {
  id: string;
  label: string;
  protocol: "openai" | "anthropic";
  baseUrl: string;
  models: string[];
  extraBody?: Record<string, unknown>;
}

export function loadProviders(root = process.cwd()): ProviderPreset[] {
  return JSON.parse(readFileSync(join(root, "policy", "providers.json"), "utf8")) as ProviderPreset[];
}

/** The preset whose protocol + base URL match the stored config, used to re-attach preset extras (e.g. thinking). */
export function presetFor(protocol: string, baseUrl: string, providers = loadProviders()): ProviderPreset | undefined {
  return providers.find((preset) => preset.protocol === protocol && preset.baseUrl === baseUrl);
}
