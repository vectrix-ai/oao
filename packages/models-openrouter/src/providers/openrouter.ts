import { createHash } from "node:crypto";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import { createModels, createProvider } from "@earendil-works/pi-ai";
import type {
  Api,
  Model,
  OpenAIResponsesCompat,
  OpenRouterRouting,
  Provider,
} from "@earendil-works/pi-ai";
import { openrouterProvider } from "@earendil-works/pi-ai/providers/openrouter";
import type {
  ModelCatalogEntry,
  ModelGenerationSettings,
  ModelPriceRates,
  ModelRoutingPolicy,
  OpenRouterProviderType,
  PromptCacheTtl,
} from "@oao/contracts";
import * as v from "valibot";
import {
  currentModelPromptCacheScope,
  withAnthropicStablePrefixBreakpoint,
  withPromptCacheBreakpoints,
} from "../prompt-cache.js";
import {
  effectivePromptCacheTtl,
  isOpenRouterAnthropicCatalogId,
  isOpenRouterPresetCatalogId,
  supportedPromptCacheTtls,
  usesOpenRouterAnthropicMessages,
} from "../prompt-cache-ttl.js";
import {
  catalogMatches,
  credentialAuth,
  deepFreeze,
  numberValue,
  positiveInteger,
  record,
  staticCatalogEntry,
  stringArray,
  stringValue,
  type CreateProjectProviderInput,
  type Fetcher,
} from "./shared.js";

export const OPENROUTER_PREFIX = "openrouter/";
export const OPENROUTER_EU_PREFIX = "openrouter-eu/";
const OPENROUTER_API_URL = "https://openrouter.ai/api/v1";
/** OpenRouter's Anthropic Messages base URL (`PiAnthropic` appends `/v1/messages`). */
const OPENROUTER_ANTHROPIC_API_URL = "https://openrouter.ai/api";
/**
 * OpenRouter's EU in-region host. It takes the same API key, model IDs, and
 * request shape as the global host, routes only to OpenRouter's shared
 * provider endpoints in Europe (the EU/EEA, the UK, and Switzerland) or the
 * account's own BYOK deployments, and fails a request rather than send it out
 * of the region. Its `/models` lists only the models it can serve there. OpenRouter offers it on its
 * Business and Enterprise plans.
 */
const OPENROUTER_EU_API_URL = "https://eu.openrouter.ai/api/v1";
const OPENROUTER_EU_ANTHROPIC_API_URL = "https://eu.openrouter.ai/api";
const OPENROUTER_PAGE_SIZE = 1_000;

interface OpenRouterEndpoint {
  readonly providerType: OpenRouterProviderType;
  /** Prefix of the approved model reference, such as `openrouter/`. */
  readonly prefix: string;
  readonly baseUrl: string;
  readonly anthropicBaseUrl: string;
  readonly label: string;
}

const OPENROUTER_ENDPOINTS: Readonly<
  Record<OpenRouterProviderType, OpenRouterEndpoint>
> = {
  openrouter: {
    providerType: "openrouter",
    prefix: OPENROUTER_PREFIX,
    baseUrl: OPENROUTER_API_URL,
    anthropicBaseUrl: OPENROUTER_ANTHROPIC_API_URL,
    label: "OpenRouter",
  },
  "openrouter-eu": {
    providerType: "openrouter-eu",
    prefix: OPENROUTER_EU_PREFIX,
    baseUrl: OPENROUTER_EU_API_URL,
    anthropicBaseUrl: OPENROUTER_EU_ANTHROPIC_API_URL,
    label: "OpenRouter EU",
  },
};

type OpenRouterModel = Model<"openai-responses" | "anthropic-messages">;

/**
 * Responses API settings every OpenRouter model shares.
 *
 * `supportsStrictMode` makes Pi write `strict: false` on every function tool.
 * Without it Pi leaves `strict` out, and the Responses API reads a function
 * tool without `strict` as a strict one: the provider then makes every
 * property required and closes every object, so the model fills optional
 * keys with empty values and can only write `{}` for a free-form object such
 * as `fields`, or whitespace inside it until the output limit. OAO's tool
 * schemas keep optional properties and open objects, so they must not be
 * strict.
 */
