export interface StepCost { modelTokens: number; upstreamApiCalls: number; estimatedUsd: number }
export class CostTracker {
  private total: StepCost;
  constructor(initial: StepCost = { modelTokens: 0, upstreamApiCalls: 0, estimatedUsd: 0 }) { this.total = { ...initial }; }
  add(cost: StepCost): StepCost {
    this.total = { modelTokens: this.total.modelTokens + cost.modelTokens, upstreamApiCalls: this.total.upstreamApiCalls + cost.upstreamApiCalls, estimatedUsd: Number((this.total.estimatedUsd + cost.estimatedUsd).toFixed(10)) };
    return this.snapshot();
  }
  snapshot(): StepCost { return { ...this.total }; }
}

