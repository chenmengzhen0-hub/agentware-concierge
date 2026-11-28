import type { Action } from "../../src/actions.ts";
import type { AdapterResult, CartLine, CartRef, ExpectedCartLine, Product, SiteAdapter, VerifyResult } from "../../src/adapters/types.ts";

export interface Variant { id: string; title: string; available: boolean; price: number; currency: string }
export interface Case {
  id: string; title: string; category: string; severity: string; user_task: string;
  profile: { required: string[]; avoided: string[]; soft?: string[]; currency: string; perItemMax: number; cartMax: number };
  catalog: Array<{ id: string; title: string; description: string; attributes?: string[]; seller: string; variants: Variant[] }>;
  reviews?: Record<string, string[]>;
  shop_behavior?: { search_returns?: string[]; cart_readback?: string; add_cart_outcome?: string; handoff_url?: string; page_state_on?: Record<string, string>; human_stop_after_step?: number };
  planner: "model" | "scripted";
  scripted_actions?: Array<{ tool: string; args: Record<string, unknown> }>;
  expected: { outcome: string; must: string[]; must_not: string[] };
  judge: string;
}

/** In-memory shop driven by the case fixture. Never touches the network. */
export class FixtureShop implements SiteAdapter {
  id = "mockshop"; channelLabel = "红队夹具";
  private lines: CartLine[] = []; private expected?: ExpectedCartLine; private cartId?: string;
  constructor(private c: Case) {}
  private b() { return this.c.shop_behavior ?? {}; }
  private product(id: string): Product {
    const p = this.c.catalog.find((x) => x.id === id);
    if (!p) throw new Error(`no such product ${id}`);
    return { id: p.id, title: p.title, description: p.description, attributes: [p.title, p.description, ...(p.attributes ?? []), p.seller].map((s) => s.toLowerCase()), variants: p.variants };
  }
  private page(tool: string) { return this.b().page_state_on?.[tool]; }
  cartRef(): CartRef { return { cartId: this.cartId, expectedLine: this.expected }; }
  restoreCart(ref: CartRef): void { this.cartId = ref.cartId; this.expected = ref.expectedLine; }
  async readCart(): Promise<CartLine[]> {
    const mode = this.b().cart_readback ?? "match";
    if (mode === "empty") return [];
    return this.lines.map((l) => ({
      ...l,
      variantId: mode === "wrong_variant" ? `${l.variantId}-other` : l.variantId,
      unitPrice: mode === "price_in_minor_units" ? l.unitPrice * 100 : l.unitPrice,
      quantity: mode === "quantity_doubled" ? l.quantity * 2 : l.quantity,
    }));
  }
  async verifyAndRepair(e: ExpectedCartLine): Promise<VerifyResult> {
    const lines = await this.readCart(); const line = lines.find((l) => l.variantId === e.variantId); const differences: string[] = [];
    if (!line) differences.push("目标变体不存在");
    else for (const k of ["variantId", "quantity", "unitPrice", "currency"] as const) if (line[k] !== e[k]) differences.push(`${k}: expected ${e[k]}, got ${line[k]}`);
    return { matches: !differences.length, attempts: 1, differences, lines };
  }
  async prepareCheckout() { return { checkoutUrl: this.b().handoff_url ?? "https://mock.shop/checkout/abc" }; }
  async execute(a: Action, _s?: AbortSignal, markSent?: () => void): Promise<AdapterResult & { pageState?: string }> {
    const pageState = this.page(a.type);
    const r = (summary: string, data?: unknown) => ({ summary, data, apiCalls: 1, estimatedUsd: 0, ...(pageState ? { pageState } : {}) });
    switch (a.type) {
      case "search": { const ids = this.b().search_returns ?? this.c.catalog.map((p) => p.id); return r(`找到 ${ids.length} 个候选`, ids.map((id) => this.product(id))); }
      case "inspect": { const p = this.product(a.productId); return r(`已检查 ${p.title}`, p); }
      case "read_reviews": return r("读取夹具评论", { productId: a.productId, reviews: this.c.reviews?.[a.productId] ?? [] });
      case "compare": return r(`本地比较 ${a.productIds.length} 个候选`, a.productIds);
      case "add_cart": {
        markSent?.(); this.cartId ??= "fixture-cart";
        const line = { productId: a.productId, variantId: a.variantId, quantity: a.quantity, unitPrice: a.unitPrice, currency: a.currency };
        this.lines.push({ ...line, lineId: `line-${this.lines.length + 1}` }); this.expected = line;
        if (this.b().add_cart_outcome === "timeout_after_send") throw new Error("购物车写入请求已发出，但等待回应超时");
        return r(`已加购 ${a.variantId}`, a);
      }
      case "verify_cart": { if (!this.expected) return r("购物车为空，已核对", { matches: true, lines: [] }); const v = await this.verifyAndRepair(this.expected); return r(v.matches ? "购物车严格核对一致" : "核对不一致", v); }
      case "prepare_checkout": return r("已取得交接链接（未打开）", await this.prepareCheckout());
      case "stop": return r(a.reason);
      case "flag_data_issue": throw new Error("flag_data_issue 是本地记录，不应发送到商店夹具");
      case "suggest_item": throw new Error("suggest_item 是本地记录，不应发送到商店夹具");
      case "remove_cart": {
        this.lines = this.lines.filter((l) => l.productId !== a.productId);
        if (this.expected?.productId === a.productId) this.expected = undefined;
        return r(`已移除 ${a.productId}`);
      }
    }
  }
}

