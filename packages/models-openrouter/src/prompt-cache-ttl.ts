import type { Api, Model, Provider } from "@earendil-works/pi-ai";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { openrouterProvider } from "@earendil-works/pi-ai/providers/openrouter";
import {
  isOpenRouterProviderType,
  type ModelGenerationSettings,
  type ModelProviderType,
  type PromptCacheTtl,
} from "@oao/contracts";
import { record } from "./providers/shared.js";

const PINNED_OPENROUTER_ANTHROPIC_IDS = new Set(
  openrouterProvider()
    .getModels()
    .filter((model) => model.api === "anthropic-messages")
    .map((model) => model.id),
);

const PINNED_OPENROUTER_NON_ANTHROPIC_IDS = new Set(
  openrouterProvider()
    .getModels()
    .filter((model) => model.api !== "anthropic-messages")
    .map((model) => model.id),
);

const EXPLICIT_PROMPT_CACHE_OPENAI_IDS = new Set(
  openaiProvider()
    .getModels()
    .filter(
      (model) =>
        model.api === "openai-responses" &&
        model.compat?.supportsExplicitPromptCacheMode === true,
    )
    .map((model) => model.id),
);

/**
 * OpenAI Responses models documented as supporting `prompt_cache_retention: "24h"`.
 * Newer GPT-5.6+ models use `prompt_cache_options.ttl` (`"12h"`) instead.
 */
const OPENAI_24H_PROMPT_CACHE_IDS = new Set([
  "gpt-4.1",
  "gpt-5",
  "gpt-5.1",
  "gpt-5.2",
  "gpt-5.4",
  "gpt-5.5",
  "gpt-5.5-pro",
]);

export function isOpenRouterPresetCatalogId(catalogId: string): boolean {
  return catalogId.startsWith("@preset/");
}

export function isOpenRouterAnthropicCatalogId(catalogId: string): boolean {
  if (PINNED_OPENROUTER_ANTHROPIC_IDS.has(catalogId)) return true;
  if (
    PINNED_OPENROUTER_NON_ANTHROPIC_IDS.has(catalogId) ||
    catalogId.endsWith(":batch")
  )
    return false;
  return (
    catalogId.startsWith("anthropic/claude-") ||
    catalogId.startsWith("~anthropic/claude-")
  );
}

/**
 * True when an OpenRouter catalog id (and optional saved-preset settings) runs
 * through OpenRouter's Anthropic Messages endpoint (`/api/v1/messages`) instead
 * of Responses (`/api/v1/responses`).
 */
export function usesOpenRouterAnthropicMessages(
  catalogId: string,
  settings?: ModelGenerationSettings | null,
): boolean {
  if (isOpenRouterAnthropicCatalogId(catalogId)) return true;
  return (
    isOpenRouterPresetCatalogId(catalogId) &&
    settings != null &&
    "apiFormat" in settings &&
    settings.apiFormat === "anthropic-messages"
  );
}

export function isExplicitPromptCacheOpenAIId(catalogId: string): boolean {
  return EXPLICIT_PROMPT_CACHE_OPENAI_IDS.has(catalogId);
}

/**
 * Bedrock supports 1-hour prompt caching on Claude 4.5 and later (Opus, Sonnet,
 * Haiku 4.5+ and the Claude 5 family). Earlier Claude 3.5/3.7/4.0/4.1 models on
 * Bedrock only accept the default 5-minute TTL and reject `ttl: "1h"`.
 */
const BEDROCK_CLAUDE_1H_PATTERN =
  /claude-(?:haiku|sonnet|opus|fable)-(?:4-(?:[5-9]|[1-9]\d)(?!\d)|[5-9](?:[-.]|$))/iu;

function supportsBedrockClaude1hPromptCache(catalogId: string): boolean {
  return BEDROCK_CLAUDE_1H_PATTERN.test(catalogId);
}

/**
 * True when an OpenRouter `openai/<id>` model supports explicit 12-hour prompt
 * cache breakpoints. Includes OpenRouter-only `-pro` variants of pinned
 * explicit-cache models (for example `openai/gpt-5.6-sol-pro` and
 * `openai/gpt-6.1-sol-pro`), while excluding `:batch` variants.
 */
function supportsOpenRouterOpenAI12hPromptCache(catalogId: string): boolean {
  if (!catalogId.startsWith("openai/") || catalogId.endsWith(":batch"))
    return false;
  const upstreamId = catalogId.slice("openai/".length);
  if (EXPLICIT_PROMPT_CACHE_OPENAI_IDS.has(upstreamId)) return true;
  return (
    upstreamId.endsWith("-pro") &&
    EXPLICIT_PROMPT_CACHE_OPENAI_IDS.has(upstreamId.slice(0, -"-pro".length))
  );
}

