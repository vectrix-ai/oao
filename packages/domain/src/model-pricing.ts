import type { PublicValue } from "./index.js";
/** What a model preset charges, per one million tokens in USD. */
export interface ModelPriceTier {
  readonly inputUsdPerMillion: number;
  readonly cachedInputUsdPerMillion: number;
  readonly cacheWriteUsdPerMillion: number;
  readonly outputUsdPerMillion: number;
}

export interface ModelPriceRates extends ModelPriceTier {
  /** Applies to a whole model call once its input is above `aboveInputTokens`. */
  readonly longContext?:
    (ModelPriceTier & { readonly aboveInputTokens: number }) | null;
}

/** A model call's tokens. `input` excludes the tokens read from or written to the cache. */
export interface ModelUsageCounts {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  /** The part of `cacheWrite` with one-hour retention, which providers bill at twice the input rate. */
  readonly cacheWrite1h?: number | undefined;
  /** The part of `cacheWrite` with twelve-hour retention, which providers bill at 2.5× the input rate. */
  readonly cacheWrite12h?: number | undefined;
}

/** A cost split by the kind of token, in millionths of a USD. */
export interface ModelCostByKind {
  readonly inputMicrounits: number;
  readonly cacheReadMicrounits: number;
  readonly cacheWriteMicrounits: number;
  readonly outputMicrounits: number;
}

export interface ModelCallCost {
  /** Millionths of a USD. */
  readonly costMicrounits: number;
  readonly costByKind: ModelCostByKind;
  readonly tier: ModelPriceTier;
  readonly longContext: boolean;
}

/**
 * Prices one model call. A rate per million tokens is also the cost in
 * microunits per token, so no conversion is involved.
 */
export function priceModelCall(
  rates: ModelPriceRates,
  usage: ModelUsageCounts,
): ModelCallCost {
  const inputSize = usage.input + usage.cacheRead + usage.cacheWrite;
  const longContext =
    rates.longContext != null && inputSize > rates.longContext.aboveInputTokens;
  const tier: ModelPriceTier = longContext ? rates.longContext! : rates;
  const longWrite1h = usage.cacheWrite1h ?? 0;
  const longWrite12h = usage.cacheWrite12h ?? 0;
  const shortWrite = Math.max(0, usage.cacheWrite - longWrite1h - longWrite12h);
  const input = usage.input * tier.inputUsdPerMillion;
  const output = usage.output * tier.outputUsdPerMillion;
  const cacheRead = usage.cacheRead * tier.cachedInputUsdPerMillion;
  const cacheWrite =
    shortWrite * tier.cacheWriteUsdPerMillion +
    longWrite1h * tier.inputUsdPerMillion * 2 +
    longWrite12h * tier.inputUsdPerMillion * 2.5;
  return {
    costMicrounits: Math.round(input + output + cacheRead + cacheWrite),
    costByKind: {
      inputMicrounits: Math.round(input),
      cacheReadMicrounits: Math.round(cacheRead),
      cacheWriteMicrounits: Math.round(cacheWrite),
      outputMicrounits: Math.round(output),
    },
    tier,
    longContext,
  };
}

export type ModelCallUsage = ModelUsageCounts & {
  readonly cost: {
    readonly input: number;
    readonly output: number;
    readonly cacheRead: number;
    readonly cacheWrite: number;
    readonly total: number;
    readonly totalFromProvider?: boolean;
  };
};

