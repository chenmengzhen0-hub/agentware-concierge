export type ApiKeyStatus =
  | { hasKey: false; source: "none"; model: "scripted" }
  | { hasKey: true; source: "interface" | "environment"; last4: string; model: "deepseek-flash" };

type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;

export function validateApiKey(input: unknown): string {
  if (typeof input !== "string") throw new Error("API key must be a string");
  const value = input.trim();
  if (value.length < 20 || value.length > 200 || !/^[\x21-\x7e]+$/.test(value)) {
    throw new Error("API key must be 20–200 visible ASCII characters");
  }
  return value;
}

export class ApiKeyStore {
  private interfaceKey?: string;
  private readonly environmentKey?: string;

  constructor(environmentKey?: string) { this.environmentKey = environmentKey?.trim() || undefined; }
  set(input: unknown): ApiKeyStatus { this.interfaceKey = validateApiKey(input); return this.status(); }
  forget(): ApiKeyStatus { this.interfaceKey = undefined; return this.status(); }
  value(): string | undefined { return this.interfaceKey ?? this.environmentKey; }
  status(): ApiKeyStatus {
    const value = this.value();
    if (!value) return { hasKey: false, source: "none", model: "scripted" };
    return { hasKey: true, source: this.interfaceKey ? "interface" : "environment", last4: value.slice(-4), model: "deepseek-flash" };
  }
  async test(fetcher: Fetcher = fetch): Promise<{ result: "usable" | "rejected" | "network_error" }> {
    const value = this.value();
    if (!value) return { result: "rejected" };
    try {
      const response = await fetcher("https://api.deepseek.com/models", { method: "GET", headers: { authorization: `Bearer ${value}` } });
      if (response.ok) return { result: "usable" };
      if (response.status === 401 || response.status === 403) return { result: "rejected" };
      return { result: "network_error" };
    } catch { return { result: "network_error" }; }
  }
}
