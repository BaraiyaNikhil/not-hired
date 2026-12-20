import "server-only";

import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import {
  generateText,
  Output,
  streamText,
  toUIMessageStream,
  type InferUIMessageChunk,
  type ModelMessage,
  type UIMessage,
  type UIMessageStreamWriter,
} from "ai";
import type { z } from "zod";
import type { AiModelCandidate, AiTaskType } from "@/types/ai";

/**
 * Available free OpenRouter models for conversational mentoring,
 * ordered by capability, context window, and reliability.
 */
export const OPENROUTER_FREE_MODELS = [
  "z-ai/glm-5.3:free",
  "nvidia/nemotron-3.5-super-vl:free",
  "nvidia/nemotron-3.5-lightning:free",
  "google/gemma-4-31b-it:free",
  "google/gemma-4-26b-a4b-it:free",
  "nvidia/nemotron-3-ultra-550b-a55b:free",
  "prime-intellect/intellect-4:free",
  "openrouter/free",
] as const;

/**
 * Free OpenRouter models that support JSON / structured output parameters
 * (`response_format` / `structured_outputs`), used for AI insights generation.
 */
export const OPENROUTER_STRUCTURED_FREE_MODELS = [
  "nvidia/nemotron-3.5-super-vl:free",
  "z-ai/glm-5.3:free",
  "prime-intellect/intellect-4:free",
  "google/gemma-4-31b-it:free",
  "google/gemma-4-26b-a4b-it:free",
  "openrouter/free",
] as const;

export const NVIDIA_BASE_URL = "https://integrate.api.nvidia.com/v1";
export const NVIDIA_BACKUP_MODEL = "minimaxai/minimax-m3.1-flash";

const OPENROUTER_FALLBACK_BATCH_SIZE = 3;

const LIFECYCLE_ONLY_CHUNKS = new Set(["start", "start-step", "finish-step", "finish"]);

function buildOrderedModels(baseModels: readonly string[], envOverride?: string): string[] {
  const seen = new Set<string>();
  const ordered: string[] = [];

  for (const candidate of [envOverride, ...baseModels]) {
    const trimmed = candidate?.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      ordered.push(trimmed);
    }
  }

  return ordered;
}

function buildOpenRouterCandidates(task: AiTaskType): AiModelCandidate[] {
  const apiKey = process.env.OPENROUTER_API_KEY?.trim();
  if (!apiKey) {
    return [];
  }

  const openrouter = createOpenRouter({ apiKey });
  const baseModels =
    task === "structured" ? OPENROUTER_STRUCTURED_FREE_MODELS : OPENROUTER_FREE_MODELS;
  const ordered = buildOrderedModels(baseModels, process.env.OPENROUTER_MODEL);

  const candidates: AiModelCandidate[] = [];
  const primaryId = ordered[0];
  const primaryFallbacks = ordered.slice(1, 1 + OPENROUTER_FALLBACK_BATCH_SIZE);

  candidates.push({
    id: primaryId,
    provider: "openrouter",
    model: openrouter(
      primaryId,
      primaryFallbacks.length > 0 ? { models: primaryFallbacks } : undefined
    ),
    supportsStructuredOutput: true,
  });

  // Expose remaining models beyond OpenRouter's per-request fallback batch so
  // every model in the list can still be attempted if the primary batch fails.
  const remaining = ordered.slice(1 + OPENROUTER_FALLBACK_BATCH_SIZE);
  for (const modelId of remaining) {
    candidates.push({
      id: modelId,
      provider: "openrouter",
      model: openrouter(modelId),
      supportsStructuredOutput: true,
    });
  }

  return candidates;
}

function buildNvidiaBackupCandidate(): AiModelCandidate | null {
  const apiKey = process.env.NVIDIA_API_KEY?.trim();
  if (!apiKey) {
    return null;
  }

  const nvidia = createOpenRouter({
    baseURL: NVIDIA_BASE_URL,
    apiKey,
    compatibility: "compatible",
  });
  const modelId = process.env.NVIDIA_MODEL?.trim() || NVIDIA_BACKUP_MODEL;

  return {
    id: modelId,
    provider: "nvidia",
    model: nvidia(modelId),
    // Third-party OpenAI-compatible endpoints like NVIDIA NIM may reject
    // strict json_schema response_format payloads on some hosted models.
    supportsStructuredOutput: false,
  };
}

/**
 * Returns ordered AI model candidates: OpenRouter free models first,
 * followed by the NVIDIA NIM backup endpoint when `NVIDIA_API_KEY` is set.
 */
export function getAiModelCandidates(task: AiTaskType): AiModelCandidate[] {
  const candidates = buildOpenRouterCandidates(task);
  const nvidiaBackup = buildNvidiaBackupCandidate();

  if (nvidiaBackup) {
    candidates.push(nvidiaBackup);
  }

  return candidates;
}

