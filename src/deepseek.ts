import { ModelPlanner, type ModelPlannerOptions, type PlannerProfile } from "./model-planner.ts";

type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;

/** DeepSeek OpenAI-compatible preset: the legacy planner entry point, kept so existing callers keep working. */
export class DeepSeekPlanner extends ModelPlanner {
  constructor(options: { apiKey: string; fetcher?: Fetcher; model?: string; domain?: string; taskContext?: string; realMode?: boolean; profile?: PlannerProfile }) {
    const base: ModelPlannerOptions = {
      protocol: "openai",
      baseUrl: "https://api.deepseek.com",
      model: options.model ?? "deepseek-flash",
      apiKey: options.apiKey,
      fetcher: options.fetcher,
      domain: options.domain,
      taskContext: options.taskContext,
      realMode: options.realMode,
      profile: options.profile,
      extraBody: { thinking: { type: "disabled" } },
    };
    super(base);
  }
}

export * from "./model-planner.ts";
