// Demo transport for child-process tests. Any other upstream request fails locally.
let lines = [];
const products = [
  { id: "tee", title: "Women's Cotton T-shirt", price: 30 },
  { id: "tee-alt", title: "Women's Cotton Crew T-shirt", price: 40 },
].map(({ id, title, price }) => ({
  id, title, description: "100% cotton. Machine wash.", productType: "T-shirt",
  variants: { nodes: ["S", "M"].map((title, i) => ({ id: id + "-" + title.toLowerCase(), title, availableForSale: true, price: { amount: String(price + i), currencyCode: "CAD" } })) },
}));
const checkoutUrl = "https://checkout.mock.shop/test";
globalThis.fetch = async (url, init) => {
  if (String(url) !== "https://mock.shop/api") throw new Error("Network disabled");
  const { query, variables } = JSON.parse(String(init?.body));
  if (query.startsWith("query Search")) return Response.json({ data: { products: { nodes: products } } });
  if (query.startsWith("query Product")) return Response.json({ data: { product: products.find(p => p.id === variables.id) } });
  if (query.startsWith("mutation{cartCreate")) {
    lines = [];
    return Response.json({ data: { cartCreate: { cart: { id: "mock-cart-1", checkoutUrl }, userErrors: [] } } });
  }
  if (query.startsWith("mutation Add")) {
    for (const { merchandiseId, quantity } of variables.lines) {
      const product = products.find(p => p.variants.nodes.some(v => v.id === merchandiseId));
      const variant = product.variants.nodes.find(v => v.id === merchandiseId);
      lines.push({ id: "private-" + merchandiseId, quantity, merchandise: { ...variant, product: { id: product.id } } });
    }
    return Response.json({ data: { cartLinesAdd: { cart: { id: "mock-cart-1", checkoutUrl }, userErrors: [] } } });
  }
  if (query.startsWith("mutation Remove")) {
    lines = lines.filter(line => !variables.lineIds.includes(line.id));
    return Response.json({ data: { cartLinesRemove: { userErrors: [] } } });
  }
  if (query.startsWith("query CartCheckout")) return Response.json({ data: { cart: { checkoutUrl, lines: { nodes: lines } } } });
  if (query.startsWith("query Cart")) return Response.json({ data: { cart: { lines: { nodes: lines } } } });
  throw new Error("Unexpected demo shop operation");
};
