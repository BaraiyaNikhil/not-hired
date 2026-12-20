import type { LanguageModel } from "ai";

export type AiTaskType = "chat" | "structured";

export type AiProviderName = "openrouter" | "nvidia";

export interface AiModelCandidate {
  id: string;
  provider: AiProviderName;
  model: LanguageModel;
  supportsStructuredOutput: boolean;
}
