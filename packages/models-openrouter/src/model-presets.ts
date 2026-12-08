import { createHash } from "node:crypto";
import type { OpenRouterRouting, Provider } from "@earendil-works/pi-ai";
import {
  DEFAULT_ANTHROPIC_MODEL_GENERATION_SETTINGS,
  DEFAULT_OPENAI_MODEL_GENERATION_SETTINGS,
  isOpenRouterProviderType,
  type ModelGenerationSettings,
  type ModelPriceRates,
  type ModelProviderType,
  type ModelRoutingPolicy,
  type PromptCacheTtl,
} from "@oao/contracts";
import * as v from "valibot";
import { isApprovedCatalogModel } from "./catalog.js";
import {
  effectiveModelLimits,
  modelLimitsKey,
  modelLimitsOrder,
  withModelLimits,
  type EffectiveModelLimits,
  type ModelPresetLimitsInput,
} from "./model-limits.js";
import {
  effectivePromptCacheTtl,
  isOpenRouterPresetCatalogId,
  withPromptCacheTtl,
} from "./prompt-cache-ttl.js";
import { createAnthropicProjectProvider } from "./providers/anthropic.js";
import { createBedrockProjectProvider } from "./providers/bedrock.js";
import { createOpenAIProjectProvider } from "./providers/openai.js";
import {
  ApprovedModelPresetSchema,
  OPENROUTER_PREFIX,
  createOpenRouterProjectProvider,
  isPinnedOpenRouterModel,
  presetProviderId,
  toOpenRouterRouting,
  type ApprovedModelPreset,
} from "./providers/openrouter.js";
import { deepFreeze, listPriceFromModelCost } from "./providers/shared.js";
import { createXAIProjectProvider } from "./providers/xai.js";

// Test-only models served by createDeterministicModelProvider.
const DETERMINISTIC_TEST_MODELS = new Set([
  "fake/deterministic",
  "fake/deterministic-vision",
]);

export class ImmutableModelPresetRegistry {
  readonly #presets: ReadonlyMap<
    string,
    Readonly<ApprovedModelPreset> & { readonly runtimeModel: string }
  >;

  constructor(
    presets: readonly ApprovedModelPreset[],
    private readonly options: { readonly hostedEnabled: boolean },
  ) {
    const entries = presets.map((input) => {
      const preset = v.parse(ApprovedModelPresetSchema, input);
      if (
        !DETERMINISTIC_TEST_MODELS.has(preset.model) &&
        !preset.model.startsWith(OPENROUTER_PREFIX)
      )
        throw new TypeError(
          `Model is not allowlisted through OpenRouter: ${preset.model}`,
        );
      if (
        preset.model.startsWith(OPENROUTER_PREFIX) &&
        !isPinnedOpenRouterModel(preset.model)
      )
        throw new TypeError(
          `Model is not present in the pinned OpenRouter catalog: ${preset.model}`,
        );
      const runtimeModel = preset.model.startsWith(OPENROUTER_PREFIX)
        ? `${presetProviderId(preset.key)}/${preset.model.slice(OPENROUTER_PREFIX.length)}`
        : preset.model;
      return [
        preset.key,
        deepFreeze({ ...structuredClone(preset), runtimeModel }),
      ] as const;
    });
    if (new Set(entries.map(([key]) => key)).size !== entries.length)
      throw new TypeError("Duplicate model preset key");
    this.#presets = new Map(entries);
    Object.freeze(this);
  }

  resolve(key: string): Readonly<ApprovedModelPreset> & {
    readonly model: string;
    readonly approvedModel: string;
  } {
    const preset = this.#presets.get(key);
    if (!preset) throw new Error(`Model preset is not approved: ${key}`);
    if (
      preset.model.startsWith(OPENROUTER_PREFIX) &&
      !this.options.hostedEnabled
    )
      throw new Error("Hosted model calls are disabled");
    return {
      ...preset,
      approvedModel: preset.model,
      model: preset.runtimeModel,
    };
  }

