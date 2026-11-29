import type { PlannerProfile } from "./deepseek.ts";
import { loadProfile, type Profile } from "./runner.ts";
import demoUser from "../fixtures/demo-user.json" with { type: "json" };

export const ALEX_TASK = demoUser.task;
export const ALEX_RULE_INPUT = { query: "shirt", catalogOrder: true };
export const DEMO_TASK_PROFILE: Profile = { required: [], avoided: ["final sale"], perItemMax: 100, cartMax: 180, currency: "CAD" };

/** Defaults for an ordinary real-store task. Alex's demo preferences are deliberately separate. */
export const REAL_STORE_PROFILE: PlannerProfile = {
  required: [], avoided: ["final sale"], soft: [], about: [],
  currency: "GBP", perItemMax: 60, cartMax: 150,
};

/** Alex on mock.shop, read from fixtures/demo-user.json so the Gate and the prompt cannot drift apart. */
export function mockProfile(): PlannerProfile {
  return { ...loadProfile(), soft: ["light colour", "small logo", "soft and easy to wash"] };
}
