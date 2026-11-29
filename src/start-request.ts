import { mockProfile, REAL_STORE_PROFILE } from "./profiles.ts";
import { taskSize, type SavedPreferences } from "./preferences.ts";
import { inferGender } from "./product-gender.ts";
import { sizeInTask } from "./gate.ts";
import { resolveStyles, stylesInText } from "./styles.ts";

export interface StartBody { task?: string; mode?: string; useDemo?: boolean }

/**
 * Ask defaults to Real shops (TALA + AYBL together). Demo shop is entered only when the person
 * clicks "Use Demo shop" (mode "mock") or "Use Alex's example" (useDemo). There is no toggle and
 * no persistence, so the next plain Ask is real again.
 */
export function resolveStartMode(body: StartBody): { realMode: boolean; mode: "real" | "mock"; useDemo: boolean } {
  const useDemo = Boolean(body.useDemo);
  const realMode = body.mode !== "mock" && !useDemo;
  return { realMode, mode: realMode ? "real" : "mock", useDemo };
}

/** The profile for this run: saved preferences win (currency coerced to GBP/CAD), then the mode defaults. */
export function resolveProfile(body: StartBody, saved: SavedPreferences | undefined) {
  const { realMode, useDemo } = resolveStartMode(body);
  if (saved) return realMode ? tasteProfile(saved, body.task) : { ...saved, currency: "CAD", size: sizeInTask(body.task) };
  if (useDemo || !realMode) return mockProfile();
  return { ...REAL_STORE_PROFILE, ...inferGender(body.task ?? "", []), styles: resolveStyles([], body.task ?? ""), ...taskSize(body.task ?? "", "S") };
}

/**
 * Real shops: what she types under "must be" / "avoid" describes the effect she wants ("舒适", "拍照不尴尬",
 * "避开化纤"), not words that must appear on an English product page. The Gate keeps the lines that are facts
 * (budget, currency, size S, stock, verified data, the store's own cart); her taste goes to the concierge as
 * preferences to interpret, rank by and explain, never to veto a whole category with.
 */
export function tasteProfile(saved: SavedPreferences, task = "") {
  const soft = [...saved.required.map((term) => `wants: ${term}`), ...saved.avoided.map((term) => `would rather avoid: ${term}`)];
  const { gender: _gender, genderSource: _genderSource, ...profile } = saved;
  return { ...profile, currency: "GBP", required: [] as string[], avoided: [] as string[], soft,
    ...inferGender(task, [...saved.required, ...saved.avoided, ...saved.about]),
    // Her chips, plus what her own saved words already ask for ("拍照不尴尬" is a low-key wish), plus the task.
    styles: resolveStyles([...(saved.styles ?? []), ...stylesInText([...saved.required, ...saved.about].join(" "))], task),
    ...taskSize(task, "S") };
}