const OPENROUTER_RESPONSES_COMPAT = {
  supportsStrictMode: true,
  sessionAffinityFormat: "openrouter",
  // OAO places every cache breakpoint itself and keeps the default lifetime.
  supportsLongCacheRetention: false,
  supportsExplicitPromptCacheMode: false,
} as const satisfies OpenAIResponsesCompat;

/**
 * Whether a reasoning model from Pi's Chat Completions catalog gets its
 * instructions in the `developer` role rather than `system`. Pi's Responses
 * adapter uses `developer` unless the model says otherwise. Only OpenAI and
 * Anthropic models take `developer` on OpenRouter; other models' chat
 * templates may reject it. Pi 1.5 wrote `supportsDeveloperRole: false` on
 * every other OpenRouter model, and Pi 1.6 dropped the flag because its Chat
 * Completions adapter now sends `system` to every host except OpenAI's, so OAO
 * applies the rule itself. An explicit catalog flag still wins.
 */
function openRouterDeveloperRole(
  model: Model<Api>,
  compat: Readonly<Record<string, unknown>>,
): boolean {
  if (typeof compat.supportsDeveloperRole === "boolean")
    return compat.supportsDeveloperRole;
  return model.id.startsWith("openai/") || model.id.startsWith("anthropic/");
}

/**
 * Responses API settings for a model from Pi's OpenRouter catalog. Pi lists
 * OpenRouter models for Chat Completions or, for Claude, OpenRouter's
 * Anthropic Messages endpoint. OAO sends every OpenRouter model through
 * OpenRouter's Responses API instead: one request shape for OpenAI, Claude,
 * and preset models, which carries OpenRouter provider routing and prompt
 * cache breakpoints for all of them. The request is stateless (`store: false`
 * and the full history on every call).
 */
function openRouterResponsesCompat(model: Model<Api>): OpenAIResponsesCompat {
  const compat =
    model.api === "openai-completions"
      ? ((model.compat ?? {}) as Readonly<Record<string, unknown>>)
      : {};
  return {
    ...(model.api === "openai-completions"
      ? { supportsDeveloperRole: openRouterDeveloperRole(model, compat) }
      : {}),
    ...(compat.supportsMidConvoSystemMessages === true
      ? { supportsMidConvoSystemMessages: true }
      : {}),
    ...OPENROUTER_RESPONSES_COMPAT,
  };
}

const OPENROUTER_ANTHROPIC_COMPAT = {
  sendSessionAffinityHeaders: true,
  sessionAffinityFormat: "openrouter",
  supportsLongCacheRetention: true,
  supportsMessageThreads: false,
} as const satisfies NonNullable<Model<"anthropic-messages">["compat"]>;

function anthropicModel(
  model: Model<"anthropic-messages">,
  baseUrl = OPENROUTER_ANTHROPIC_API_URL,
): Model<"anthropic-messages"> {
  return {
    ...model,
    api: "anthropic-messages",
    baseUrl,
    compat: {
      ...(model.compat ?? {}),
      ...OPENROUTER_ANTHROPIC_COMPAT,
    },
  };
}

function responsesModel(model: Model<Api>): Model<"openai-responses"> {
  return {
    ...model,
    api: "openai-responses",
    baseUrl: OPENROUTER_API_URL,
    compat: openRouterResponsesCompat(model),
  } as Model<"openai-responses">;
}

function openRouterModels(): OpenRouterModel[] {
  return openrouterProvider()
    .getModels()
    .flatMap<OpenRouterModel>((model) => {
      if (model.api === "anthropic-messages")
        return [anthropicModel(model as Model<"anthropic-messages">)];
      if (model.api === "openai-completions") return [responsesModel(model)];
      return [];
    });
}

const OPENROUTER_MODEL_IDS = new Set(
  openRouterModels().map((model) => model.id),
);

const StringListSchema = v.array(v.pipe(v.string(), v.minLength(1)));
const PercentilesSchema = v.strictObject({
  p50: v.optional(v.number()),
  p75: v.optional(v.number()),
  p90: v.optional(v.number()),
  p99: v.optional(v.number()),
});

