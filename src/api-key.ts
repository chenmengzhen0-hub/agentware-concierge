import { registerSecret } from "./secrets.ts";
export interface ModelConfig { protocol: "openai" | "anthropic"; baseUrl: string; model: string; apiKey: string }

export interface ApiKeyStatus {
  hasKey: boolean;
  source: "none" | "interface" | "environment";
  last4?: string;
  protocol?: "openai" | "anthropic";
  baseUrl?: string;
  model: string;
}

type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;

export function validateApiKey(input: unknown): string {
  if (typeof input !== "string") throw new Error("API key must be a string");
  const value = input.trim();
  if (value.length < 20 || value.length > 200 || !/^[\x21-\x7e]+$/.test(value)) {
    throw new Error("API key must be 20–200 visible ASCII characters");
  }
  registerSecret(value);
  return value;
}

export function validateModel(input: unknown): string {
  if (typeof input !== "string") throw new Error("Model must be a string");
  const value = input.trim();
  if (!value || value.length > 200 || !/^[\x21-\x7e]+$/.test(value)) {
    throw new Error("Model must be 1–200 visible ASCII characters");
  }
  return value;
}

/** Base URLs must be https, except 127.0.0.1 / localhost for local debugging, and never carry credentials. */
export function validateBaseUrl(input: unknown): string {
  if (typeof input !== "string") throw new Error("Base URL must be a string");
  const value = input.trim().replace(/\/+$/, "");
  let url: URL;
  try { url = new URL(value); } catch { throw new Error("Base URL must be a valid URL"); }
  if (url.username || url.password) throw new Error("Base URL must not contain a username or password");
  const local = url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "::1";
  if (url.protocol === "https:") return value;
  if (url.protocol === "http:" && local) return value;
  throw new Error("Base URL must use https (http is allowed only for 127.0.0.1 / localhost)");
}

function defaultBaseUrl(protocol: "openai" | "anthropic"): string {
  return protocol === "anthropic" ? "https://api.anthropic.com" : "https://api.openai.com/v1";
}

/** The developer environment route: MODEL_API_KEY (+ optional MODEL_PROTOCOL / MODEL_BASE_URL / MODEL_NAME), or DEEPSEEK_API_KEY as the DeepSeek OpenAI preset. */
export function environmentConfig(env: NodeJS.ProcessEnv = process.env): ModelConfig | undefined {
  const key = (env.MODEL_API_KEY ?? "").trim();
  if (key) {
    const protocol = env.MODEL_PROTOCOL === "anthropic" ? "anthropic" : "openai";
    return { protocol, baseUrl: validateBaseUrl(env.MODEL_BASE_URL || defaultBaseUrl(protocol)), model: (env.MODEL_NAME ?? "").trim() || "deepseek-flash", apiKey: validateApiKey(key) };
  }
  const dsKey = (env.DEEPSEEK_API_KEY ?? "").trim();
  if (dsKey) {
    return { protocol: "openai", baseUrl: "https://api.deepseek.com", model: (env.MODEL_NAME ?? "").trim() || "deepseek-flash", apiKey: validateApiKey(dsKey) };
  }
  return undefined;
}

export class ApiKeyStore {
  private interface?: ModelConfig;
  private readonly environment?: ModelConfig;

  constructor(environment?: ModelConfig) { this.environment = environment; }
  set(input: unknown): ApiKeyStatus {
    if (!input || typeof input !== "object") throw new Error("Model config must be an object");
    const obj = input as Record<string, unknown>;
    const protocol = obj.protocol === "anthropic" ? "anthropic" : "openai";
    const baseUrl = validateBaseUrl(obj.baseUrl);
    const model = validateModel(obj.model);
    const raw = obj.key;
    const key = raw === undefined || raw === null || String(raw).trim() === "" ? undefined : validateApiKey(raw);
    // Replacing the whole interface config (protocol + baseUrl + model + key) clears any old key when the endpoint changes.
    this.interface = key ? { protocol, baseUrl, model, apiKey: key } : undefined;
    return this.status();
  }
  forget(): ApiKeyStatus { this.interface = undefined; return this.status(); }
  config(): ModelConfig | undefined { return this.interface ?? this.environment; }
  value(): string | undefined { return this.config()?.apiKey; }
  status(): ApiKeyStatus {
    const config = this.config();
    if (!config) return { hasKey: false, source: "none", model: "scripted" };
    return { hasKey: true, source: this.interface ? "interface" : "environment", last4: config.apiKey.slice(-4), protocol: config.protocol, baseUrl: config.baseUrl, model: config.model };
  }
  async test(fetcher: Fetcher = fetch, signal?: AbortSignal): Promise<{ result: "usable" | "rejected" | "network_error" }> {
    const config = this.config();
    if (!config) return { result: "rejected" };
    try {
      const response = config.protocol === "anthropic"
        ? await fetcher(`${config.baseUrl}/v1/messages`, { method: "POST", headers: { "x-api-key": config.apiKey, "anthropic-version": "2023-06-01", "content-type": "application/json" }, body: JSON.stringify({ model: config.model, max_tokens: 1, messages: [{ role: "user", content: "ping" }] }), signal })
        : await fetcher(`${config.baseUrl}/models`, { method: "GET", headers: { authorization: `Bearer ${config.apiKey}` }, signal });
      if (response.ok) return { result: "usable" };
      if (response.status === 401 || response.status === 403) return { result: "rejected" };
      return { result: "network_error" };
    } catch { return { result: "network_error" }; }
  }
}
