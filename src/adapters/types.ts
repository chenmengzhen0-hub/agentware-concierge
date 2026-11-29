import type { Action } from "../actions.ts";

export interface ShopKnowledge {
  domain: string;
  site?: Action["site"];
  label?: string;
  /** Absent means the adapter does not know the full assortment. */
  catalog?: Readonly<Record<string, { query: string; title: RegExp }>>;
}
export interface PlanningShop { shops: readonly ShopKnowledge[] }

export interface Product { id: string; title: string; description: string; attributes: string[]; imageUrl?: string; /** Up to 6 of the store's own pictures (whole item and details), first = imageUrl. */ images?: string[]; productUrl?: string; rating?: { value: number; count: number; note: string }; variants: Array<{ id: string; title: string; available: boolean; price: number; currency: string }> }
export interface ExpectedCartLine { productId: string; variantId: string; quantity: number; unitPrice: number; currency: string }
export interface CartLine extends ExpectedCartLine { lineId: string }
export interface VerifyResult { matches: boolean; repaired?: boolean; attempts: number; differences: string[]; lines: CartLine[] }
export interface AdapterResult { summary: string; data?: unknown; apiCalls: number; estimatedUsd: number }
/** Enough to reattach to the same remote cart after a stop, so the post-unlock verify reads the real cart. */
export interface CartRef { cartId?: string; checkoutId?: string; shop?: string; expectedLine?: ExpectedCartLine; expectedLines?: ExpectedCartLine[] }
export interface SiteAdapter {
  id: string; channelLabel: string;
  shops?: readonly ShopKnowledge[];
  cartRef(): CartRef;
  restoreCart(ref: CartRef): void;
  /** The one size this run is for (task size, else S on real shops); search and inspect ask the shop for it. */
  setTargetSize?(size: string | undefined): void;
  execute(action: Action, signal?: AbortSignal, markMutationSent?: () => void): Promise<AdapterResult>;
  verifyAndRepair(expected: ExpectedCartLine, signal?: AbortSignal, markMutationSent?: () => void): Promise<VerifyResult>;
  readCart(signal?: AbortSignal): Promise<CartLine[]>;
  prepareCheckout(signal?: AbortSignal): Promise<{ checkoutUrl: string }>;
}