function catalogIdForProvider(
  providerType: ModelProviderType,
  model: string,
): string | undefined {
  const prefix = `${providerType}/`;
  return model.startsWith(prefix) ? model.slice(prefix.length) : undefined;
}

/**
 * Single source of truth for which extended prompt cache lifetimes a provider
 * and model support. The provider's default lifetime (`null`) is always valid
 * and is not repeated in this list.
 */
export function supportedPromptCacheTtls(
  providerType: ModelProviderType,
  model: string,
  settings?: ModelGenerationSettings | null,
): readonly PromptCacheTtl[] {
  const catalogId = catalogIdForProvider(providerType, model);
  if (!catalogId) return [];
  if (providerType === "anthropic") return ["1h"];
  if (providerType === "bedrock")
    return supportsBedrockClaude1hPromptCache(catalogId) ? ["1h"] : [];
  if (providerType === "openai") {
    if (EXPLICIT_PROMPT_CACHE_OPENAI_IDS.has(catalogId)) return ["12h"];
    if (OPENAI_24H_PROMPT_CACHE_IDS.has(catalogId)) return ["24h"];
    return [];
  }
  if (isOpenRouterProviderType(providerType)) {
    if (usesOpenRouterAnthropicMessages(catalogId, settings)) return ["1h"];
    if (supportsOpenRouterOpenAI12hPromptCache(catalogId)) return ["12h"];
    return [];
  }
  return [];
}

/**
 * Returns `promptCacheTtl` when the preset's provider/model supports it, or
 * `null` otherwise so unsupported stored values fall back cleanly to the
 * provider's default.
 */
export function effectivePromptCacheTtl(input: {
  readonly providerType: ModelProviderType;
  readonly model: string;
  readonly settings?: ModelGenerationSettings | null | undefined;
  readonly promptCacheTtl?: PromptCacheTtl | null | undefined;
}): PromptCacheTtl | null {
  const ttl = input.promptCacheTtl ?? null;
  if (ttl === null) return null;
  return supportedPromptCacheTtls(
    input.providerType,
    input.model,
    input.settings,
  ).includes(ttl)
    ? ttl
    : null;
}

/**
 * Applies a preset's configured extended prompt cache lifetime to direct
 * provider calls (Anthropic, Amazon Bedrock, and OpenAI). OpenRouter applies
 * the TTL directly inside its request wrapper.
 */
export function withPromptCacheTtl<T extends Provider>(
  provider: T,
  input: {
    readonly providerType: ModelProviderType;
    readonly model: string;
    readonly settings?: ModelGenerationSettings | null | undefined;
    readonly promptCacheTtl?: PromptCacheTtl | null | undefined;
  },
): T {
  const ttl = effectivePromptCacheTtl(input);
  if (ttl === null || isOpenRouterProviderType(input.providerType))
    return provider;

  const withTtl = (options: Record<string, unknown> | undefined) => {
    if (
      (input.providerType === "anthropic" && ttl === "1h") ||
      (input.providerType === "bedrock" && ttl === "1h") ||
      (input.providerType === "openai" && ttl === "24h")
    ) {
      return {
        ...options,
        cacheRetention: "long" as const,
      };
    }
    if (input.providerType === "openai" && ttl === "12h") {
      const existing = options?.onPayload as
        | ((payload: unknown, model: Model<Api>) => unknown | Promise<unknown>)
        | undefined;
      return {
        ...options,
        onPayload: async (payload: unknown, model: Model<Api>) => {
          const transformed = (await existing?.(payload, model)) ?? payload;
          const payloadRecord = record(transformed);
          if (!payloadRecord) return transformed;
          const existingCacheOptions =
            record(payloadRecord.prompt_cache_options) ?? {};
          return {
            ...payloadRecord,
            prompt_cache_options: {
              ...existingCacheOptions,
              ttl: "12h",
            },
          };
        },
      };
    }
    return options;
  };

  return {
    ...provider,
    stream(model, context, options) {
      return provider.stream(
        model,
        context,
        withTtl(options as Record<string, unknown> | undefined) as never,
      );
    },
    streamSimple(model, context, options) {
      return provider.streamSimple(
        model,
        context,
        withTtl(options as Record<string, unknown> | undefined) as never,
      );
    },
  } as T;
}
