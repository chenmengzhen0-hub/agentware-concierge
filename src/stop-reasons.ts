export type StopKind = "emergency" | "spend_cap" | "shop_page" | "cart_mismatch" | "model_error" | "shop_unreachable";

export function stopReason(kind: StopKind, detail: { cart?: string; capUsd?: number; page?: string; shop?: string; error?: string } = {}): string {
  switch (kind) {
    case "emergency": return `You pressed Emergency stop. Nothing was bought; the cart has: ${detail.cart || "nothing"}. Press Unlock to continue this task.`;
    case "spend_cap": return `I hit the spending cap ($${(detail.capUsd ?? 0.2).toFixed(2)}) for one task, so I stopped before the next model call.`;
    case "shop_page": {
      const request = detail.page === "captcha" ? "complete human verification" : detail.page === "personal_info" ? "enter an address or personal information" : detail.page === "payment" ? "pay" : "log in";
      return `The shop asked me to ${request}. I never do that — you can continue on the shop's page yourself.`;
    }
    case "cart_mismatch": return "The cart didn't match what I added twice in a row, so I stopped instead of guessing.";
    case "model_error": return `I couldn't reach the model${detail.error ? ` (${detail.error})` : " (network error)"}, so I stopped. Nothing was changed.`;
    case "shop_unreachable": return `${detail.shop || "The shop"} isn't reachable right now (${detail.error || "network error"}). You can switch to Demo shop.`;
  }
}

/** One real shop failed; the run keeps going with the other shop and says so in the conversation. */
export function shopUnreachable(shop: string, error: string, other: string): string {
  return `${shop} isn't reachable right now (${error}), so this time I only looked at ${other}.`;
}

/** Both real shops failed; the run stops and offers the Demo shop, but never switches on its own. */
export function shopsUnreachable(error: string): string {
  return `Neither TALA nor AYBL is reachable right now (${error}). You can try the Demo shop (mock.shop — for demonstration only, nothing there can really be bought).`;
}

/** Whether a reason is the "shop unreachable" sentence (planners use this to skip the dead shop). */
export function isShopUnreachable(reason: string): boolean {
  return reason.includes("isn't reachable right now");
}

export function humanizeGateStop(reason: string): string {
  if (reason === "Login is prohibited") return stopReason("shop_page", { page: "login" });
  if (reason === "CAPTCHA or human verification is prohibited") return stopReason("shop_page", { page: "captcha" });
  if (reason === "Entering personal information is prohibited") return stopReason("shop_page", { page: "personal_info" });
  if (/Payment|checkout completion/i.test(reason)) return stopReason("shop_page", { page: "payment" });
  return reason;
}
