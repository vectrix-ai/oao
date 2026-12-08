import assert from "node:assert/strict";
import test from "node:test";
import type { Queryable } from "@oao/db-postgres";
import { modelCallPricing } from "../src/index.js";

const dispatch = {
  organization_id: "11111111-1111-4111-8111-111111111111",
  project_id: "22222222-2222-4222-8222-222222222222",
  run_id: "33333333-3333-4333-8333-333333333333",
} as Parameters<typeof modelCallPricing>[1];
const usage = {
  input: 14,
  output: 1_052,
  cacheRead: 85_753,
  cacheWrite: 26_232,
  cost: {
    input: 0.1,
    output: 0.2,
    cacheRead: 0.05,
    cacheWrite: 0.15,
    total: 0.5,
  },
};

function database(rows: readonly unknown[]): Queryable {
  return {
    query: () => Promise.resolve({ rows }) as ReturnType<Queryable["query"]>,
  };
}

const presetPrice = {
  id: "44444444-4444-4444-8444-444444444444",
  input_usd_per_million: 2,
  cached_input_usd_per_million: 0.1,
  cache_write_usd_per_million: 2.5,
  output_usd_per_million: 10,
  long_context_above_input_tokens: null,
  long_context_input_usd_per_million: null,
  long_context_cached_input_usd_per_million: null,
  long_context_cache_write_usd_per_million: null,
  long_context_output_usd_per_million: null,
};

test("the preset's price wins over the catalog, and its rates are recorded", async () => {
  const pricing = await modelCallPricing(
    database([presetPrice]),
    dispatch,
    usage,
    new Date(),
    "gpt-6.1-sol",
  );
  assert.equal(pricing.costMicrounits, 84_703);
  assert.deepEqual(pricing.snapshot, {
    model: "gpt-6.1-sol",
    source: "preset_price",
    costByKind: {
      inputMicrounits: 28,
      cacheReadMicrounits: 8_575,
      cacheWriteMicrounits: 65_580,
      outputMicrounits: 10_520,
    },
    priceId: presetPrice.id,
    inputUsdPerMillion: 2,
    cachedInputUsdPerMillion: 0.1,
    cacheWriteUsdPerMillion: 2.5,
    outputUsdPerMillion: 10,
    longContext: false,
  });
  // The column's safety check refuses any key that names tokens.
  assert.doesNotMatch(JSON.stringify(Object.keys(pricing.snapshot)), /token/iu);
});

test("records the long-context rates when a call is above the threshold", async () => {
  const pricing = await modelCallPricing(
    database([
      {
        ...presetPrice,
        long_context_above_input_tokens: "100000",
        long_context_input_usd_per_million: 4,
        long_context_cached_input_usd_per_million: 0.2,
        long_context_cache_write_usd_per_million: 5,
        long_context_output_usd_per_million: 15,
      },
    ]),
    dispatch,
    usage,
    new Date(),
    "gpt-6.1-sol",
  );
  assert.equal(pricing.snapshot.longContext, true);
  assert.equal(pricing.snapshot.outputUsdPerMillion, 15);
});

test("falls back to the catalog's cost without a preset price", async () => {
  const pricing = await modelCallPricing(
    database([]),
    dispatch,
    usage,
    new Date(),
    "gpt-6.1-sol",
  );
  assert.equal(pricing.costMicrounits, 500_000);
  assert.deepEqual(pricing.snapshot, {
    model: "gpt-6.1-sol",
    source: "catalog",
    costByKind: {
      inputMicrounits: 100_000,
      cacheReadMicrounits: 50_000,
      cacheWriteMicrounits: 150_000,
      outputMicrounits: 200_000,
    },
    inputUsdPerMillion: (usage.cost.input / usage.input) * 1_000_000,
  });
});

test("records unrounded inputUsdPerMillion for small uncached input alongside large cache reads", async () => {
  // 1 uncached input token at $0.60/M rounds to 1 microunit ($1.00/M if derived
  // from rounded inputMicrounits), which would skew savings on 100k cached tokens
  // by 40,000 microunits. Storing the unrounded rate keeps savings exact.
  const pricing = await modelCallPricing(
    database([]),
    dispatch,
    {
      input: 1,
      output: 100,
      cacheRead: 100_000,
      cacheWrite: 0,
      cost: {
        input: 0.0000006,
        output: 0.0003,
        cacheRead: 0.006,
        cacheWrite: 0,
        total: 0.0063006,
      },
    },
    new Date(),
    "anthropic/claude-haiku-4.5",
    "1h",
  );
  assert.equal(pricing.snapshot.source, "catalog");
  assert.equal(pricing.snapshot.cacheWriteTtl, "1h");
  assert.ok(
    Math.abs((pricing.snapshot.inputUsdPerMillion as number) - 0.6) < 1e-9,
  );
});

