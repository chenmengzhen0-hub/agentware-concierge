interface RequestIdentity { host?: string; origin?: string; contentType?: string }

interface StopReport { step?: number; reason?: string; hardline?: string; latencyMs?: number; uncertain: string[]; cart: unknown[] }

export function parseStopReport(text: string): StopReport {
  const field = (label: string) => text.match(new RegExp(`^- ${label}: (.*)$`, "m"))?.[1]?.trim();
  const number = (value?: string) => value && /^\d+$/.test(value) ? Number(value) : undefined;
  const uncertain = field("In flight with uncertain results");
  const cart = field("Current cart");
  return {
    step: number(field("Stopped at step")),
    reason: field("Reason"),
    hardline: field("Hard line"),
    latencyMs: number(field("Stop latency")?.replace(/\s*ms$/i, "")),
    uncertain: !uncertain || uncertain === "none" ? [] : uncertain.split(", "),
    cart: !cart || cart === "empty" ? [] : (() => { try { return JSON.parse(cart); } catch { return []; } })(),
  };
}

export function rejectConsoleRequest(method: string | undefined, request: RequestIdentity, port: number): string | undefined {
  const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  if (!allowedHosts.has(request.host ?? "")) return "Host is not the local console";
  if (request.origin && !allowedHosts.has(request.origin.replace(/^https?:\/\//, ""))) return "Request did not come from the console page";
  if ((method === "POST" || method === "DELETE") && !(request.contentType ?? "").startsWith("application/json")) return "Only application/json is accepted";
  return undefined;
}