  list(): readonly Readonly<ApprovedModelPreset>[] {
    return [...this.#presets.values()];
  }
}

export interface ModelPresetTenant {
  readonly organizationId: string;
  readonly projectId: string;
}

export interface ProjectModelPresetInput extends ModelPresetTenant {
  readonly key: string;
  readonly providerId: string;
  readonly providerType: ModelProviderType;
  readonly apiKey: string;
  readonly credentialVersion: number;
  readonly model: string;
  readonly routing: ModelRoutingPolicy;
  readonly settings?: ModelGenerationSettings | null;
  /** The preset's latest limits; absent or null when it has none. */
  readonly limits?: ModelPresetLimitsInput | null;
}

export interface ResolvedModelPreset {
  readonly key: string;
  /** Runtime model identifier, namespaced by the preset's provider identity. */
  readonly model: string;
  /** Approved catalog identifier the preset was created from. */
  readonly approvedModel: string;
  readonly origin: "deployment" | "project";
  readonly settings?: ModelGenerationSettings | null;
  /** The limits a project preset's model calls run with. */
  readonly limits?: EffectiveModelLimits;
  /** The catalog list price for the activated model, when known. */
  readonly catalogPrice?: ModelPriceRates;
}

function projectPresetProviderId(input: ProjectModelPresetInput): string {
  return `project-model-${createHash("sha256")
    .update(
      [input.organizationId, input.projectId, input.providerId, input.key]
        .map((part) => `${part.length}:${part}`)
        .join("|"),
    )
    .digest("hex")
    .slice(0, 24)}`;
}

function presetFingerprint(input: ProjectModelPresetInput): string {
  return JSON.stringify({
    providerId: input.providerId,
    providerType: input.providerType,
    model: input.model,
    routing: Object.fromEntries(
      Object.entries(input.routing).sort(([left], [right]) =>
        left.localeCompare(right),
      ),
    ),
    settings: input.settings,
  });
}

function assertGenerationSettingsMatchProvider(
  providerType: ModelProviderType,
  model: string,
  settings: ModelGenerationSettings | null,
): void {
  if (settings === null) return;
  const anthropic = "thinking" in settings;
  const openai = "mode" in settings;
  const openrouter = "apiFormat" in settings;
  if (isOpenRouterProviderType(providerType)) {
    if (!openrouter)
      throw new TypeError(
        "OpenRouter model presets do not support direct generation settings",
      );
    const catalogId = model.slice(providerType.length + 1);
    if (!isOpenRouterPresetCatalogId(catalogId))
      throw new TypeError(
        "OpenRouter API format settings are only supported on saved @preset models",
      );
    return;
  }
  if (providerType === "anthropic" && !anthropic)
    throw new TypeError("Anthropic model presets require Anthropic settings");
  if (providerType === "openai" && !openai)
    throw new TypeError("OpenAI model presets require OpenAI settings");
  if (providerType === "xai" && (anthropic || openai || openrouter))
    throw new TypeError("xAI model presets require xAI settings");
  if (
    providerType === "anthropic" &&
    anthropic &&
    /^anthropic\/claude-opus-5(?:-|$)/u.test(model) &&
    settings.thinking === "disabled" &&
    (settings.effort === "xhigh" || settings.effort === "max")
  )
    throw new TypeError(
      "Claude Opus 5 cannot disable thinking at xhigh or max effort",
    );
}

function createProjectPresetProvider(input: {
  readonly providerId: string;
  readonly providerType: ModelProviderType;
  readonly catalogId: string;
  readonly model: string;
  readonly label: string;
  readonly apiKey: string;
  readonly routing: OpenRouterRouting | undefined;
  readonly settings: ModelGenerationSettings | null;
  readonly maxOutputTokens: number | null;
  readonly promptCacheTtl: PromptCacheTtl | null;
}): Provider {
  if (isOpenRouterProviderType(input.providerType))
    return createOpenRouterProjectProvider({
      ...input,
      providerType: input.providerType,
    });
  const base =
    input.providerType === "openai"
      ? createOpenAIProjectProvider(input)
      : input.providerType === "anthropic"
        ? createAnthropicProjectProvider(input)
        : input.providerType === "bedrock"
          ? createBedrockProjectProvider(input)
          : createXAIProjectProvider(input);
  return withPromptCacheTtl(base, {
    providerType: input.providerType,
    model: input.model,
    settings: input.settings,
    promptCacheTtl: input.promptCacheTtl,
  });
}

/**
 * Bounded, tenant-scoped approved catalog for the runtime process.
 *
 * Flue resolves models synchronously, so activation validates and registers the
 * durable project preset before dispatch. Definitions remain append-only in
 * memory and credential rotation replaces only the provider credential.
 */
export class ProjectModelPresetRegistry {
  readonly #deployment: ImmutableModelPresetRegistry;
  readonly #registerProvider: (provider: Provider) => void;
  readonly #active = new Map<
    string,
    {
      readonly resolved: ResolvedModelPreset;
      readonly fingerprint: string;
      readonly credentialVersion: number;
      readonly limitsKey: string;
      readonly limitsOrder: number;
    }
  >();

  constructor(options: {
    readonly deployment: ImmutableModelPresetRegistry;
    readonly registerProvider: (provider: Provider) => void;
  }) {
    this.#deployment = options.deployment;
    this.#registerProvider = options.registerProvider;
  }

  static #cacheKey(tenant: ModelPresetTenant, key: string): string {
    return `${tenant.organizationId}/${tenant.projectId}/${key}`;
  }