export const OpenRouterRoutingSchema = v.strictObject({
  allow_fallbacks: v.optional(v.boolean()),
  require_parameters: v.optional(v.boolean()),
  data_collection: v.optional(v.picklist(["deny", "allow"])),
  zdr: v.optional(v.boolean()),
  enforce_distillable_text: v.optional(v.boolean()),
  order: v.optional(StringListSchema),
  only: v.optional(StringListSchema),
  ignore: v.optional(StringListSchema),
  quantizations: v.optional(StringListSchema),
  sort: v.optional(
    v.union([
      v.string(),
      v.strictObject({
        by: v.optional(v.string()),
        partition: v.optional(v.nullable(v.string())),
      }),
    ]),
  ),
  max_price: v.optional(
    v.strictObject({
      prompt: v.optional(v.union([v.number(), v.string()])),
      completion: v.optional(v.union([v.number(), v.string()])),
      image: v.optional(v.union([v.number(), v.string()])),
      audio: v.optional(v.union([v.number(), v.string()])),
      request: v.optional(v.union([v.number(), v.string()])),
    }),
  ),
  preferred_min_throughput: v.optional(
    v.union([v.number(), PercentilesSchema]),
  ),
  preferred_max_latency: v.optional(v.union([v.number(), PercentilesSchema])),
});

export const ApprovedModelPresetSchema = v.strictObject({
  key: v.pipe(v.string(), v.minLength(1), v.maxLength(120)),
  model: v.pipe(v.string(), v.minLength(1), v.maxLength(300)),
  routing: v.optional(OpenRouterRoutingSchema),
});

export type ApprovedModelPreset = v.InferOutput<
  typeof ApprovedModelPresetSchema
>;

export function parseApprovedModelPresets(
  value: unknown,
): ApprovedModelPreset[] {
  return v.parse(v.array(ApprovedModelPresetSchema), value);
}

export function presetProviderId(key: string): string {
  return `openrouter-preset-${createHash("sha256").update(key).digest("hex").slice(0, 16)}`;
}

/**
 * An OpenRouter provider whose requests carry the provider routing policy,
 * the prompt cache scope's key as cache and routing key, and prompt cache
 * breakpoints (with optional extended cache lifetime).
 */
function withOpenRouterRequests(
  provider: Provider<"openai-responses" | "anthropic-messages">,
  routing: Readonly<OpenRouterRouting> | undefined,
  promptCacheTtl?: PromptCacheTtl | null,
): Provider<"openai-responses" | "anthropic-messages"> {
  const requestRouting = routing
    ? deepFreeze(structuredClone(routing))
    : undefined;
  const withRequest = (
    model: Model<Api>,
    options: Record<string, unknown> | undefined,
  ) => {
    // Read when the stream starts: the scope belongs to this model call.
    const scope = currentModelPromptCacheScope();
    const existing = options?.onPayload as
      | ((payload: unknown, model: Model<Api>) => unknown | Promise<unknown>)
      | undefined;
    const isAnthropic = model.api === "anthropic-messages";
    const anthropicTtl =
      isAnthropic && promptCacheTtl === "1h" ? ("1h" as const) : undefined;
    const responsesTtl =
      !isAnthropic && promptCacheTtl === "12h" ? ("12h" as const) : undefined;
    return {
      ...options,
      // Pi sends the session ID as `prompt_cache_key` (Responses) and as
      // OpenRouter's `x-session-id` sticky-routing header (both endpoints).
      ...(scope?.key ? { sessionId: scope.key } : {}),
      ...(anthropicTtl ? { cacheRetention: "long" as const } : {}),
      onPayload: async (payload: unknown, payloadModel: Model<Api>) => {
        const transformed =
          (await existing?.(payload, payloadModel)) ?? payload;
        const marked = isAnthropic
          ? withAnthropicStablePrefixBreakpoint(
              transformed,
              scope,
              anthropicTtl,
            )
          : withPromptCacheBreakpoints(transformed, scope, responsesTtl);
        const body = record(marked);
        if (!body || !requestRouting) return marked;
        return { ...body, provider: structuredClone(requestRouting) };
      },
    };
  };
  return {
    ...provider,
    stream(model, context, options) {
      return provider.stream(
        model,
        context,
        withRequest(
          model as Model<Api>,
          options as Record<string, unknown> | undefined,
        ) as never,
      );
    },
    streamSimple(model, context, options) {
      return provider.streamSimple(
        model,
        context,
        withRequest(
          model as Model<Api>,
          options as Record<string, unknown> | undefined,
        ) as never,
      );
    },
  };
}

