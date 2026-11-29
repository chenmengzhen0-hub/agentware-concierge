// Demo transport for child-process tests. Any other upstream request fails locally.
let lines = [];
const expanded = process.env.DEMO_TASK_FIXTURE === "1";
let cartNumber = 0;
let cartId;
const products = [
  { id: "tee", title: "Women's Cotton T-shirt", price: 30 },
  { id: "tee-alt", title: "Women's Cotton Crew T-shirt", price: 40 },
  ...(expanded ? [
    { id: "mens", title: "Men's T-shirt", price: 40 },
    { id: "pants", title: "Sweatpants", price: 35, productType: "Sweatpants", description: "Soft stretch fabric." },
    { id: "hoodie", title: "Hoodie", price: 90, productType: "Hoodie", colours: ["Black", "Navy"] },
    { id: "fleece", title: "Fleece Hoodie", price: 92, productType: "Hoodie", colours: ["Black", "Navy"], description: "100% polyester." },
    { id: "premium", title: "Cotton Hoodie", price: 98, productType: "Hoodie", colours: ["Navy", "Navy"] },
    { id: "leggings", title: "Leggings", price: 45, sizes: ["Small", "Medium"], colours: ["Green", "Green"], description: "Nylon with elastane." },
    { id: "puffer", title: "Light Puffer", price: 65, sizes: ["Small", "Medium"], colours: ["Green", "Green"], description: "Polyester shell." },
    ...Array.from({ length: 11 }, (_, i) => ({ id: "layer-" + i, title: "Hoodie", price: 110 })),
    { id: "workout", title: "Workout Shirt", price: 25 },
    { id: "runners", title: "Gray Runners", price: 50, sizes: ["4", "5"] },
    { id: "slides", title: "Slides", price: 30, sizes: ["4", "5"] },
    { id: "crewneck", title: "Women's Crewneck", price: 55 },
    { id: "shorts", title: "Shorts", price: 40 },
    { id: "beanie", title: "Beanie", price: 25, sizes: ["Green"] },
    { id: "frontpack", title: "Frontpack", price: 35, sizes: ["Green"] },
    { id: "sunnies", title: "Clear Sunnies", price: 30, sizes: ["Default Title"] },
  ] : []),
].map(({ id, title, price, productType = "T-shirt", description = "100% cotton. Machine wash.", colours, sizes = ["S", "M"] }) => ({
  id, title, description, productType,
  variants: { nodes: sizes.map((size, i) => ({ id: id + "-" + size.toLowerCase(), title: colours ? size + " / " + colours[i] : size, availableForSale: !(id === "leggings" && process.env.DEMO_LEGGINGS_SOLD_OUT === "1"), price: { amount: String(price + i), currencyCode: "CAD" } })) },
}));
const checkoutUrl = "https://checkout.mock.shop/test";
globalThis.fetch = async (url, init) => {
  if (String(url) !== "https://mock.shop/api") throw new Error("Network disabled");
  const { query, variables } = JSON.parse(String(init?.body));
  if (query.startsWith("query Search")) {
    // mock.shop ignores query; only the requested page size limits the catalog.
    const nodes = products.slice(0, Number(query.match(/products\(first:\s*(\d+)/)?.[1]));
    return Response.json({ data: { products: { nodes } } });
  }
  if (query.startsWith("query Product")) return Response.json({ data: { product: products.find(p => p.id === variables.id) } });
  if (query.startsWith("mutation{cartCreate")) {
    lines = [];
    cartId = "mock-cart-" + (++cartNumber);
    return Response.json({ data: { cartCreate: { cart: { id: cartId, checkoutUrl }, userErrors: [] } } });
  }
  if (query.startsWith("mutation Add")) {
    if (variables.cartId !== cartId) throw new Error("Wrong demo cart");
    for (const { merchandiseId, quantity } of variables.lines) {
      const product = products.find(p => p.variants.nodes.some(v => v.id === merchandiseId));
      const variant = product.variants.nodes.find(v => v.id === merchandiseId);
      lines.push({ id: "private-" + merchandiseId, quantity, merchandise: { ...variant, product: { id: product.id } } });
    }
    return Response.json({ data: { cartLinesAdd: { cart: { id: cartId, checkoutUrl }, userErrors: [] } } });
  }
  if (query.startsWith("mutation Remove")) {
    lines = lines.filter(line => !variables.lineIds.includes(line.id));
    return Response.json({ data: { cartLinesRemove: { userErrors: [] } } });
  }
  if (query.startsWith("query CartCheckout")) return Response.json({ data: { cart: { checkoutUrl, lines: { nodes: lines } } } });
  if (query.startsWith("query Cart")) return Response.json({ data: { cart: { lines: { nodes: lines } } } });
  throw new Error("Unexpected demo shop operation");
};
