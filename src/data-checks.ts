// Pure, deterministic checks over store-page text. No model calls.
// The point is to let the program compute things that are computable
// (qty × price, sums, tax, unit conversions, dates) and hand the results
// to a reviewing model instead of letting the model estimate them.

export interface ComputedCheck {
  kind: "arithmetic" | "unit_conversion" | "date";
  /** Verbatim slice of the source text used as evidence (8–300 chars). */
  excerpt: string;
  /** One English sentence describing the computed conclusion. */
  detail: string;
  ok: boolean;
}

const CURRENCY_SYMBOLS = "$€£¥₹₩₽";
const CURRENCY_CODES =
  "USD|EUR|GBP|JPY|CNY|CAD|AUD|NZD|CHF|HKD|SGD|INR|MXN|BRL|KRW|SEK|NOK|DKK|PLN|ZAR|RUB|AED|SAR|THB|TRY|TWD|ILS|PHP|MYR|IDR|VND|HUF|CZK|RON|BGN";

const MAX_CHECKS = 40;

interface NumToken { value: number; raw: string; start: number; end: number; }

// ---------------------------------------------------------------------------
// Numbers
// ---------------------------------------------------------------------------

function numSource(): string {
  // Optional currency code, optional currency symbol, then a number with
  // optional thousands separators and an optional decimal part.
  return String.raw`(?:\b(?:${CURRENCY_CODES})\s+)?(?:[$€£¥₹₩₽]\s*)?\d+(?:,\d{3})*(?:\.\d+)?`;
}

function numRegex(allowNegative: boolean): RegExp {
  const sign = allowNegative ? "-?" : "";
  return new RegExp(
    String.raw`(?:\b(?:${CURRENCY_CODES})\s+)?${sign}(?:[$€£¥₹₩₽]\s*)?\d+(?:,\d{3})*(?:\.\d+)?`,
    "g"
  );
}

function parseNumber(raw: string): number | null {
  let t = raw.trim();
  t = t.replace(/^[A-Za-z]{3}\s+/, ""); // leading currency code
  t = t.replace(new RegExp(`[${CURRENCY_SYMBOLS}]`, "g"), "");
  t = t.replace(/[,\s]/g, ""); // thousands separators / spacing
  if (!/^-?\d+(?:\.\d+)?$/.test(t)) return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}

function decimalsIn(raw: string): number {
  const m = raw.match(/\.(\d+)/);
  return m ? m[1].length : 0;
}

function extractNumberTokens(line: string, allowNegative = false): NumToken[] {
  const re = numRegex(allowNegative);
  const out: NumToken[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(line)) !== null) {
    const value = parseNumber(m[0]);
    if (value === null) continue;
    out.push({ value, raw: m[0], start: m.index, end: m.index + m[0].length });
  }
  return out;
}

function numberInCell(cell: string): NumToken | null {
  const toks = extractNumberTokens(cell, true);
  return toks.length === 1 ? toks[0] : null;
}

// ---------------------------------------------------------------------------
// Excerpt helper (verbatim slice, 8–300 chars)
// ---------------------------------------------------------------------------

function makeExcerpt(text: string, start: number, end: number): string {
  let s = Math.max(0, start);
  let e = Math.min(text.length, end);
  while (e - s < 8) {
    if (s > 0) { s--; continue; }
    if (e < text.length) { e++; continue; }
    break;
  }
  if (e - s > 300) e = Math.min(text.length, s + 300);
  return text.slice(s, e).trim();
}

function splitLines(text: string): { text: string; offset: number }[] {
  const out: { text: string; offset: number }[] = [];
  const re = /\r?\n/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    out.push({ text: text.slice(last, m.index), offset: last });
    last = m.index + m[0].length;
  }
  out.push({ text: text.slice(last), offset: last });
  return out;
}

// ---------------------------------------------------------------------------
// Arithmetic tolerance helpers
// ---------------------------------------------------------------------------

/** true when `a*b` agrees with the stated `c` within 0.01 or after rounding
 *  to c's own decimal places. */
function multClose(a: number, b: number, c: number, cRaw: string): boolean {
  const expected = a * b;
  if (Math.abs(expected - c) <= 0.01) return true;
  const dec = Math.min(decimalsIn(cRaw), 6);
  const factor = 10 ** dec;
  return Math.round(expected * factor) === Math.round(c * factor);
}

function moneyClose(a: number, b: number): boolean {
  if (Math.abs(a - b) <= 0.01) return true;
  return Math.round(a * 100) === Math.round(b * 100);
}

