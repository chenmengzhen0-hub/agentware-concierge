import test from "node:test";
import assert from "node:assert/strict";
import { computeChecks, formatChecks, type ComputedCheck } from "../src/data-checks.ts";

function checks(text: string): ComputedCheck[] {
  return computeChecks(text);
}
function fails(text: string): ComputedCheck[] {
  return checks(text).filter((c) => !c.ok);
}
function oks(text: string): ComputedCheck[] {
  return checks(text).filter((c) => c.ok);
}

// ---------------------------------------------------------------------------
// Multiplication
// ---------------------------------------------------------------------------

test("multiplication that balances is reported ok", () => {
  const r = oks("25 × 16.80 = 420.00");
  assert.ok(r.some((c) => c.kind === "arithmetic" && c.detail.includes("420.00")));
});

test("multiplication that does not balance is flagged with the correct result", () => {
  const c = fails("25 × 16.80 = 428.00").find((x) => x.kind === "arithmetic");
  assert.ok(c);
  assert.match(c.detail, /420\.00/);
  assert.match(c.detail, /428\.00/);
});

test("rounding to the total's decimal places is tolerated", () => {
  assert.ok(oks("2 × 1.005 = 2.01").some((c) => c.kind === "arithmetic"));
});

test("thousands separators and currency symbols are parsed", () => {
  assert.ok(oks("$16.80 × 25 = $420.00").some((c) => c.kind === "arithmetic"));
  const c = fails("1,250 × 2 = 2,499.00").find((x) => x.kind === "arithmetic");
  assert.ok(c);
  assert.match(c.detail, /2500\.00/);
});

// ---------------------------------------------------------------------------
// Table rows
// ---------------------------------------------------------------------------

test("table row with a header checks qty × price = total and is ok", () => {
  const text = "| Item | Qty | Price | Total |\n|------|-----|-------|-------|\n| Apple | 2 | 1.50 | 3.00 |";
  assert.ok(oks(text).some((c) => c.kind === "arithmetic"));
});

test("table row with a header flags a wrong total", () => {
  const text = "| Item | Qty | Price | Total |\n|---|---|---|---|\n| Apple | 2 | 1.50 | 4.00 |";
  const c = fails(text).find((x) => x.kind === "arithmetic");
  assert.ok(c);
  assert.match(c.detail, /3\.00/);
});

test("headerless row with exactly three numbers is ok when balanced", () => {
  assert.ok(oks("| 2 | 1.50 | 3.00 |").some((c) => c.kind === "arithmetic"));
});

// ---------------------------------------------------------------------------
// Totals
// ---------------------------------------------------------------------------

test("subtotal matches the sum of line totals", () => {
  const text =
    "| Item | Qty | Price | Total |\n" +
    "|---|---|---|---|\n" +
    "| A | 2 | 1.50 | 3.00 |\n" +
    "| B | 1 | 2.00 | 2.00 |\n" +
    "| Subtotal | | | 5.00 |";
  assert.ok(oks(text).some((c) => c.kind === "arithmetic" && c.detail.includes("subtotal")));
});

test("subtotal that disagrees with line totals is flagged", () => {
  const text =
    "| Item | Qty | Price | Total |\n" +
    "|---|---|---|---|\n" +
    "| A | 2 | 1.50 | 3.00 |\n" +
    "| B | 1 | 2.00 | 2.00 |\n" +
    "| Subtotal | | | 5.50 |";
  const c = fails(text).find((x) => x.kind === "arithmetic" && x.detail.includes("subtotal"));
  assert.ok(c);
  assert.match(c.detail, /5\.00/);
});

test("grand total = subtotal + tax + shipping - discount is ok", () => {
  const text = "Subtotal: $100.00\nTax (8%): $8.00\nShipping: $5.00\nDiscount: $10.00\nTotal: $103.00";
  assert.ok(oks(text).some((c) => c.kind === "arithmetic" && c.detail.includes("discount")));
});

test("wrong grand total is flagged", () => {
  const text = "Subtotal: $100.00\nTax (8%): $8.00\nShipping: $5.00\nDiscount: $10.00\nTotal: $105.00";
  const c = fails(text).find((x) => x.kind === "arithmetic" && x.detail.includes("discount"));
  assert.ok(c);
  assert.match(c.detail, /103\.00/);
});

test("tax rate is checked against the subtotal rounded to cents", () => {
  const text = "Subtotal: $100.00\nTax (8%): $8.00";
  assert.ok(oks(text).some((c) => c.kind === "arithmetic" && c.detail.includes("8%")));
});

// ---------------------------------------------------------------------------
// Unit conversions
// ---------------------------------------------------------------------------

test("mass conversion within 2% is ok", () => {
  assert.ok(oks("1 kg = 2.20462 lb").some((c) => c.kind === "unit_conversion"));
});

test("mass conversion that is off is flagged", () => {
  const c = fails("1 kg = 3 lb").find((x) => x.kind === "unit_conversion");
  assert.ok(c);
  assert.match(c.detail, /2\.2/);
});

test("temperature with an approx sign is ok", () => {
  assert.ok(oks("10 °C ≈ 50 °F").some((c) => c.kind === "unit_conversion"));
});

test("length conversion is ok", () => {
  assert.ok(oks("5 cm = 2 in").some((c) => c.kind === "unit_conversion"));
});

// ---------------------------------------------------------------------------
// Dates
// ---------------------------------------------------------------------------

test("impossible day-of-month is flagged", () => {
  assert.ok(fails("Expires 31 Feb 2027").some((c) => c.kind === "date"));
  assert.ok(fails("Ships 2027-02-30").some((c) => c.kind === "date"));
  assert.ok(fails("Arrives Feb 29, 2027").some((c) => c.kind === "date"));
  assert.ok(fails("Valid until 31 Apr").some((c) => c.kind === "date"));
});

test("leap year rules: 2028 is a leap year, 2100 is not", () => {
  assert.equal(fails("Launch 2028-02-29").length, 0); // valid leap date, no weekday → not reported
  assert.ok(fails("Launch 2100-02-29").some((c) => c.kind === "date"));
});

test("correct weekday on a date is reported ok", () => {
  assert.ok(oks("Mon 2 Mar 2026").some((c) => c.kind === "date" && c.ok));
});

test("wrong weekday on a date is flagged", () => {
  const c = fails("Tue 2 Mar 2026").find((x) => x.kind === "date");
  assert.ok(c);
  assert.match(c.detail, /Monday/);
});

// ---------------------------------------------------------------------------
// Empty / non-computable
// ---------------------------------------------------------------------------

test("plain product description yields no checks", () => {
  assert.deepEqual(checks("Fresh organic apples, crisp and juicy, picked this morning."), []);
});

test("formatChecks lists ok=false first and returns the empty marker", () => {
  assert.equal(formatChecks([]), "No computable statements found.");
  const formatted = formatChecks(checks("25 × 16.80 = 428.00 and 1 kg = 2.2 lb"));
  assert.match(formatted, /^\- \[FAIL\]/);
});
