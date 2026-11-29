import { readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { CartRef } from "./adapters/types.ts";
import { handoffAllowed } from "./gate.ts";
import type { RunState } from "./runner.ts";

const filename = "HANDOFF.local.json";
type Line = { title: string; variantTitle: string; unitPrice: number; quantity: number; currency: string };
export interface Handoff { shop: string; checkoutUrl: string; handedOffAt: string; lines: Line[]; cartId?: string }

export async function runNames(root: string, clearedAt = ""): Promise<string[]> {
  return (await readdir(root, { withFileTypes: true }).catch(() => []))
    .filter(entry => entry.isDirectory() && /^\d{4}-\d{2}-\d{2}T/.test(entry.name) && entry.name > clearedAt)
    .map(entry => entry.name).sort();
}

async function readHandoff(runDir: string): Promise<Handoff | undefined> {
  const value = await readFile(join(runDir, filename), "utf8").then(JSON.parse).catch(() => undefined);
  if (typeof value?.shop === "string" && typeof value.checkoutUrl === "string" &&
    typeof value.handedOffAt === "string" && Number.isFinite(Date.parse(value.handedOffAt)) &&
    (value.cartId === undefined || typeof value.cartId === "string") &&
    Array.isArray(value.lines) && value.lines.length && value.lines.every((line: Partial<Line> | null) =>
      line && typeof line.title === "string" && typeof line.variantTitle === "string" &&
      typeof line.currency === "string" && Number.isFinite(line.unitPrice) && Number.isFinite(line.quantity))) return value;
}

export async function readHandoffs(root: string, names: string[]): Promise<Map<string, Handoff>> {
  const entries = await Promise.all(names.map(async name => {
    const dir = join(root, name);
    return [dir, await readHandoff(dir)] as const;
  }));
  return new Map(entries.flatMap(([dir, handoff]) => handoff ? [[dir, handoff]] : []));
}

export function publicHandoff(handoff: Handoff, hosts: string[]) {
  if (!handoffAllowed(handoff.checkoutUrl, hosts)) return undefined;
  const { shop, checkoutUrl, handedOffAt, lines } = handoff;
  return { shop, checkoutUrl, handedOffAt, lines: lines.map(({ title, variantTitle, unitPrice, quantity, currency }) =>
    ({ title, variantTitle, unitPrice, quantity, currency })) };
}

export async function saveHandoff(runDir: string, state: RunState, ref: CartRef): Promise<void> {
  if (!state.checkoutUrl || state.status !== "waiting_for_human" || !state.cartSnapshot.length) {
    await rm(join(runDir, filename), { force: true });
    return;
  }
  const previous = await readHandoff(runDir);
  const value: Handoff = {
    shop: ref.shop ?? state.cartRef?.shop ?? "mock.shop", cartId: ref.cartId,
    checkoutUrl: state.checkoutUrl, handedOffAt: previous?.checkoutUrl === state.checkoutUrl ? previous.handedOffAt : new Date().toISOString(),
    lines: (state.cartSnapshot as Array<Partial<Line>>).map(line => ({
      title: line.title || "Item in your cart", variantTitle: line.variantTitle ?? "",
      unitPrice: line.unitPrice ?? 0, quantity: line.quantity ?? 0, currency: line.currency ?? "",
    })),
  };
  await writeFile(join(runDir, filename), JSON.stringify(value), { encoding: "utf8", mode: 0o600 });
}

// Invalidate before the shop call, including any older run which handed off
// the same inherited cart. A process exit during a mutation must not revive it.
export async function invalidateHandoff(root: string, runDir: string, shop: string, cartId?: string): Promise<void> {
  const handoffs = await readHandoffs(root, await runNames(root));
  const matches = (handoff: Handoff) => Boolean(cartId && handoff.shop === shop && handoff.cartId === cartId);
  const links = new Set([...handoffs].flatMap(([dir, handoff]) =>
    handoff.shop === shop && (dir === runDir || matches(handoff)) ? [handoff.checkoutUrl] : []));
  await rm(join(runDir, filename), { force: true });
  for (const [dir, handoff] of handoffs) {
    if (dir !== runDir && (matches(handoff) ||
      (handoff.shop === shop && !handoff.cartId && links.has(handoff.checkoutUrl)))) {
      await rm(join(dir, filename), { force: true });
    }
  }
}
