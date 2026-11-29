export const shopPresentation: Record<string, { name: string; homeUrl: string; currency: string; capability: string; productHosts: string[]; imageHosts: string[] }> = {
  "mock.shop": { name: "mock.shop", homeUrl: "https://mock.shop", currency: "CAD", capability: "Browse, cart & hand off", productHosts: ["mock.shop"], imageHosts: ["mock.shop", "cdn.shopify.com"] },
  "wearetala.myshopify.com": { name: "TALA", homeUrl: "https://wearetala.com", currency: "GBP", capability: "Browse, cart & hand off", productHosts: ["wearetala.com", "wearetala.myshopify.com"], imageHosts: ["wearetala.com", "cdn.shopify.com"] },
  "abulfit.myshopify.com": { name: "AYBL", homeUrl: "https://aybl.com", currency: "GBP", capability: "Browse, cart & hand off", productHosts: ["aybl.com", "abulfit.myshopify.com"], imageHosts: ["aybl.com", "cdn.shopify.com"] },
};

export function allowedShopImage(domain: string, url?: string): string | undefined {
  if (!url || url.length > 8192 || !Object.hasOwn(shopPresentation, domain)) return;
  try {
    const image = new URL(url);
    if (image.protocol === "https:" && !image.username && !image.password && !image.port &&
        shopPresentation[domain]!.imageHosts.includes(image.hostname)) return image.href;
  } catch { /* Invalid store image URL. */ }
}
