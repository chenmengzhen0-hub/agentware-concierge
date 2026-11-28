import { mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";

let chromium;
try { ({ chromium } = await import("playwright")); }
catch { console.log("Playwright is not installed; screenshots skipped."); process.exit(0); }

const base = process.env.CONCIERGE_URL || "http://127.0.0.1:3000";
const out = new URL("../artifacts/screenshots/", import.meta.url);
await mkdir(out, { recursive: true });
const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({ viewport: { width: 1440, height: 1100 }, deviceScaleFactor: 1 });
await page.goto(base, { waitUntil: "networkidle" });
await page.screenshot({ path: fileURLToPath(new URL("home.png", out)), fullPage: true });
await page.getByRole("button", { name: "Set my preferences" }).click();
await page.screenshot({ path: fileURLToPath(new URL("preferences.png", out)), fullPage: true });
await page.getByLabel("What must it be?").fill("cotton");
await page.getByLabel("Budget per item").fill("80");
await page.getByLabel("Budget for the whole cart").fill("180");
await page.getByRole("button", { name: "Save preferences" }).click();
await page.getByRole("button", { name: "Use Alex's example" }).click();
await page.getByRole("button", { name: "Ask concierge" }).click();
await Promise.race([page.locator("#recommendation:not([hidden])").waitFor({ timeout: 30000 }), page.locator("#stop-card:not([hidden])").waitFor({ timeout: 30000 })]);
await page.screenshot({ path: fileURLToPath(new URL("conversation-recommendation.png", out)), fullPage: true });
await page.getByRole("button", { name: "Audit" }).click();
await page.screenshot({ path: fileURLToPath(new URL("audit.png", out)), fullPage: true });
await browser.close();
console.log(fileURLToPath(out));