export function createOpenRouterProvider(
  routing?: Readonly<OpenRouterRouting>,
): Provider<"openai-responses" | "anthropic-messages"> {
  const native = openrouterProvider();
  return withOpenRouterRequests(
    createProvider({
      id: native.id,
      name: native.name,
      baseUrl: OPENROUTER_API_URL,
      ...(native.headers ? { headers: native.headers } : {}),
      auth: native.auth,
      models: openRouterModels().map((model) => deepFreeze(model)),
      api: {
        "openai-responses": openAIResponsesApi(),
        "anthropic-messages": anthropicMessagesApi(),
      },
    }),
    routing,
  );
}

export function createOpenRouterPresetProviders(
  presets: readonly ApprovedModelPreset[],
): readonly Provider<"openai-responses" | "anthropic-messages">[] {
  const native = openrouterProvider();
  return presets.map((input) => {
    const preset = v.parse(ApprovedModelPresetSchema, input);
    if (!preset.model.startsWith(OPENROUTER_PREFIX))
      throw new TypeError(
        "OpenRouter provider presets require an OpenRouter model",
      );
    const modelId = preset.model.slice(OPENROUTER_PREFIX.length);
    const nativeModel = openRouterModels().find(
      (model) => model.id === modelId,
    );
    if (!nativeModel)
      throw new TypeError(
        `Model is not present in the pinned OpenRouter catalog: ${preset.model}`,
      );
    const id = presetProviderId(preset.key);
    return withOpenRouterRequests(
      createProvider({
        id,
        name: `${native.name} (${preset.key})`,
        baseUrl: nativeModel.baseUrl,
        ...(native.headers ? { headers: native.headers } : {}),
        auth: native.auth,
        models: [deepFreeze({ ...nativeModel, provider: id })],
        api: {
          "openai-responses": openAIResponsesApi(),
          "anthropic-messages": anthropicMessagesApi(),
        },
      }),
      preset.routing as OpenRouterRouting | undefined,
    );
  });
}

interface OpenRouterModelResponse {
  readonly data?: readonly unknown[];
  readonly total_count?: unknown;
  readonly links?: { readonly next?: unknown };
}

async function openRouterJson(
  baseUrl: string,
  path: string,
  apiKey: string,
  fetcher: Fetcher,
): Promise<OpenRouterModelResponse> {
  const response = await fetcher(`${baseUrl}${path}`, {
    headers: {
      accept: "application/json",
      authorization: `Bearer ${apiKey}`,
    },
  });
  if (!response.ok)
    throw new Error(
      `OpenRouter catalog request failed with ${response.status}`,
    );
  const json = record(await response.json());
  if (!json || !Array.isArray(json.data))
    throw new Error("OpenRouter catalog response was not a list");
  return json as OpenRouterModelResponse;
}

async function openRouterPages(
  baseUrl: string,
  path: string,
  apiKey: string,
  fetcher: Fetcher,
  pageSize: number,
): Promise<readonly unknown[]> {
  const data: unknown[] = [];
  for (let offset = 0; ; offset += pageSize) {
    const separator = path.includes("?") ? "&" : "?";
    const page = await openRouterJson(
      baseUrl,
      `${path}${separator}offset=${offset}&limit=${pageSize}`,
      apiKey,
      fetcher,
    );
    data.push(...(page.data ?? []));
    const next = record(page.links)?.next;
    const total = numberValue(page.total_count);
    if (typeof next !== "string" || next.length === 0) {
      if (total === undefined || data.length >= total) break;
    }
    if ((page.data ?? []).length === 0 || data.length >= 10_000) break;
  }
  return data;
}