function extractJsonObject(rawText: string): unknown {
  const trimmed = rawText.trim();
  const withoutFences = trimmed
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "")
    .trim();

  try {
    return JSON.parse(withoutFences);
  } catch {
    const start = withoutFences.indexOf("{");
    const end = withoutFences.lastIndexOf("}");
    if (start !== -1 && end > start) {
      return JSON.parse(withoutFences.slice(start, end + 1));
    }
    throw new Error("Model response did not contain valid JSON");
  }
}

/**
 * Generates a schema-validated object using the configured OpenRouter free models
 * and falls back to the NVIDIA backup endpoint on failure.
 */
export async function generateStructuredWithFallback<T>(options: {
  system: string;
  prompt: string;
  schema: z.ZodType<T>;
}): Promise<T> {
  const candidates = getAiModelCandidates("structured");
  if (candidates.length === 0) {
    throw new Error("No AI provider API keys configured (OPENROUTER_API_KEY or NVIDIA_API_KEY).");
  }

  let lastError: unknown;

  for (const candidate of candidates) {
    try {
      if (candidate.supportsStructuredOutput) {
        try {
          const { output } = await generateText({
            model: candidate.model,
            system: options.system,
            prompt: options.prompt,
            output: Output.object<T>({ schema: options.schema }),
          });
          return output;
        } catch (structuredErr) {
          console.warn(
            `[AI] Structured output failed on ${candidate.provider}:${candidate.id}, retrying plain JSON:`,
            structuredErr
          );
        }
      }

      const { text } = await generateText({
        model: candidate.model,
        system: options.system,
        prompt: options.prompt,
      });

      return options.schema.parse(extractJsonObject(text));
    } catch (error) {
      lastError = error;
      console.warn(`[AI] Candidate ${candidate.provider}:${candidate.id} failed:`, error);
    }
  }

  throw lastError instanceof Error ? lastError : new Error("All AI providers failed.");
}

/**
 * Streams UI message chunks for the mentor chat using OpenRouter free models
 * and falls back to the NVIDIA backup endpoint if a stream fails before content begins.
 */
export async function streamMentorWithFallback(options: {
  system: string;
  messages: ModelMessage[];
  writer: UIMessageStreamWriter<UIMessage>;
}): Promise<void> {
  const candidates = getAiModelCandidates("chat");
  if (candidates.length === 0) {
    throw new Error("No AI provider API keys configured (OPENROUTER_API_KEY or NVIDIA_API_KEY).");
  }

  let lastError: unknown;

  for (const candidate of candidates) {
    let streamError: unknown;
    const result = streamText({
      model: candidate.model,
      system: options.system,
      messages: options.messages,
    });

    const uiStream = toUIMessageStream({
      stream: result.stream,
      sendReasoning: false,
      onError: (err) => {
        streamError = err;
        return err instanceof Error ? err.message : "An error occurred.";
      },
    });

    const reader = uiStream.getReader();
    const pendingChunks: InferUIMessageChunk<UIMessage>[] = [];
    let hasEmittedContent = false;
    let shouldRetry = false;

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }

        if (value.type === "error") {
          if (!hasEmittedContent) {
            lastError = streamError ?? new Error(value.errorText);
            shouldRetry = true;
            break;
          }
          options.writer.write(value);
          continue;
        }

        if (value.type === "abort") {
          for (const pending of pendingChunks) {
            options.writer.write(pending);
          }
          options.writer.write(value);
          return;
        }

        if (LIFECYCLE_ONLY_CHUNKS.has(value.type)) {
          if (!hasEmittedContent) {
            pendingChunks.push(value);
          } else {
            options.writer.write(value);
          }
          continue;
        }

        if (!hasEmittedContent) {
          hasEmittedContent = true;
          for (const pending of pendingChunks) {
            options.writer.write(pending);
          }
          pendingChunks.length = 0;
        }

        options.writer.write(value);
      }

      if (hasEmittedContent) {
        return;
      }

      if (!shouldRetry) {
        lastError = new Error(
          `Model ${candidate.provider}:${candidate.id} returned an empty stream.`
        );
      }
      console.warn(`[AI] Falling back from ${candidate.provider}:${candidate.id}:`, lastError);
    } catch (error) {
      if (hasEmittedContent) {
        throw error;
      }
      lastError = error;
      console.warn(`[AI] Candidate ${candidate.provider}:${candidate.id} stream threw:`, error);
    } finally {
      if (!hasEmittedContent) {
        await reader.cancel().catch(() => {});
      }
      reader.releaseLock();
    }
  }

  throw lastError instanceof Error ? lastError : new Error("All AI providers failed.");
}