export function modelCallCost(
  usage: ModelCallUsage,
  model: string,
  price: { id: string; rates: ModelPriceRates } | null,
  promptCacheTtl?: string | null,
  catalogRates?: ModelPriceRates | null,
  longRetention = false,
): { costMicrounits: number; snapshot: Record<string, PublicValue> } {
  const ttl = promptCacheTtl ?? null;
  const ttlSnapshot = ttl ? { cacheWriteTtl: ttl } : {};
  // Record 5m/1h write tokens when pi-ai's Anthropic/Bedrock adapter exposed a
  // numeric cacheWrite1h: non-zero 1h writes are always explicitly provider-
  // reported, and default-TTL (null) calls on Anthropic/Bedrock write at 5m
  // unless PI_CACHE_RETENTION=long overrode pi-ai's default retention.
  // Omit the split when retention may be long and cacheWrite1h is 0 so proxies
  // that strip Anthropic's cache_creation object are not misclassified as 5m.
  const hasConfirmedWriteSplit =
    usage.cacheWrite > 0 &&
    typeof usage.cacheWrite1h === "number" &&
    Number.isFinite(usage.cacheWrite1h) &&
    (usage.cacheWrite1h > 0 || (ttl === null && !longRetention));
  const confirmedWriteSplitSnapshot: Record<string, number> =
    hasConfirmedWriteSplit
      ? (() => {
          const cacheWrite1hTokens = Math.min(
            usage.cacheWrite,
            Math.max(0, Math.round(usage.cacheWrite1h!)),
          );
          const cacheWrite5mTokens = Math.max(
            0,
            usage.cacheWrite - cacheWrite1hTokens,
          );
          return { cacheWrite5mTokens, cacheWrite1hTokens };
        })()
      : {};
  const needs1hAdjustment =
    ttl === "1h" && usage.cacheWrite > 0 && (usage.cacheWrite1h ?? 0) === 0;
  const needs12hAdjustment =
    ttl === "12h" && usage.cacheWrite > 0 && (usage.cacheWrite12h ?? 0) === 0;
  const adjustedUsage: ModelUsageCounts = needs1hAdjustment
    ? { ...usage, cacheWrite1h: usage.cacheWrite }
    : needs12hAdjustment
      ? { ...usage, cacheWrite12h: usage.cacheWrite }
      : usage;
  if (price) {
    const { costMicrounits, costByKind, tier, longContext } = priceModelCall(
      price.rates,
      adjustedUsage,
    );
    return {
      costMicrounits,
      snapshot: {
        model,
        source: "preset_price",
        costByKind: { ...costByKind },
        priceId: price.id,
        inputUsdPerMillion: tier.inputUsdPerMillion,
        cachedInputUsdPerMillion: tier.cachedInputUsdPerMillion,
        cacheWriteUsdPerMillion: tier.cacheWriteUsdPerMillion,
        outputUsdPerMillion: tier.outputUsdPerMillion,
        longContext,
        ...ttlSnapshot,
        ...confirmedWriteSplitSnapshot,
      },
    };
  }
  if (usage.cost.totalFromProvider === true) {
    const costMicrounits = Math.round(usage.cost.total * 1_000_000);
    if (costMicrounits === 0)
      return {
        costMicrounits,
        snapshot: {
          model,
          source: "none",
          ...ttlSnapshot,
          ...confirmedWriteSplitSnapshot,
        },
      };
    // Provider-reported billing gives the total without per-kind splits.
    return {
      costMicrounits,
      snapshot: {
        model,
        source: "catalog",
        ...ttlSnapshot,
        ...confirmedWriteSplitSnapshot,
      },
    };
  }
  if ((needs1hAdjustment || needs12hAdjustment) && catalogRates) {
    const { costMicrounits, costByKind, tier } = priceModelCall(
      catalogRates,
      adjustedUsage,
    );
    if (costMicrounits === 0)
      return {
        costMicrounits,
        snapshot: {
          model,
          source: "none",
          ...ttlSnapshot,
          ...confirmedWriteSplitSnapshot,
        },
      };
    return {
      costMicrounits,
      snapshot: {
        model,
        source: "catalog",
        costByKind: { ...costByKind },
        inputUsdPerMillion: tier.inputUsdPerMillion,
        ...ttlSnapshot,
        ...confirmedWriteSplitSnapshot,
      },
    };
  }
  const adjustedCacheWriteCost =
    needs12hAdjustment && usage.input > 0 && usage.cost.input > 0
      ? usage.cacheWrite * (usage.cost.input / usage.input) * 2.5
      : needs1hAdjustment && usage.input > 0 && usage.cost.input > 0
        ? usage.cacheWrite * (usage.cost.input / usage.input) * 2
        : needs12hAdjustment && usage.cost.cacheWrite > 0
          ? usage.cost.cacheWrite * 2
          : needs1hAdjustment && usage.cost.cacheWrite > 0
            ? usage.cost.cacheWrite * 1.6
            : usage.cost.cacheWrite;
  const adjustedTotalCost =
    usage.cost.total + (adjustedCacheWriteCost - usage.cost.cacheWrite);
  const costMicrounits = Math.round(adjustedTotalCost * 1_000_000);
  if (costMicrounits === 0)
    return {
      costMicrounits,
      snapshot: {
        model,
        source: "none",
        ...ttlSnapshot,
        ...confirmedWriteSplitSnapshot,
      },
    };
  // Record the exact unrounded input rate (USD per 1M tokens) so the SQL
  // rollup's cache-savings calculation does not amplify microunit rounding
  // errors when uncached input_tokens is tiny (common with prompt caching).
  // Fall back to the catalog tier when usage.input or usage.cost.input is 0.
  const inputUsdPerMillion =
    usage.input > 0 && usage.cost.input > 0
      ? (usage.cost.input / usage.input) * 1_000_000
      : catalogRates
        ? priceModelCall(catalogRates, adjustedUsage).tier.inputUsdPerMillion
        : undefined;
  return {
    costMicrounits,
    snapshot: {
      model,
      source: "catalog",
      // The catalog's parts, so a cost from it splits by kind too.
      costByKind: {
        inputMicrounits: Math.round(usage.cost.input * 1_000_000),
        cacheReadMicrounits: Math.round(usage.cost.cacheRead * 1_000_000),
        cacheWriteMicrounits: Math.round(adjustedCacheWriteCost * 1_000_000),
        outputMicrounits: Math.round(usage.cost.output * 1_000_000),
      },
      ...(inputUsdPerMillion !== undefined ? { inputUsdPerMillion } : {}),
      ...ttlSnapshot,
      ...confirmedWriteSplitSnapshot,
    },
  };
}