/** OpenRouter quotes USD per token as strings, and negative for routers without a price. */
function openRouterListPrice(value: unknown): ModelPriceRates | undefined {
  const pricing = record(value);
  if (!pricing) return undefined;
  const perMillion = (raw: unknown): number | undefined => {
    const perToken = typeof raw === "string" ? Number(raw) : raw;
    return typeof perToken === "number" &&
      Number.isFinite(perToken) &&
      perToken >= 0
      ? Math.round(perToken * 1e12) / 1e6
      : undefined;
  };
  const input = perMillion(pricing.prompt);
  const output = perMillion(pricing.completion);
  if (input === undefined || output === undefined || input + output <= 0)
    return undefined;
  return {
    inputUsdPerMillion: input,
    cachedInputUsdPerMillion: perMillion(pricing.input_cache_read) ?? input,
    cacheWriteUsdPerMillion: perMillion(pricing.input_cache_write) ?? input,
    outputUsdPerMillion: output,
    longContext: null,
  };
}

function openRouterModelEntry(
  endpoint: OpenRouterEndpoint,
  input: unknown,
): ModelCatalogEntry | undefined {
  const model = record(input);
  if (!model) return undefined;
  const catalogId = stringValue(model.id);
  const name = stringValue(model.name);
  if (!catalogId || !name) return undefined;
  const architecture = record(model.architecture);
  const topProvider = record(model.top_provider);
  const output = stringArray(architecture?.output_modalities);
  if (output.length > 0 && !output.includes("text")) return undefined;
  const listPrice = openRouterListPrice(model.pricing);
  const fullModel = `${endpoint.prefix}${catalogId}`;
  return {
    providerType: endpoint.providerType,
    model: fullModel,
    catalogId,
    name,
    contextWindow:
      positiveInteger(model.context_length) ??
      positiveInteger(topProvider?.context_length),
    maxOutputTokens: positiveInteger(topProvider?.max_completion_tokens),
    reasoning: stringArray(model.supported_parameters).includes("reasoning"),
    adaptiveThinking: false,
    thinkingCanBeDisabled: true,
    effortLevels: [],
    promptCacheTtls: [
      ...supportedPromptCacheTtls(endpoint.providerType, fullModel),
    ],
    ...(listPrice ? { listPrice } : {}),
  };
}

function designatedConfig(preset: Readonly<Record<string, unknown>>) {
  // Current GET /presets/{slug} and the older list representation.
  return record(
    record(
      "designated_version" in preset
        ? preset.designated_version
        : preset.version,
    )?.config,
  );
}

function pdfEndpoint(model: Model<Api>) {
  return Object.values(OPENROUTER_ENDPOINTS).find(
    (endpoint) =>
      (model.api === "openai-responses" &&
        model.baseUrl === endpoint.baseUrl) ||
      (model.api === "anthropic-messages" &&
        model.baseUrl === endpoint.anthropicBaseUrl),
  );
}

export function isOpenRouterPdfRoute(model: Model<Api>): boolean {
  return pdfEndpoint(model) !== undefined;
}

/** Only a single, concrete model can establish a preset's file capability. */
function presetPdfModel(
  preset: Readonly<Record<string, unknown>>,
  slug: string,
) {
  if (preset.slug !== slug || preset.status !== "active") return;
  const config = designatedConfig(preset);
  if (!config) return;
  const targets = new Set<string>();
  if (config.model != null) {
    if (typeof config.model !== "string") return;
    targets.add(config.model);
  }
  if (!targets.size && (!Array.isArray(config.models) || !config.models.length))
    return;
  for (const list of [config.models, config.fallbacks]) {
    if (list == null) continue;
    if (!Array.isArray(list)) return;
    for (const entry of list) {
      if (typeof entry !== "string") return;
      targets.add(entry);
    }
  }
  if (targets.size !== 1) return;
  if (config.plugins != null) {
    if (!Array.isArray(config.plugins)) return;
    for (const value of config.plugins) {
      const plugin = record(value);
      if (plugin?.id !== "file-parser") continue;
      const engine = record(plugin.pdf)?.engine;
      if (plugin.enabled === false || (engine != null && engine !== "native"))
        return;
    }
  }
  return [...targets][0];
}

