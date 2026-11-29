/**
 * Every API key this process actually uses, whatever its prefix. Anything written to disk or shown in a
 * download goes through redactSecrets (src/audit.ts), which replaces these exact strings.
 */
const live = new Set<string>();

export function registerSecret(value: string | undefined): void {
  if (value && value.length >= 8) live.add(value);
}

export function liveSecrets(): readonly string[] {
  return [...live];
}

/** A provider's error body can echo the request (including the key); keep only the status. */
export function providerError(status: number): Error {
  const meaning = status === 401 || status === 403 ? "the key was rejected" : status === 429 ? "rate limited" : status >= 500 ? "the provider had an error" : "the request was rejected";
  return new Error(`Model HTTP ${status}: ${meaning}`);
}