  #isDeploymentKey(key: string): boolean {
    return this.#deployment.list().some((preset) => preset.key === key);
  }

  activate(input: ProjectModelPresetInput): ResolvedModelPreset {
    if (!isApprovedCatalogModel(input.model, input.providerType))
      throw new Error(
        `Model is not present in the pinned ${input.providerType} catalog: ${input.model}`,
      );
    if (
      !isOpenRouterProviderType(input.providerType) &&
      Object.keys(input.routing).length > 0
    )
      throw new Error(
        `${input.providerType} model presets do not support routing policy`,
      );
    if (
      isOpenRouterProviderType(input.providerType) &&
      input.settings != null &&
      !("apiFormat" in input.settings)
    )
      throw new Error(
        "OpenRouter model presets do not support direct generation settings",
      );
    if (input.providerType === "bedrock" && input.settings != null)
      throw new Error(
        "Bedrock model presets do not support direct generation settings",
      );
    const settings =
      input.providerType === "openai"
        ? (input.settings ?? DEFAULT_OPENAI_MODEL_GENERATION_SETTINGS)
        : input.providerType === "anthropic"
          ? (input.settings ?? DEFAULT_ANTHROPIC_MODEL_GENERATION_SETTINGS)
          : input.providerType === "xai" ||
              isOpenRouterProviderType(input.providerType)
            ? (input.settings ?? null)
            : null;
    assertGenerationSettingsMatchProvider(
      input.providerType,
      input.model,
      settings,
    );
    const cacheKey = ProjectModelPresetRegistry.#cacheKey(input, input.key);
    const fingerprint = presetFingerprint({ ...input, settings });
    // Limits stay out of the fingerprint: they change on a preset without a
    // new definition, and a change registers the provider again.
    const limitsKey = modelLimitsKey(input.limits);
    const limitsOrder = modelLimitsOrder(input.limits);
    const existing = this.#active.get(cacheKey);
    if (existing) {
      if (existing.fingerprint !== fingerprint)
        throw new Error(
          `Model preset definition changed after activation: ${input.key}`,
        );
      // Activations read the preset concurrently and can finish out of
      // order. One that read an older credential or older limits than the
      // registered ones is stale: registering it would bring back a rotated
      // key or limits that were already replaced.
      if (
        input.credentialVersion < existing.credentialVersion ||
        limitsOrder < existing.limitsOrder
      )
        return existing.resolved;
      if (
        input.credentialVersion === existing.credentialVersion &&
        existing.limitsKey === limitsKey
      )
        return existing.resolved;
    }
    const providerId = projectPresetProviderId(input);
    const catalogId = input.model.slice(input.providerType.length + 1);
    const promptCacheTtl = effectivePromptCacheTtl({
      providerType: input.providerType,
      model: input.model,
      settings,
      promptCacheTtl: input.limits?.promptCacheTtl,
    });
    const provider = withModelLimits(
      createProjectPresetProvider({
        providerId,
        providerType: input.providerType,
        catalogId,
        model: input.model,
        label: input.key,
        apiKey: input.apiKey,
        routing: toOpenRouterRouting(input.routing),
        settings,
        maxOutputTokens: input.limits?.maxOutputTokens ?? null,
        promptCacheTtl,
      }),
      input.limits,
    );
    // A run resolves its model once, when it starts, so a run already under
    // way keeps the limits it started with and the next run gets these.
    this.#registerProvider(provider);
    const models = provider.getModels();
    const model = models.find((entry) => entry.id === catalogId) ?? models[0];
    const catalogPrice = model ? listPriceFromModelCost(model.cost) : undefined;
    const resolved: ResolvedModelPreset = deepFreeze({
      key: input.key,
      model: `${providerId}/${catalogId}`,
      approvedModel: input.model,
      origin: "project",
      settings,
      ...(catalogPrice ? { catalogPrice } : {}),
      ...(model
        ? {
            limits: effectiveModelLimits({
              model,
              limits: input.limits,
              promptCacheTtl,
              settingsMaxTokens:
                settings && "thinking" in settings
                  ? settings.maxTokens
                  : undefined,
            }),
          }
        : {}),
    });
    this.#active.set(cacheKey, {
      resolved,
      fingerprint,
      credentialVersion: input.credentialVersion,
      limitsKey,
      limitsOrder,
    });
    return resolved;
  }

  resolve(key: string, tenant: ModelPresetTenant): ResolvedModelPreset {
    const active = this.#active.get(
      ProjectModelPresetRegistry.#cacheKey(tenant, key),
    );
    if (active) return active.resolved;
    if (this.#isDeploymentKey(key)) {
      const preset = this.#deployment.resolve(key);
      return {
        key: preset.key,
        model: preset.model,
        approvedModel: preset.approvedModel,
        origin: "deployment",
        settings: null,
      };
    }
    throw new Error(`Model preset is not approved: ${key}`);
  }
}

export interface ModelPresetConfiguration {
  readonly hostedEnabled: boolean;
  readonly hostedPresets: readonly ApprovedModelPreset[];
  readonly presets: readonly ApprovedModelPreset[];
  readonly registry: ImmutableModelPresetRegistry;
}

/** Runnable processes have no deployment-local model. */
export function loadModelPresetConfiguration(
  environment: Readonly<Record<string, string | undefined>>,
): ModelPresetConfiguration {
  void environment;
  const hostedEnabled = false;
  const hostedPresets: readonly ApprovedModelPreset[] = [];
  const presets: readonly ApprovedModelPreset[] = [];
  return {
    hostedEnabled,
    hostedPresets,
    presets,
    registry: new ImmutableModelPresetRegistry(presets, { hostedEnabled }),
  };
}