/**
 * Resolve against the credential's own region. Only metadata goes to these
 * endpoints. Keep mutable preset definitions out of the activation cache.
 */
export async function verifyOpenRouterPdf(
  model: Model<Api>,
  options: {
    apiKey?: string | undefined;
    fetch?: Fetcher | undefined;
    signal?: AbortSignal | undefined;
  },
): Promise<boolean> {
  const endpoint = pdfEndpoint(model);
  if (!endpoint || !options.apiKey) return false;
  const timeout = AbortSignal.timeout(5000);
  const signal = options.signal
    ? AbortSignal.any([options.signal, timeout])
    : timeout;
  const get = async (path: string) => {
    const response = await (options.fetch ?? fetch)(endpoint.baseUrl + path, {
      signal,
      redirect: "error",
      headers: {
        accept: "application/json",
        authorization: `Bearer ${options.apiKey}`,
      },
    });
    if (!response.ok) return;
    return record(record(await response.json())?.data);
  };
  try {
    let target: string | undefined = model.id;
    if (isOpenRouterPresetCatalogId(target)) {
      const slug = target.slice("@preset/".length);
      if (!/^[a-zA-Z0-9_-][a-zA-Z0-9._-]*$/u.test(slug)) return false;
      const preset = await get(`/presets/${slug}`);
      target = preset && presetPdfModel(preset, slug);
    }
    if (
      !target ||
      !/^[~a-zA-Z0-9][a-zA-Z0-9._-]*\/[a-zA-Z0-9][a-zA-Z0-9._:-]*$/u.test(
        target,
      )
    )
      return false;
    const details = await get(`/models/${target}/endpoints`);
    return (
      details?.id === target &&
      stringArray(record(details.architecture)?.input_modalities).includes(
        "file",
      ) &&
      Array.isArray(details.endpoints) &&
      details.endpoints.some((entry) => record(entry)?.status === 0)
    );
  } catch {
    // Metadata failures must not expose provider errors or credentials.
    options.signal?.throwIfAborted();
    return false;
  }
}

/** Resolve credentials lazily, only after an authorized sandbox PDF read. */
export function openRouterPdfCheck(provider: Provider, model: Model<Api>) {
  if (!pdfEndpoint(model)) return;
  return async (signal?: AbortSignal) => {
    try {
      const models = createModels();
      models.setProvider(provider);
      const auth = await models.getAuth(model, signal ? { signal } : {});
      return await verifyOpenRouterPdf(model, {
        apiKey: auth?.auth.apiKey,
        signal,
      });
    } catch {
      signal?.throwIfAborted();
      return false;
    }
  };
}

function openRouterPresetEntry(
  endpoint: OpenRouterEndpoint,
  input: unknown,
): ModelCatalogEntry | undefined {
  const preset = record(input);
  if (!preset) return undefined;
  const slug = stringValue(preset.slug);
  const name = stringValue(preset.name) ?? slug;
  if (!slug) return undefined;
  const configuredModel =
    stringValue(designatedConfig(preset)?.model) ?? stringValue(preset.model);
  const suggestedApiFormat =
    configuredModel && isOpenRouterAnthropicCatalogId(configuredModel)
      ? ("anthropic-messages" as const)
      : undefined;
  return {
    providerType: endpoint.providerType,
    model: `${endpoint.prefix}@preset/${slug}`,
    catalogId: `@preset/${slug}`,
    name: `Preset: ${name}`,
    contextWindow: null,
    maxOutputTokens: null,
    reasoning: false,
    adaptiveThinking: false,
    thinkingCanBeDisabled: true,
    effortLevels: [],
    promptCacheTtls: [],
    ...(suggestedApiFormat ? { suggestedApiFormat } : {}),
  };
}

