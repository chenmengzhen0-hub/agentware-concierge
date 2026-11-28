import type { PlannerProfile } from "./deepseek.ts";
import { loadProfile } from "./runner.ts";

/** Alex on the real UK stores (GBP). One definition shared by the Gate and the model prompt. */
export const REAL_STORE_PROFILE: PlannerProfile = {
  required: ["legging", "high-rise", "squat-proof"], avoided: ["final sale", "men's"], soft: ["light colour"],
  about: ["Autumn static drives me mad", "I never hand-wash anything", "Sensitive skin; scratchy labels bother me", "I mostly do pilates and walk to work"],
  currency: "GBP", perItemMax: 45, cartMax: 100,
};

/** Alex on mock.shop, read from fixtures/demo-user.json so the Gate and the prompt cannot drift apart. */
export function mockProfile(): PlannerProfile {
  return { ...loadProfile(), soft: ["light colour", "small logo", "soft and easy to wash"] };
}