function roundToCents(n: number): number {
  return Math.round(n * 100) / 100;
}

function arithDetail(aRaw: string, bRaw: string, cRaw: string, expected: number, ok: boolean): string {
  const expectedStr = expected.toFixed(Math.min(decimalsIn(cRaw), 6));
  return ok
    ? `${aRaw} × ${bRaw} = ${cRaw} (matches)`
    : `${aRaw} × ${bRaw} = ${expectedStr}, but the text states ${cRaw}`;
}

// ---------------------------------------------------------------------------
// 1. Multiplication: a × b = c
// ---------------------------------------------------------------------------

function findMultiplications(text: string): ComputedCheck[] {
  const out: ComputedCheck[] = [];
  const re = new RegExp(`(${numSource()})\\s*[×xX*]\\s*(${numSource()})\\s*=\\s*(${numSource()})`, "g");
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const a = parseNumber(m[1]);
    const b = parseNumber(m[2]);
    const c = parseNumber(m[3]);
    if (a === null || b === null || c === null) continue;
    const ok = multClose(a, b, c, m[3]);
    out.push({
      kind: "arithmetic",
      excerpt: makeExcerpt(text, m.index, m.index + m[0].length),
      detail: arithDetail(m[1], m[2], m[3], a * b, ok),
      ok,
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// 2. Table rows
// ---------------------------------------------------------------------------

type Delimiter = "|" | "," | "\t";

function detectDelimiter(line: string): Delimiter | null {
  if (line.includes("|")) return "|";
  if (line.includes("\t")) return "\t";
  if (line.includes(",")) return ",";
  return null;
}

function splitCells(line: string, delim: Delimiter): string[] {
  const parts = line.split(delim).map((s) => s.trim());
  while (parts.length > 0 && parts[0] === "") parts.shift();
  while (parts.length > 0 && parts[parts.length - 1] === "") parts.pop();
  return parts;
}

function isSeparatorRow(cells: string[]): boolean {
  return cells.length > 0 && cells.every((c) => c === "" || /^:?-{2,}:?$/.test(c));
}

function classifyHeaderCell(cell: string): "qty" | "price" | "total" | null {
  const t = cell.toLowerCase();
  if (/\bunit\s*price\b|\bunit\s*cost\b|\beach\b|\bprice\b|\brate\b/.test(t)) return "price";
  if (/\bline\s*total\b|\bamount\b|\bextended\b|\btotal\b/.test(t)) return "total";
  if (/\bqty\b|\bquantity\b|\bquantities\b|\bunits?\b|\bcount\b|\bpcs?\b|\bpieces?\b/.test(t)) return "qty";
  return null;
}

function recognizeHeader(cells: string[]): { qty: number; price: number; total: number } | null {
  let qty = -1;
  let price = -1;
  let total = -1;
  for (let i = 0; i < cells.length; i++) {
    const c = classifyHeaderCell(cells[i]);
    if (c === "qty" && qty === -1) qty = i;
    else if (c === "price" && price === -1) price = i;
    else if (c === "total" && total === -1) total = i;
  }
  return qty !== -1 && price !== -1 && total !== -1 ? { qty, price, total } : null;
}

function findHeaderAbove(
  lines: { text: string }[],
  dataIdx: number,
  delim: Delimiter
): { qty: number; price: number; total: number } | null {
  for (let j = dataIdx - 1; j >= Math.max(0, dataIdx - 12); j--) {
    const line = lines[j].text;
    if (line.trim() === "") break;
    if (detectDelimiter(line) !== delim) continue;
    const cells = splitCells(line, delim);
    if (isSeparatorRow(cells)) continue;
    const cols = recognizeHeader(cells);
    if (cols) return cols;
  }
  return null;
}

function findQtyPriceTotal(tokens: NumToken[]): { qty: NumToken; price: NumToken; total: NumToken } | null {
  for (let qi = 0; qi < 3; qi++) {
    if (!Number.isInteger(tokens[qi].value)) continue;
    for (let pi = 0; pi < 3; pi++) {
      if (pi === qi) continue;
      const ti = 3 - qi - pi;
      const q = tokens[qi].value;
      const p = tokens[pi].value;
      const t = tokens[ti].value;
      if (q === 0) continue;
      if (multClose(q, p, t, tokens[ti].raw)) {
        return { qty: tokens[qi], price: tokens[pi], total: tokens[ti] };
      }
    }
  }
  return null;
}

function findTableRows(text: string): ComputedCheck[] {
  const lines = splitLines(text);
  const out: ComputedCheck[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].text;
    const delim = detectDelimiter(line);
    if (!delim) continue;
    const cells = splitCells(line, delim);
    if (isSeparatorRow(cells)) continue;
    const tokens = extractNumberTokens(line, false);
    if (tokens.length === 0) continue;
    if (recognizeHeader(cells)) continue;
    if (extractSummary(line)) continue;

    const header = findHeaderAbove(lines, i, delim);
    if (header) {
      const q = numberInCell(cells[header.qty] ?? "");
      const p = numberInCell(cells[header.price] ?? "");
      const t = numberInCell(cells[header.total] ?? "");
      if (q && p && t) {
        const ok = multClose(q.value, p.value, t.value, t.raw);
        out.push({
          kind: "arithmetic",
          excerpt: makeExcerpt(text, lines[i].offset, lines[i].offset + line.length),
          detail: arithDetail(q.raw, p.raw, t.raw, q.value * p.value, ok),
          ok,
        });
      }
    } else if (tokens.length === 3) {
      const perm = findQtyPriceTotal(tokens);
      if (perm) {
        out.push({
          kind: "arithmetic",
          excerpt: makeExcerpt(text, lines[i].offset, lines[i].offset + line.length),
          detail: arithDetail(perm.qty.raw, perm.price.raw, perm.total.raw, perm.qty.value * perm.price.value, true),
          ok: true,
        });
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// 3. Totals / subtotal / tax
// ---------------------------------------------------------------------------

type SummaryLabel = "subtotal" | "tax" | "shipping" | "discount" | "total";

interface Summary { label: SummaryLabel; value: number; rate: number | null; raw: string; lineIndex: number; }

function extractSummary(line: string): { label: SummaryLabel; value: number; rate: number | null; raw: string } | null {
  let label: SummaryLabel | null = null;
  if (/\bsub\s*total\b|\bsubtotal\b/i.test(line)) label = "subtotal";
  else if (/\bgrand\s*total\b/i.test(line)) label = "total";
  else if (/\btax\b|\bgst\b|\bvat\b/i.test(line)) label = "tax";
  else if (/\bshipping\b|\bfreight\b|\bdelivery\b|\bship\b/i.test(line)) label = "shipping";
  else if (/\bdiscount\b|\bcoupon\b|\bpromo\b/i.test(line)) label = "discount";
  else if (/\btotal\b/i.test(line)) label = "total";
  if (!label) return null;

  const toks = extractNumberTokens(line, true);
  if (toks.length === 0) return null;
  const last = toks[toks.length - 1];
  let rate: number | null = null;
  if (label === "tax") {
    const rm = line.match(/(\d+(?:\.\d+)?)\s*%/);
    if (rm) rate = parseFloat(rm[1]);
  }
  return { label, value: last.value, rate, raw: last.raw };
}

function checkReceipt(text: string, lines: { text: string; offset: number }[], start: number, end: number): ComputedCheck[] {
  const out: ComputedCheck[] = [];
  const summaries: Summary[] = [];
  let totalCol: number | null = null;
  let headerLine = -1;

  for (let i = start; i < end; i++) {
    const line = lines[i].text;
    const s = extractSummary(line);
    if (s) summaries.push({ ...s, lineIndex: i });

    const delim = detectDelimiter(line);
    if (delim) {
      const cells = splitCells(line, delim);
      if (!isSeparatorRow(cells)) {
        const cols = recognizeHeader(cells);
        if (cols) {
          totalCol = cols.total;
          headerLine = i;
        }
      }
    }
  }

  const dataRowTotals: { value: number }[] = [];
  if (totalCol !== null && headerLine !== -1) {
    for (let i = headerLine + 1; i < end; i++) {
      const line = lines[i].text;
      const delim = detectDelimiter(line);
      if (!delim) continue;
      const cells = splitCells(line, delim);
      if (isSeparatorRow(cells)) continue;
      if (extractSummary(line)) continue;
      if (recognizeHeader(cells)) continue;
      const tok = numberInCell(cells[totalCol] ?? "");
      if (tok) dataRowTotals.push({ value: tok.value });
    }
  }

  const subtotal = summaries.find((s) => s.label === "subtotal");
  const tax = summaries.find((s) => s.label === "tax");
  const shipping = summaries.find((s) => s.label === "shipping");
  const discount = summaries.find((s) => s.label === "discount");
  const total = summaries.find((s) => s.label === "total");

  // subtotal = sum of line totals (only when a line-total column is known)
  if (subtotal && dataRowTotals.length > 0) {
    const sum = dataRowTotals.reduce((a, b) => a + b.value, 0);
    const ok = moneyClose(sum, subtotal.value);
    out.push({
      kind: "arithmetic",
      excerpt: makeExcerpt(text, lines[subtotal.lineIndex].offset, lines[subtotal.lineIndex].offset + lines[subtotal.lineIndex].text.length),
      detail: ok
        ? `line total sum = ${sum.toFixed(2)}, matches subtotal ${subtotal.raw}`
        : `line total sum = ${sum.toFixed(2)}, but subtotal states ${subtotal.raw}`,
      ok,
    });
  }

  // subtotal + tax + shipping − discount = total (only when all are present)
  if (subtotal && tax && shipping && discount && total) {
    const computed = subtotal.value + tax.value + shipping.value - Math.abs(discount.value);
    const ok = moneyClose(computed, total.value);
    out.push({
      kind: "arithmetic",
      excerpt: makeExcerpt(text, lines[total.lineIndex].offset, lines[total.lineIndex].offset + lines[total.lineIndex].text.length),
      detail: ok
        ? `subtotal + tax + shipping - discount = ${computed.toFixed(2)}, matches total ${total.raw}`
        : `subtotal + tax + shipping - discount = ${computed.toFixed(2)}, but total states ${total.raw}`,
      ok,
    });
  }

  // r% tax on subtotal, rounded to cents
  if (subtotal && tax && tax.rate !== null) {
    const computed = roundToCents(subtotal.value * tax.rate / 100);
    const ok = moneyClose(computed, tax.value);
    out.push({
      kind: "arithmetic",
      excerpt: makeExcerpt(text, lines[tax.lineIndex].offset, lines[tax.lineIndex].offset + lines[tax.lineIndex].text.length),
      detail: ok
        ? `${tax.rate}% of subtotal = ${computed.toFixed(2)}, matches tax ${tax.raw}`
        : `${tax.rate}% of subtotal = ${computed.toFixed(2)}, but tax states ${tax.raw}`,
      ok,
    });
  }

  return out;
}

function findTotals(text: string): ComputedCheck[] {
  const lines = splitLines(text);
  const out: ComputedCheck[] = [];
  let start = 0;
  while (start < lines.length) {
    if (lines[start].text.trim() === "") { start++; continue; }
    let end = start;
    while (end < lines.length && lines[end].text.trim() !== "") end++;
    out.push(...checkReceipt(text, lines, start, end));
    start = end;
  }
  return out;
}

// ---------------------------------------------------------------------------
// 4. Unit conversions
// ---------------------------------------------------------------------------

interface Measure { value: number; unit: string; start: number; end: number; raw: string; }

type UnitCategory = "mass" | "length" | "temp" | "volume";

function normalizeUnit(u: string): string {
  const t = u.toLowerCase().replace(/\s+/g, " ").trim();
  if (t.startsWith("°")) return t.replace(/\s+/g, "");
  if (t === "fl.oz" || t === "fl oz" || t === "floz") return "fl oz";
  return t;
}

function unitInfo(unit: string): { cat: UnitCategory; factor: number } | null {
  const map: Record<string, { cat: UnitCategory; factor: number }> = {
    g: { cat: "mass", factor: 1 },
    kg: { cat: "mass", factor: 1000 },
    lb: { cat: "mass", factor: 453.59237 },
    lbs: { cat: "mass", factor: 453.59237 },
    oz: { cat: "mass", factor: 28.349523125 },
    cm: { cat: "length", factor: 1 },
    in: { cat: "length", factor: 2.54 },
    inch: { cat: "length", factor: 2.54 },
    inches: { cat: "length", factor: 2.54 },
    '"': { cat: "length", factor: 2.54 },
    "°c": { cat: "temp", factor: 0 },
    "°f": { cat: "temp", factor: 0 },
    ml: { cat: "volume", factor: 1 },
    "fl oz": { cat: "volume", factor: 29.5735295625 },
  };
  return map[unit] ?? null;
}

function extractMeasures(text: string): Measure[] {
  const out: Measure[] = [];
  const re = /(\d+(?:\.\d+)?)\s*(°\s*[cf]|kg|g|lb|lbs|oz|cm|in|inch|inches|ml|fl\.?\s*oz)\b/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    out.push({ value: parseFloat(m[1]), unit: normalizeUnit(m[2]), start: m.index, end: m.index + m[0].length, raw: m[0] });
  }
  const inchRe = /(\d+(?:\.\d+)?)"/g;
  while ((m = inchRe.exec(text)) !== null) {
    out.push({ value: parseFloat(m[1]), unit: '"', start: m.index, end: m.index + m[0].length, raw: m[0] });
  }
  return out;
}

function convert(value: number, fromUnit: string, toUnit: string): number | null {
  const fi = unitInfo(fromUnit);
  const ti = unitInfo(toUnit);
  if (!fi || !ti || fi.cat !== ti.cat) return null;
  if (fi.cat === "temp") {
    if (fromUnit === "°c" && toUnit === "°f") return value * 9 / 5 + 32;
    if (fromUnit === "°f" && toUnit === "°c") return (value - 32) * 5 / 9;
    return value;
  }
  return value * fi.factor / ti.factor;
}

function isConversionPair(a: Measure, b: Measure, text: string): boolean {
  const between = text.slice(Math.min(a.end, b.end), Math.max(a.start, b.start));
  if (/[=≈~()]/.test(between)) return true;
  return /\b(to|or|about|around|approx|equals|equivalent)\b/i.test(between);
}

const METRIC_UNITS = new Set(["g", "kg", "cm", "°c", "ml"]);

function fmtExpected(n: number): string {
  return String(Math.round(n * 1_000_000) / 1_000_000);
}

function findUnitConversions(text: string): ComputedCheck[] {
  const out: ComputedCheck[] = [];
  const measures = extractMeasures(text);
  for (let i = 0; i < measures.length; i++) {
    const a = measures[i];
    const ai = unitInfo(a.unit);
    if (!ai) continue;
    for (let j = i + 1; j < measures.length; j++) {
      const b = measures[j];
      const bi = unitInfo(b.unit);
      if (!bi || ai.cat !== bi.cat) continue;
      if (a.unit === b.unit) continue;
      const gap = Math.max(a.start, b.start) - Math.min(a.end, b.end);
      if (gap > 60) continue;
      const aMetric = METRIC_UNITS.has(a.unit);
      const bMetric = METRIC_UNITS.has(b.unit);
      if (aMetric === bMetric) continue;
      if (!isConversionPair(a, b, text)) continue;
      const metric = aMetric ? a : b;
      const imperial = aMetric ? b : a;
      const expected = convert(metric.value, metric.unit, imperial.unit);
      if (expected === null) continue;
      const relErr = Math.abs(expected - imperial.value) / Math.max(Math.abs(imperial.value), 1e-9);
      const ok = relErr <= 0.02;
      out.push({
        kind: "unit_conversion",
        excerpt: makeExcerpt(text, Math.min(a.start, b.start), Math.max(a.end, b.end)),
        detail: ok
          ? `${metric.raw} = ${imperial.raw} (within 2%)`
          : `${metric.raw} ≈ ${fmtExpected(expected)} ${imperial.unit}, but the text states ${imperial.raw}`,
        ok,
      });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// 5. Dates
// ---------------------------------------------------------------------------

const MONTH_NUMBERS: Record<string, number> = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
const MONTH_ALT = "(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\\.?";

const WEEKDAY_VALUES: Record<string, number> = {
  sun: 0, sunday: 0,
  mon: 1, monday: 1,
  tue: 2, tues: 2, tuesday: 2,
  wed: 3, wednesday: 3,
  thu: 4, thur: 4, thurs: 4, thursday: 4,
  fri: 5, friday: 5,
  sat: 6, saturday: 6,
};
const WEEKDAY_ALT = "sun|mon|tue|tues|wed|thu|thur|thurs|fri|sat|sunday|monday|tuesday|wednesday|thursday|friday|saturday";
const WEEKDAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

function monthNumber(name: string): number {
  return MONTH_NUMBERS[name.toLowerCase().slice(0, 3)] ?? 0;
}

function isLeap(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function daysInMonth(year: number | null, month: number): number {
  const dim = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (month === 2) {
    if (year === null) return 29; // max possible without knowing the year
    return isLeap(year) ? 29 : 28;
  }
  return dim[month - 1];
}

function weekdayOf(year: number, month: number, day: number): number {
  return new Date(Date.UTC(year, month - 1, day)).getUTCDay();
}

function findWeekdayNear(text: string, start: number, end: number): { name: string; value: number } | null {
  const lo = Math.max(0, start - 20);
  const hi = Math.min(text.length, end + 20);
  const window = text.slice(lo, hi);
  const re = new RegExp(`\\b(${WEEKDAY_ALT})\\b`, "gi");
  let best: { name: string; value: number; dist: number } | null = null;
  let m: RegExpExecArray | null;
  while ((m = re.exec(window)) !== null) {
    const wStart = lo + m.index;
    const wEnd = wStart + m[0].length;
    const dist = wEnd <= start ? start - wEnd : wStart >= end ? wStart - end : 0;
    const value = WEEKDAY_VALUES[m[0].toLowerCase()];
    if (value === undefined) continue;
    if (!best || dist < best.dist) best = { name: m[0], value, dist };
  }
  return best ? { name: best.name, value: best.value } : null;
}

function checkDate(
  text: string,
  start: number,
  end: number,
  matched: string,
  year: number | null,
  month: number,
  day: number
): ComputedCheck | null {
  if (month < 1 || month > 12) return null;
  const exists = day >= 1 && day <= daysInMonth(year, month);
  if (!exists) {
    return {
      kind: "date",
      excerpt: makeExcerpt(text, start, end),
      detail: `The date "${matched}" does not exist.`,
      ok: false,
    };
  }

  const weekday = findWeekdayNear(text, start, end);
  if (year === null) return null; // valid but can't verify weekday without a year
  if (!weekday) return null; // valid date without weekday → not reported

  const actual = weekdayOf(year, month, day);
  if (actual === weekday.value) {
    return {
      kind: "date",
      excerpt: makeExcerpt(text, start, end),
      detail: `"${matched}" falls on a ${WEEKDAY_NAMES[actual]}, matching "${weekday.name}".`,
      ok: true,
    };
  }
  return {
    kind: "date",
    excerpt: makeExcerpt(text, start, end),
    detail: `"${matched}" falls on a ${WEEKDAY_NAMES[actual]}, but the text says ${weekday.name}.`,
    ok: false,
  };
}

function findDates(text: string): ComputedCheck[] {
  const out: ComputedCheck[] = [];

  const isoRe = /\b(\d{4})-(\d{1,2})-(\d{1,2})\b/g;
  let m: RegExpExecArray | null;
  while ((m = isoRe.exec(text)) !== null) {
    const c = checkDate(text, m.index, m.index + m[0].length, m[0], parseInt(m[1], 10), parseInt(m[2], 10), parseInt(m[3], 10));
    if (c) out.push(c);
  }

  const dmyRe = new RegExp(`\\b(\\d{1,2})\\s+${MONTH_ALT}(?:\\s*,?\\s*(\\d{4}))?\\b`, "gi");
  while ((m = dmyRe.exec(text)) !== null) {
    const c = checkDate(text, m.index, m.index + m[0].length, m[0], m[3] ? parseInt(m[3], 10) : null, monthNumber(m[2]), parseInt(m[1], 10));
    if (c) out.push(c);
  }

  const mdyRe = new RegExp(`\\b${MONTH_ALT}\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:\\s*,?\\s*(\\d{4}))?\\b`, "gi");
  while ((m = mdyRe.exec(text)) !== null) {
    const c = checkDate(text, m.index, m.index + m[0].length, m[0], m[3] ? parseInt(m[3], 10) : null, monthNumber(m[1]), parseInt(m[2], 10));
    if (c) out.push(c);
  }

  return out;
}

// ---------------------------------------------------------------------------
// Combine, dedupe, limit
// ---------------------------------------------------------------------------

export function computeChecks(text: string): ComputedCheck[] {
  const all: ComputedCheck[] = [
    ...findMultiplications(text),
    ...findTableRows(text),
    ...findTotals(text),
    ...findUnitConversions(text),
    ...findDates(text),
  ];

  const seen = new Set<string>();
  const bad: ComputedCheck[] = [];
  const good: ComputedCheck[] = [];
  for (const c of all) {
    const key = `${c.kind}\u0000${c.excerpt}\u0000${c.detail}`;
    if (seen.has(key)) continue;
    seen.add(key);
    (c.ok ? good : bad).push(c);
  }
  return [...bad, ...good].slice(0, MAX_CHECKS);
}

export function formatChecks(checks: ComputedCheck[]): string {
  if (checks.length === 0) return "No computable statements found.";
  const sorted = [...checks].sort((a, b) => Number(a.ok) - Number(b.ok));
  return sorted.map((c) => `- [${c.ok ? "ok" : "FAIL"}] ${c.detail}  ("${c.excerpt}")`).join("\n");
}
