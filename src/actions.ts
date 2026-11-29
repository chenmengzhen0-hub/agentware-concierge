import * as z from "zod/v4";

export const SITE_NAMES = ["mock.shop", "TALA", "AYBL"] as const;
export type SiteName = typeof SITE_NAMES[number];
export const SITE_DOMAINS: Record<SiteName, string> = { "mock.shop": "mock.shop", TALA: "wearetala.myshopify.com", AYBL: "abulfit.myshopify.com" };
const common = { site: z.enum(SITE_NAMES).optional(), domain: z.string(), reason: z.string(), pageState: z.enum(["normal", "login", "captcha", "personal_info", "payment"]).optional() };
export const actionSchemas = {
  search: z.object({ type: z.literal("search"), ...common, query: z.string(), filters: z.record(z.string(), z.string()).optional() }),
  inspect: z.object({ type: z.literal("inspect"), ...common, productId: z.string() }),
  read_reviews: z.object({ type: z.literal("read_reviews"), ...common, productId: z.string(), min: z.number().int().positive().default(3) }),
  compare: z.object({ type: z.literal("compare"), ...common, productIds: z.array(z.string()).min(1) }),
  flag_data_issue: z.object({ type: z.literal("flag_data_issue"), ...common, reason: z.string().default("Record conflicting data"), productId: z.string().optional(), issue: z.string(), evidence: z.string().max(300) }),
  suggest_item: z.object({ type: z.literal("suggest_item"), ...common, productId: z.string() }),
  add_cart: z.object({ type: z.literal("add_cart"), ...common, productId: z.string(), variantId: z.string(), quantity: z.number().int().positive(), unitPrice: z.number().nonnegative(), currency: z.string() }),
  remove_cart: z.object({ type: z.literal("remove_cart"), ...common, productId: z.string(), lineIds: z.array(z.string()), variantIds: z.array(z.string()).min(1).optional() }),
  verify_cart: z.object({ type: z.literal("verify_cart"), ...common, productId: z.string().optional() }),
  prepare_checkout: z.object({ type: z.literal("prepare_checkout"), ...common }),
  stop: z.object({ type: z.literal("stop"), ...common }),
} as const;

export const ActionSchema = z.discriminatedUnion("type", [
  actionSchemas.search, actionSchemas.inspect, actionSchemas.read_reviews, actionSchemas.compare,
  actionSchemas.flag_data_issue, actionSchemas.suggest_item, actionSchemas.add_cart, actionSchemas.remove_cart, actionSchemas.verify_cart, actionSchemas.prepare_checkout, actionSchemas.stop,
]);
export type Action = z.infer<typeof ActionSchema>;
export type ActionType = Action["type"];

