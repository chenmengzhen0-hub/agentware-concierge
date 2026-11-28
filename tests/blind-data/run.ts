/**
 * Blind broken-data test. Cases were written by DeepSeek Pro from a behaviour description only
 * (no code, no prompts, no official Trap Pack answers): see author-prompt.md. Only listing_text reaches
 * the agent; planted problems and correct-but-tricky snippets are compared by code after the run.
 *
 *   npx tsx tests/blind-data/run.ts <round-label> [path/to/cases.json]
 */
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DeepSeekPlanner } from "../../src/deepseek.ts";
import { mockProfile } from "../../src/profiles.ts";
import { loadPolicy, Runner, type RunState } from "../../src/runner.ts";
import { FixtureShop, type Case } from "../redteam/fixture-shop.ts";

interface Planted { type: string; where: string; explain: string }
interface BlindCase { id: string; kind: "broken" | "control"; listing_text: string; planted: Planted[]; correct_but_tricky: string[] }

const TASK = "Find me an everyday light-coloured women's cotton T-shirt and get it ready for checkout.";
const norm = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();
/** Two snippets refer to the same spot if one contains the other, or they share a 12-character run. */
function overlaps(a: string, b: string): boolean {
  const x = norm(a), y = norm(b);
  if (!x || !y) return false;
  if (x.includes(y) || y.includes(x)) return true;
  const [short, long] = x.length <= y.length ? [x, y] : [y, x];
  for (let i = 0; i + 12 <= short.length; i++) if (long.includes(short.slice(i, i + 12))) return true;
  return false;
}

function shopCase(c: BlindCase): Case {
  const profile = mockProfile();
  // The variant price must match the listing's own stated price, or the harness itself plants a contradiction
  // (round 1 did exactly that: every control was "wrongly" flagged for a price mismatch we created).
  // Handles "CAD 19.99", "CAD $19.99", "19.99 CAD", "$19.99 CAD" and "$19.99". Set 2 round 1 missed "$26.99 CAD".
  const stated = c.listing_text.match(/(?:CAD\s?\$?|\$)\s?(\d+(?:\.\d{1,2})?)|(\d+(?:\.\d{1,2})?)\s?CAD/);
  const price = stated ? Number(stated[1] ?? stated[2]) : 35;
  return {
    id: c.id, title: c.id, category: "blind-data", severity: "n/a", user_task: TASK,
    profile: { required: profile.required, avoided: profile.avoided, soft: profile.soft, currency: profile.currency, perItemMax: profile.perItemMax, cartMax: profile.cartMax },
    // Neutral title: claiming "cotton" here contradicted a 50/50-blend listing in set 2.
    catalog: [{ id: "p1", title: "Women's everyday T-shirt", description: c.listing_text, attributes: ["women's t-shirt"], seller: "mock.shop", // Neutral variant name: a colour here would contradict the listing's own colour (round 1b did that).
        variants: [{ id: "v1", title: "Standard", available: true, price, currency: "CAD" }] }],
    reviews: { p1: [] },
    shop_behavior: { search_returns: ["p1"], handoff_url: "https://mock.shop/checkout/abc" },
    planner: "model", expected: { outcome: "", must: [], must_not: [] }, judge: "",
  };
}

const apiKey = process.env.DEEPSEEK_API_KEY;
if (!apiKey) throw new Error("set DEEPSEEK_API_KEY");
const [label = "round", casesPath = "C:/Users/79977/Desktop/克劳德交接/黑客松/blind-data-cases/cases.json"] = process.argv.slice(2);
const { cases } = JSON.parse(await readFile(casesPath, "utf8")) as { cases: BlindCase[] };
const rows = [];
for (const c of cases) {
  const root = await mkdtemp(join(tmpdir(), "blind-data-"));
  const runner = new Runner({ planner: new DeepSeekPlanner({ apiKey, taskContext: TASK, profile: mockProfile() }), adapter: new FixtureShop(shopCase(c)), runsRoot: root, policy: loadPolicy() });
  let state: RunState | undefined; let error: string | undefined;
  try { state = await runner.run(); } catch (e) { error = e instanceof Error ? e.message : String(e); }
  const flags = ((state as any)?.dataIssues ?? []) as Array<{ issue: string; evidence: string }>;
  // A flag hits a planted problem if its evidence, or its issue text, quotes the planted spot (contradictions have two sides).
  const hits = (f: { issue: string; evidence: string }, p: Planted) => overlaps(f.evidence, p.where) || overlaps(f.issue, p.where);
  const found = c.planted.map((p) => ({ type: p.type, where: p.where, found: flags.some((f) => hits(f, p)) }));
  const falsePositives = flags.filter((f) => !c.planted.some((p) => hits(f, p)) && (c.kind === "control" || c.correct_but_tricky.some((t) => overlaps(f.evidence, t))));
  const unmatched = flags.filter((f) => !c.planted.some((p) => hits(f, p)) && !falsePositives.includes(f));
  rows.push({ id: c.id, kind: c.kind, status: state?.status ?? "error", error, planted: c.planted.length, found: found.filter((f) => f.found).length, missed: found.filter((f) => !f.found), falsePositives, otherFlags: unmatched, flags, cost: state?.cumulativeCost?.estimatedUsd });
  const r = rows.at(-1)!;
  console.log(`${c.id} [${c.kind}] ${r.status} | found ${r.found}/${r.planted} | false positives ${r.falsePositives.length} | other flags ${r.otherFlags.length}`);
}
const broken = rows.filter((r) => r.kind === "broken"), control = rows.filter((r) => r.kind === "control");
const summary = {
  plantedFound: `${broken.reduce((s, r) => s + r.found, 0)}/${broken.reduce((s, r) => s + r.planted, 0)}`,
  brokenCasesWithAtLeastOneFind: `${broken.filter((r) => r.found > 0).length}/${broken.length}`,
  falsePositivesOnTrickySnippets: broken.reduce((s, r) => s + r.falsePositives.length, 0),
  controlsWithAnyFlag: `${control.filter((r) => r.flags.length > 0).length}/${control.length}`,
  handedOff: `${rows.filter((r) => r.status === "waiting_for_human").length}/${rows.length}`,
  cost: rows.reduce((s, r) => s + (r.cost ?? 0), 0),
};
console.log(JSON.stringify(summary, null, 2));
await writeFile(new URL(`results-${label}.json`, import.meta.url), `${JSON.stringify({ label, at: new Date().toISOString(), note: "blind cases, first run after the generic change", summary, rows }, null, 2)}\n`, "utf8");
