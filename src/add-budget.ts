/** Price of one additional item, against both original caps and the checked cart. */
export function addBudget(profile: { perItemMax: number; cartMax: number }, cartTotal: number, price: number) {
  const remaining = Math.max(0, Number((profile.cartMax - cartTotal).toFixed(2)));
  const limit = Math.min(profile.perItemMax, remaining);
  const tenPercentCap = (value: number) => Math.floor(value * 110 + 1e-7) / 100;
  const perItemMax = tenPercentCap(profile.perItemMax);
  const cartMax = Math.min(tenPercentCap(profile.cartMax), cartTotal + tenPercentCap(remaining));
  const over = Number(Math.max(0, price - limit, cartTotal + price - profile.cartMax).toFixed(2));
  return {
    over, perItemMax, cartMax,
    confirmable: Number.isFinite(price) && price > 0 && over > 0 && price <= perItemMax &&
      Number((cartTotal + price).toFixed(2)) <= cartMax + 1e-8,
  };
}

export function budgetMoney(currency: string, amount: number): string {
  const value = Number(amount.toFixed(2)).toString();
  return currency === "GBP" ? `£${value}` : `${currency} ${value}`;
}