export async function listOpenRouterModelCatalog(input: {
  readonly apiKey: string;
  readonly search?: string;
  readonly limit?: number;
  readonly fetcher?: Fetcher;
  /** Defaults to the global `openrouter` host. */
  readonly providerType?: OpenRouterProviderType;
}): Promise<readonly ModelCatalogEntry[]> {
  const fetcher = input.fetcher ?? fetch;
  const endpoint = OPENROUTER_ENDPOINTS[input.providerType ?? "openrouter"];
  const [models, presets] = await Promise.all([
    openRouterPages(
      endpoint.baseUrl,
      "/models?output_modalities=text",
      input.apiKey,
      fetcher,
      OPENROUTER_PAGE_SIZE,
    ),
    openRouterPages(
      endpoint.baseUrl,
      "/presets",
      input.apiKey,
      fetcher,
      100,
    ).catch(() => []),
  ]);
  // OpenRouter can list a saved preset in both, and only /models has its price
  // and context size, so that entry replaces the /presets one while keeping
  // any suggested API format inferred from /presets.
  const entriesByModel = new Map<string, ModelCatalogEntry>();
  for (const item of presets) {
    const entry = openRouterPresetEntry(endpoint, item);
    if (entry) entriesByModel.set(entry.model, entry);
  }
  for (const item of models) {
    const entry = openRouterModelEntry(endpoint, item);
    if (!entry) continue;
    const existing = entriesByModel.get(entry.model);
    entriesByModel.set(
      entry.model,
      existing?.suggestedApiFormat && !entry.suggestedApiFormat
        ? { ...entry, suggestedApiFormat: existing.suggestedApiFormat }
        : entry,
    );
  }
  const entries = [...entriesByModel.values()]
    .filter((entry) => catalogMatches(entry, input.search))
    .sort((left, right) => left.catalogId.localeCompare(right.catalogId));
  return entries.slice(0, input.limit ?? entries.length);
}

export function listOpenRouterStaticCatalog(
  providerType: OpenRouterProviderType = "openrouter",
): readonly ModelCatalogEntry[] {
  const endpoint = OPENROUTER_ENDPOINTS[providerType];
  return openRouterModels().map((model) =>
    staticCatalogEntry({
      providerType: endpoint.providerType,
      prefix: endpoint.prefix,
      model,
      promptCacheTtls: supportedPromptCacheTtls(
        endpoint.providerType,
        `${endpoint.prefix}${model.id}`,
      ),
    }),
  );
}

function openRouterCatalogId(
  model: string,
  providerType: OpenRouterProviderType,
): string | undefined {
  const { prefix } = OPENROUTER_ENDPOINTS[providerType];
  return model.startsWith(prefix) ? model.slice(prefix.length) : undefined;
}

function isValidOpenRouterCatalogId(value: string | undefined): boolean {
  return (
    value !== undefined &&
    /^(?:@preset\/)?[A-Za-z0-9~][A-Za-z0-9._:~/-]*$/u.test(value)
  );
}

export function isPinnedOpenRouterModel(model: string): boolean {
  const catalogId = openRouterCatalogId(model, "openrouter");
  return catalogId !== undefined && OPENROUTER_MODEL_IDS.has(catalogId);
}

export function isApprovedOpenRouterModel(
  model: string,
  providerType: OpenRouterProviderType = "openrouter",
): boolean {
  const catalogId = openRouterCatalogId(model, providerType);
  return (
    catalogId !== undefined &&
    (OPENROUTER_MODEL_IDS.has(catalogId) ||
      isValidOpenRouterCatalogId(catalogId))
  );
}