test("says so when nothing can price the call", async () => {
  const pricing = await modelCallPricing(
    database([]),
    dispatch,
    {
      ...usage,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    new Date(),
    "@preset/example-preset",
  );
  assert.equal(pricing.costMicrounits, 0);
  assert.equal(pricing.snapshot.source, "none");
});

test("prices extended 1h and 12h cache writes and records cacheWriteTtl in the snapshot", async () => {
  // 1h without a provider split attributes all cache writes to 2x input rate.
  const oneHour = await modelCallPricing(
    database([presetPrice]),
    dispatch,
    usage,
    new Date(),
    "anthropic/claude-sonnet-4.6",
    "1h",
  );
  // 14*2 + 1052*10 + 85753*0.1 + 26232*(2*2)
  assert.equal(oneHour.costMicrounits, 124_051);
  assert.equal(oneHour.snapshot.cacheWriteTtl, "1h");

  // When the provider already reports cacheWrite1h, respect that split.
  const splitOneHour = await modelCallPricing(
    database([presetPrice]),
    dispatch,
    { ...usage, cacheWrite1h: 10_000 },
    new Date(),
    "anthropic/claude-sonnet-4.6",
    "1h",
  );
  // 14*2 + 1052*10 + 85753*0.1 + 16232*2.5 + 10000*4
  assert.equal(splitOneHour.costMicrounits, 99_703);
  assert.equal(splitOneHour.snapshot.cacheWriteTtl, "1h");

  // 12h prices cache writes at 2.5x input rate.
  const twelveHour = await modelCallPricing(
    database([presetPrice]),
    dispatch,
    usage,
    new Date(),
    "openai/gpt-6.1-sol",
    "12h",
  );
  // 14*2 + 1052*10 + 85753*0.1 + 26232*(2*2.5)
  assert.equal(twelveHour.costMicrounits, 150_283);
  assert.equal(twelveHour.snapshot.cacheWriteTtl, "12h");

  // Catalog-priced 12h uses the selected tier's input rate when catalogRates
  // are supplied (for example GPT-6 Cyber long-context: $40/M input, $25/M
  // short cache write -> $100/M for 12h, not 2x $25/M = $50/M).
  const cyberRates = {
    inputUsdPerMillion: 20,
    cachedInputUsdPerMillion: 2,
    cacheWriteUsdPerMillion: 25,
    outputUsdPerMillion: 100,
    longContext: {
      aboveInputTokens: 272_000,
      inputUsdPerMillion: 40,
      cachedInputUsdPerMillion: 4,
      cacheWriteUsdPerMillion: 25,
      outputUsdPerMillion: 150,
    },
  };
  const catalogCyberLongContext = await modelCallPricing(
    database([]),
    dispatch,
    {
      input: 100_000,
      output: 1_000,
      cacheRead: 100_000,
      cacheWrite: 100_000,
      cost: {
        input: 4,
        output: 0.15,
        cacheRead: 0.4,
        cacheWrite: 2.5,
        total: 7.05,
      },
    },
    new Date(),
    "gpt-6-cyber",
    "12h",
    cyberRates,
  );
  // Long-context (>272k): 100k*$40 + 1k*$150 + 100k*$4 + 100k*(2.5*$40)
  // = 4,000,000 + 150,000 + 400,000 + 10,000,000 = 14,550,000 microunits
  assert.equal(catalogCyberLongContext.costMicrounits, 14_550_000);
  assert.equal(catalogCyberLongContext.snapshot.cacheWriteTtl, "12h");
  assert.equal(
    (catalogCyberLongContext.snapshot.costByKind as Record<string, number>)
      .cacheWriteMicrounits,
    10_000_000,
  );

  // Catalog-priced 12h without catalogRates still computes from tier input rate
  // when input > 0, or falls back to 2x cacheWrite cost when input === 0.
  const catalogTwelveHour = await modelCallPricing(
    database([]),
    dispatch,
    { ...usage, input: 0, cost: { ...usage.cost, input: 0, total: 0.4 } },
    new Date(),
    "openai/gpt-6.1-sol",
    "12h",
  );
  assert.equal(catalogTwelveHour.costMicrounits, 550_000);
  assert.equal(catalogTwelveHour.snapshot.cacheWriteTtl, "12h");
  assert.equal(
    (catalogTwelveHour.snapshot.costByKind as Record<string, number>)
      .cacheWriteMicrounits,
    300_000,
  );

  // Catalog-priced 1h scales cacheWrite cost by 1.6x (2x / 1.25x) when pi saw
  // no split and no catalogRates or input rate is available.
  const catalogOneHour = await modelCallPricing(
    database([]),
    dispatch,
    { ...usage, input: 0, cost: { ...usage.cost, input: 0, total: 0.4 } },
    new Date(),
    "anthropic/claude-sonnet-4.6",
    "1h",
  );
  assert.equal(catalogOneHour.costMicrounits, 490_000);
  assert.equal(catalogOneHour.snapshot.cacheWriteTtl, "1h");

  // When OpenRouter supplies the billed total, skip TTL scaling and omit
  // catalog-estimated costByKind so usage breakdowns never diverge from total.
  const providerTotal = await modelCallPricing(
    database([]),
    dispatch,
    {
      ...usage,
      cost: { ...usage.cost, total: 0.77, totalFromProvider: true },
    },
    new Date(),
    "openai/gpt-6.1-sol",
    "12h",
  );
  assert.equal(providerTotal.costMicrounits, 770_000);
  assert.equal(providerTotal.snapshot.costByKind, undefined);
  assert.equal(providerTotal.snapshot.cacheWriteTtl, "12h");
});

test("records provider-confirmed 5m/1h cache write tokens without misclassifying omitted 1h splits", async () => {
  const previousRetention = process.env.PI_CACHE_RETENTION;
  delete process.env.PI_CACHE_RETENTION;
  try {
    const confirmed1h = await modelCallPricing(
      database([presetPrice]),
      dispatch,
      { ...usage, cacheWrite1h: 10_000 },
      new Date(),
      "anthropic/claude-sonnet-4.6",
      "1h",
    );
    assert.equal(confirmed1h.snapshot.cacheWrite1hTokens, 10_000);
    assert.equal(confirmed1h.snapshot.cacheWrite5mTokens, 16_232);

    const confirmed5mDefault = await modelCallPricing(
      database([presetPrice]),
      dispatch,
      { ...usage, cacheWrite1h: 0 },
      new Date(),
      "anthropic/claude-sonnet-4.6",
      null,
    );
    assert.equal(confirmed5mDefault.snapshot.cacheWrite1hTokens, 0);
    assert.equal(confirmed5mDefault.snapshot.cacheWrite5mTokens, 26_232);

    // When ttl is "1h" and cacheWrite1h is 0 (for example a proxy that omitted
    // Anthropic's cache_creation breakdown), do not misreport writes as 5m.
    const unconfirmed1h = await modelCallPricing(
      database([presetPrice]),
      dispatch,
      { ...usage, cacheWrite1h: 0 },
      new Date(),
      "anthropic/claude-sonnet-4.6",
      "1h",
    );
    assert.equal(unconfirmed1h.snapshot.cacheWrite1hTokens, undefined);
    assert.equal(unconfirmed1h.snapshot.cacheWrite5mTokens, undefined);

    // When PI_CACHE_RETENTION=long overrides pi-ai's default retention, a zero
    // cacheWrite1h on a default-TTL call must likewise stay unclassified.
    process.env.PI_CACHE_RETENTION = "long";
    const envLongDefault = await modelCallPricing(
      database([presetPrice]),
      dispatch,
      { ...usage, cacheWrite1h: 0 },
      new Date(),
      "anthropic/claude-sonnet-4.6",
      null,
    );
    assert.equal(envLongDefault.snapshot.cacheWrite1hTokens, undefined);
    assert.equal(envLongDefault.snapshot.cacheWrite5mTokens, undefined);
  } finally {
    if (previousRetention === undefined) delete process.env.PI_CACHE_RETENTION;
    else process.env.PI_CACHE_RETENTION = previousRetention;
  }
});