export function toOpenRouterRouting(
  policy: ModelRoutingPolicy,
): OpenRouterRouting | undefined {
  const routing: Record<string, unknown> = {};
  if (policy.allowFallbacks !== undefined)
    routing.allow_fallbacks = policy.allowFallbacks;
  if (policy.requireParameters !== undefined)
    routing.require_parameters = policy.requireParameters;
  if (policy.dataCollection !== undefined)
    routing.data_collection = policy.dataCollection;
  if (policy.zeroDataRetention !== undefined)
    routing.zdr = policy.zeroDataRetention;
  if (policy.providerOrder) routing.order = [...policy.providerOrder];
  if (policy.providerAllowlist) routing.only = [...policy.providerAllowlist];
  if (policy.providerDenylist) routing.ignore = [...policy.providerDenylist];
  if (policy.sort) routing.sort = policy.sort;
  const maxPrice: Record<string, number> = {};
  if (policy.maxPromptPriceUsdPerMillion !== undefined)
    maxPrice.prompt = policy.maxPromptPriceUsdPerMillion;
  if (policy.maxCompletionPriceUsdPerMillion !== undefined)
    maxPrice.completion = policy.maxCompletionPriceUsdPerMillion;
  if (Object.keys(maxPrice).length > 0) routing.max_price = maxPrice;
  if (Object.keys(routing).length === 0) return undefined;
  return v.parse(OpenRouterRoutingSchema, routing) as OpenRouterRouting;
}

function dynamicOpenRouterModel(input: {
  readonly providerId: string;
  readonly catalogId: string;
  readonly endpoint: OpenRouterEndpoint;
  readonly settings?: ModelGenerationSettings | null;
}): OpenRouterModel {
  const staticModel = openRouterModels().find(
    (model) => model.id === input.catalogId,
  );
  if (usesOpenRouterAnthropicMessages(input.catalogId, input.settings)) {
    if (staticModel && staticModel.api === "anthropic-messages") {
      return deepFreeze({
        ...staticModel,
        provider: input.providerId,
        baseUrl: input.endpoint.anthropicBaseUrl,
      });
    }
    return deepFreeze({
      id: input.catalogId,
      name: input.catalogId.startsWith("@preset/")
        ? `OpenRouter ${input.catalogId}`
        : input.catalogId,
      api: "anthropic-messages",
      provider: input.providerId,
      baseUrl: input.endpoint.anthropicBaseUrl,
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128_000,
      maxTokens: 4_096,
      compat: {
        ...OPENROUTER_ANTHROPIC_COMPAT,
      },
    });
  }
  return deepFreeze(
    staticModel && staticModel.api === "openai-responses"
      ? {
          ...staticModel,
          provider: input.providerId,
          baseUrl: input.endpoint.baseUrl,
        }
      : {
          id: input.catalogId,
          name: input.catalogId.startsWith("@preset/")
            ? `OpenRouter ${input.catalogId}`
            : input.catalogId,
          api: "openai-responses",
          provider: input.providerId,
          baseUrl: input.endpoint.baseUrl,
          // A preset or unpinned model decides its reasoning on OpenRouter.
          reasoning: false,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 128_000,
          maxTokens: 4_096,
          compat: {
            supportsDeveloperRole: false,
            ...OPENROUTER_RESPONSES_COMPAT,
          },
        },
  );
}

export function createOpenRouterProjectProvider(
  input: CreateProjectProviderInput & {
    readonly routing: OpenRouterRouting | undefined;
    /** Defaults to the global `openrouter` host. */
    readonly providerType?: OpenRouterProviderType;
  },
): Provider<"openai-responses" | "anthropic-messages"> {
  const native = openrouterProvider();
  const providerType = input.providerType ?? "openrouter";
  const endpoint = OPENROUTER_ENDPOINTS[providerType];
  const model = dynamicOpenRouterModel({
    providerId: input.providerId,
    catalogId: input.catalogId,
    endpoint,
    settings: input.settings,
  });
  const ttl = effectivePromptCacheTtl({
    providerType,
    model: `${endpoint.prefix}${input.catalogId}`,
    settings: input.settings,
    promptCacheTtl: input.promptCacheTtl,
  });
  return withOpenRouterRequests(
    createProvider({
      id: input.providerId,
      name: `${endpoint.label} (${input.label})`,
      baseUrl: model.baseUrl,
      ...(native.headers ? { headers: native.headers } : {}),
      auth: credentialAuth(endpoint.providerType, input.apiKey),
      models: [model],
      api: {
        "openai-responses": openAIResponsesApi(),
        "anthropic-messages": anthropicMessagesApi(),
      },
    }),
    input.routing,
    ttl,
  );
}
