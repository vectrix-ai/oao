import assert from "node:assert/strict";
import test from "node:test";
import { DevelopmentAuthAdapter } from "@oao/auth-core";
import type { PgPool } from "@oao/db-postgres";
import { ProviderCredentialCipher } from "@oao/provider-credentials";
import { createApiApp, type ModelCatalogPort } from "../../src/app.js";
import { PostgresApiStore } from "../../src/store.js";
import type { RuntimeCommandPort } from "../../src/runtime-commands.js";

const unusedRuntimeCommands: RuntimeCommandPort = {
  enqueue: async () => {
    throw new Error("runtime commands are not expected in this unit test");
  },
};

const catalog: ModelCatalogPort = {
  deploymentPresets: [{ key: "local-default", model: "fake/deterministic" }],
  listCatalog: () => [
    {
      providerType: "openrouter",
      model: "openrouter/anthropic/claude-sonnet-4.6",
      catalogId: "anthropic/claude-sonnet-4.6",
      name: "Claude Sonnet 4.6",
      contextWindow: 200_000,
      maxOutputTokens: 64_000,
      reasoning: true,
    },
    {
      providerType: "openai",
      model: "openai/gpt-5.6-terra",
      catalogId: "gpt-5.6-terra",
      name: "GPT-5.6 Terra",
      contextWindow: 1_050_000,
      maxOutputTokens: 128_000,
      reasoning: true,
    },
    {
      providerType: "openai",
      model: "openai/gpt-6-astra",
      catalogId: "gpt-6-astra",
      name: "GPT-6 Astra",
      contextWindow: 1_050_000,
      maxOutputTokens: 128_000,
      reasoning: true,
      thinkingCanBeDisabled: false,
      effortLevels: ["low", "medium", "high", "xhigh", "max"],
    },
    {
      providerType: "openai",
      model: "openai/gpt-7-future",
      catalogId: "gpt-7-future",
      name: "gpt-7-future",
      runtimeSupported: false,
      contextWindow: null,
      maxOutputTokens: null,
      reasoning: true,
    },
    {
      providerType: "anthropic",
      model: "anthropic/claude-sonnet-5",
      catalogId: "claude-sonnet-5",
      name: "Claude Sonnet 5",
      contextWindow: 1_000_000,
      maxOutputTokens: 128_000,
      reasoning: true,
      adaptiveThinking: true,
      thinkingCanBeDisabled: true,
      effortLevels: ["low", "medium", "high", "xhigh", "max"],
    },
    {
      providerType: "xai",
      model: "xai/grok-4.6",
      catalogId: "grok-4.6",
      name: "Grok 4.6",
      contextWindow: 500_000,
      maxOutputTokens: null,
      reasoning: true,
      adaptiveThinking: false,
      thinkingCanBeDisabled: false,
      effortLevels: ["low", "medium", "high", "xhigh"],
    },
  ],
  isApprovedModel: (model) =>
    model === "openrouter/anthropic/claude-sonnet-4.6" ||
    model === "openai/gpt-5.6-terra" ||
    model === "anthropic/claude-sonnet-5" ||
    model === "xai/grok-4.6" ||
    model === "bedrock/eu.anthropic.claude-sonnet-5" ||
    model === "openrouter-eu/anthropic/claude-sonnet-4.6",
};
const credentialCipher = new ProviderCredentialCipher(Buffer.alloc(32, 3));
const organizationId = "00000000-0000-4000-8000-000000000001";
const projectId = "00000000-0000-4000-8000-000000000002";
const providerId = "00000000-0000-4000-8000-000000000077";
const encryptedProviderKey = credentialCipher.encrypt("sk-openrouter-live", {
  organizationId,
  providerId,
  providerType: "openrouter",
  keyVersion: 1,
});
const defaultProviderRow = {
  id: providerId,
  provider_type: "openrouter",
  encrypted_api_key: encryptedProviderKey.ciphertext,
  encryption_nonce: encryptedProviderKey.nonce,
  encryption_tag: encryptedProviderKey.tag,
  encryption_key_version: encryptedProviderKey.keyVersion,
};
const encryptedOpenAIProviderKey = credentialCipher.encrypt("sk-openai-live", {
  organizationId,
  providerId,
  providerType: "openai",
  keyVersion: 1,
});
const openAIProviderRow = {
  id: providerId,
  provider_type: "openai",
  encrypted_api_key: encryptedOpenAIProviderKey.ciphertext,
  encryption_nonce: encryptedOpenAIProviderKey.nonce,
  encryption_tag: encryptedOpenAIProviderKey.tag,
  encryption_key_version: encryptedOpenAIProviderKey.keyVersion,
};
const encryptedAnthropicProviderKey = credentialCipher.encrypt(
  "sk-ant-api-live",
  {
    organizationId,
    providerId,
    providerType: "anthropic",
    keyVersion: 1,
  },
);
const anthropicProviderRow = {
  id: providerId,
  provider_type: "anthropic",
  encrypted_api_key: encryptedAnthropicProviderKey.ciphertext,
  encryption_nonce: encryptedAnthropicProviderKey.nonce,
  encryption_tag: encryptedAnthropicProviderKey.tag,
  encryption_key_version: encryptedAnthropicProviderKey.keyVersion,
};
const encryptedXAIProviderKey = credentialCipher.encrypt("xai-api-live", {
  organizationId,
  providerId,
  providerType: "xai",
  keyVersion: 1,
});
const xaiProviderRow = {
  id: providerId,
  provider_type: "xai",
  encrypted_api_key: encryptedXAIProviderKey.ciphertext,
  encryption_nonce: encryptedXAIProviderKey.nonce,
  encryption_tag: encryptedXAIProviderKey.tag,
  encryption_key_version: encryptedXAIProviderKey.keyVersion,
};
const encryptedBedrockProviderKey = credentialCipher.encrypt(
  "bedrock-api-live",
  {
    organizationId,
    providerId,
    providerType: "bedrock",
    keyVersion: 1,
  },
);
const bedrockProviderRow = {
  id: providerId,
  provider_type: "bedrock",
  encrypted_api_key: encryptedBedrockProviderKey.ciphertext,
  encryption_nonce: encryptedBedrockProviderKey.nonce,
  encryption_tag: encryptedBedrockProviderKey.tag,
  encryption_key_version: encryptedBedrockProviderKey.keyVersion,
};
const encryptedOpenRouterEuProviderKey = credentialCipher.encrypt(
  "sk-openrouter-eu-live",
  {
    organizationId,
    providerId,
    providerType: "openrouter-eu",
    keyVersion: 1,
  },
);
const openRouterEuProviderRow = {
  id: providerId,
  provider_type: "openrouter-eu",
  encrypted_api_key: encryptedOpenRouterEuProviderKey.ciphertext,
  encryption_nonce: encryptedOpenRouterEuProviderKey.nonce,
  encryption_tag: encryptedOpenRouterEuProviderKey.tag,
  encryption_key_version: encryptedOpenRouterEuProviderKey.keyVersion,
};

interface QueryLog {
  readonly text: string;
  readonly values: readonly unknown[];
}

/**
 * Records every statement so a test can assert tenant scoping without a live
 * database. Membership, idempotency, and preset lookups return empty results
 * unless a route needs a specific shape.
 */
function recordingPool(
  rowsByFragment: Readonly<Record<string, unknown[]>> = {},
) {
  const queries: QueryLog[] = [];
  const pool = {
    connect: async () => ({
      query: async (text: string, values: readonly unknown[] = []) => {
        queries.push({ text, values });
        if (/^(?:BEGIN|COMMIT|ROLLBACK)/u.test(text.trim()))
          return { rowCount: 0, rows: [] };
        if (text.includes("set_tenant_context"))
          return { rowCount: 0, rows: [] };
        // The signed-in user is a member of no other project.
        if (text.includes("FROM oao.principals p"))
          return { rowCount: 0, rows: [] };
        if (text.includes("oao.project_members"))
          return { rowCount: 1, rows: [{ ok: 1 }] };
        for (const [fragment, rows] of Object.entries(rowsByFragment))
          if (text.includes(fragment)) return { rowCount: rows.length, rows };
        return { rowCount: 0, rows: [] };
      },
      release: () => undefined,
    }),
    query: async (text: string, values: readonly unknown[] = []) => {
      queries.push({ text, values });
      return { rowCount: 0, rows: [] };
    },
  } as unknown as PgPool;
  return { pool, queries };
}

async function authenticate(
  app: ReturnType<typeof createApiApp>,
): Promise<{ readonly cookie: string; readonly projectId: string }> {
  const login = await app.request("/v1/auth/development/login", {
    method: "POST",
  });
  const setCookie = login.headers.get("set-cookie") ?? "";
  const match = /(?:^|,\s*)oao_session=([^;]*)/u.exec(setCookie);
  assert.ok(match?.[1]);
  const body = (await login.json()) as {
    readonly principal: { readonly projectId: string };
  };
  return {
    cookie: `oao_session=${match[1]}`,
    projectId: body.principal.projectId,
  };
}

function app(
  input: {
    readonly catalog?: ModelCatalogPort;
    readonly rows?: Readonly<Record<string, unknown[]>>;
    readonly encryptionConfigured?: boolean;
  } = {},
) {
  const { pool, queries } = recordingPool({
    "FROM oao.project_model_providers": [defaultProviderRow],
    ...input.rows,
  });
  return {
    queries,
    app: createApiApp({
      store: new PostgresApiStore(pool, "unit-test-api-key-pepper"),
      auth: new DevelopmentAuthAdapter(),
      runtimeCommands: unusedRuntimeCommands,
      activeModelPresetKeys: new Set(["local-default"]),
      ...(input.encryptionConfigured === false ? {} : { credentialCipher }),
      ...(input.catalog === undefined ? {} : { modelCatalog: input.catalog }),
      authConfiguration: {
        provider: "development",
        appOrigins: ["http://localhost"],
        appOrigin: "http://localhost",
        callbackUri: "http://localhost/v1/auth/callback",
        cookieSecure: false,
      },
    }),
  };
}

function createRequest(
  cookie: string,
  body: Readonly<Record<string, unknown>>,
  key = "preset-1",
): RequestInit {
  return {
    method: "POST",
    headers: {
      cookie,
      origin: "http://localhost",
      "content-type": "application/json",
      "idempotency-key": key,
    },
    body: JSON.stringify(body),
  };
}

const validPreset = {
  key: "claude-sonnet-4-6-zdr-v1",
  displayName: "Claude Sonnet 4.6 (zero retention)",
  providerId,
  model: "openrouter/anthropic/claude-sonnet-4.6",
  routing: { zeroDataRetention: true, providerAllowlist: ["anthropic"] },
};

test("model preset routes are scoped to the principal's project", async () => {
  const harness = app({ catalog });
  const foreignProject = "/v1/projects/00000000-0000-4000-8000-000000000099";
  // A project the user is not a member of is refused before any preset is
  // read, with and without an established session.
  assert.equal(
    (await harness.app.request(`${foreignProject}/model-presets`)).status,
    403,
  );
  assert.equal(
    (await harness.app.request(`${foreignProject}/model-catalog`)).status,
    403,
  );
  const { cookie } = await authenticate(harness.app);
  assert.equal(
    (
      await harness.app.request(`${foreignProject}/model-presets`, {
        headers: { cookie },
      })
    ).status,
    403,
  );
  assert.equal(
    harness.queries.filter((query) =>
      query.text.includes("project_model_presets"),
    ).length,
    0,
  );
});

test("preset listing includes deployment presets and encryption state", async () => {
  const harness = app({ catalog });
  const { cookie, projectId } = await authenticate(harness.app);
  const response = await harness.app.request(
    `/v1/projects/${projectId}/model-presets`,
    { headers: { cookie } },
  );
  assert.equal(response.status, 200);
  const body = (await response.json()) as {
    readonly data: readonly Record<string, unknown>[];
    readonly credentialEncryptionConfigured: boolean;
  };
  assert.equal(body.credentialEncryptionConfigured, true);
  assert.deepEqual(
    body.data.map((preset) => preset.key),
    ["local-default"],
  );
  assert.equal(body.data[0]?.origin, "deployment");
  assert.equal(body.data[0]?.model, "fake/deterministic");
  const listing = harness.queries.find((query) =>
    query.text.includes("FROM oao.project_model_presets"),
  );
  assert.ok(listing);
  assert.equal(listing.values[1], projectId);
});

test("catalog listing exposes only safe metadata", async () => {
  const harness = app({ catalog });
  const { cookie, projectId } = await authenticate(harness.app);
  const response = await harness.app.request(
    `/v1/projects/${projectId}/model-catalog?providerId=${validPreset.providerId}`,
    { headers: { cookie } },
  );
  assert.equal(response.status, 200);
  const text = await response.text();
  assert.match(text, /anthropic\/claude-sonnet-4\.6/u);
  assert.doesNotMatch(text, /apiKey|authorization|OPENROUTER_API_KEY/iu);

  const filtered = await harness.app.request(
    `/v1/projects/${projectId}/model-catalog?providerId=${validPreset.providerId}&search=nothing-matches`,
    { headers: { cookie } },
  );
  assert.deepEqual((await filtered.json()).data, []);
});

test("OpenRouter catalog lookup uses the decrypted project provider key", async () => {
  let observedApiKey: string | undefined;
  const liveCatalog: ModelCatalogPort = {
    ...catalog,
    listCatalog: (input) => {
      observedApiKey = input?.apiKey;
      return catalog.listCatalog(input);
    },
  };
  const harness = app({ catalog: liveCatalog });
  const { cookie, projectId } = await authenticate(harness.app);
  const response = await harness.app.request(
    `/v1/projects/${projectId}/model-catalog?providerId=${validPreset.providerId}`,
    { headers: { cookie } },
  );
  assert.equal(response.status, 200);
  assert.equal(observedApiKey, "sk-openrouter-live");
});

test("OpenAI catalog lookup uses the decrypted project provider key", async () => {
  let observedApiKey: string | undefined;
  let observedProviderType: string | undefined;
  const liveCatalog: ModelCatalogPort = {
    ...catalog,
    listCatalog: (input) => {
      observedApiKey = input?.apiKey;
      observedProviderType = input?.providerType;
      return catalog.listCatalog(input);
    },
  };
  const harness = app({
    catalog: liveCatalog,
    rows: { "FROM oao.project_model_providers": [openAIProviderRow] },
  });
  const { cookie, projectId } = await authenticate(harness.app);
  const response = await harness.app.request(
    `/v1/projects/${projectId}/model-catalog?providerId=${providerId}`,
    { headers: { cookie } },
  );
  assert.equal(response.status, 200);
  assert.equal(observedProviderType, "openai");
  assert.equal(observedApiKey, "sk-openai-live");
});

test("Anthropic catalog lookup uses the decrypted project provider key", async () => {
  let observedApiKey: string | undefined;
  let observedProviderType: string | undefined;
  const liveCatalog: ModelCatalogPort = {
    ...catalog,
    listCatalog: (input) => {
      observedApiKey = input?.apiKey;
      observedProviderType = input?.providerType;
      return catalog.listCatalog(input);
    },
  };
  const harness = app({
    catalog: liveCatalog,
    rows: { "FROM oao.project_model_providers": [anthropicProviderRow] },
  });
  const { cookie, projectId } = await authenticate(harness.app);
  const response = await harness.app.request(
    `/v1/projects/${projectId}/model-catalog?providerId=${providerId}`,
    { headers: { cookie } },
  );
  assert.equal(response.status, 200);
  assert.equal(observedProviderType, "anthropic");
  assert.equal(observedApiKey, "sk-ant-api-live");
});

test("xAI catalog lookup uses the decrypted project provider key", async () => {
  let observedApiKey: string | undefined;
  let observedProviderType: string | undefined;
  const liveCatalog: ModelCatalogPort = {
    ...catalog,
    listCatalog: (input) => {
      observedApiKey = input?.apiKey;
      observedProviderType = input?.providerType;
      return catalog.listCatalog(input);
    },
  };
  const harness = app({
    catalog: liveCatalog,
    rows: { "FROM oao.project_model_providers": [xaiProviderRow] },
  });
  const { cookie, projectId } = await authenticate(harness.app);
  const response = await harness.app.request(
    `/v1/projects/${projectId}/model-catalog?providerId=${providerId}`,
    { headers: { cookie } },
  );
  assert.equal(response.status, 200);
  assert.equal(observedProviderType, "xai");
  assert.equal(observedApiKey, "xai-api-live");
});

test("OpenRouter EU catalog lookup uses the decrypted project provider key", async () => {
  let observedApiKey: string | undefined;
  let observedProviderType: string | undefined;
  const liveCatalog: ModelCatalogPort = {
    ...catalog,
    listCatalog: (input) => {
      observedApiKey = input?.apiKey;
      observedProviderType = input?.providerType;
      return catalog.listCatalog(input);
    },
  };
  const harness = app({
    catalog: liveCatalog,
    rows: { "FROM oao.project_model_providers": [openRouterEuProviderRow] },
  });
  const { cookie, projectId } = await authenticate(harness.app);
  const response = await harness.app.request(
    `/v1/projects/${projectId}/model-catalog?providerId=${providerId}`,
    { headers: { cookie } },
  );
  assert.equal(response.status, 200);
  assert.equal(observedProviderType, "openrouter-eu");
  assert.equal(observedApiKey, "sk-openrouter-eu-live");
});

test("Bedrock catalog lookup never decrypts the provider key", async () => {
  let observedApiKey: string | undefined;
  let observedProviderType: string | undefined;
  const staticCatalog: ModelCatalogPort = {
    ...catalog,
    listCatalog: (input) => {
      observedApiKey = input?.apiKey;
      observedProviderType = input?.providerType;
      return catalog.listCatalog(input);
    },
  };
  const harness = app({
    catalog: staticCatalog,
    encryptionConfigured: false,
    rows: { "FROM oao.project_model_providers": [bedrockProviderRow] },
  });
  const { cookie, projectId } = await authenticate(harness.app);
  const response = await harness.app.request(
    `/v1/projects/${projectId}/model-catalog?providerId=${providerId}`,
    { headers: { cookie } },
  );
  assert.equal(response.status, 200);
  assert.equal(observedProviderType, "bedrock");
  assert.equal(observedApiKey, undefined);
});

test("preset creation validates keys, catalog membership, and routing", async () => {
  const harness = app({ catalog });
  const { cookie, projectId } = await authenticate(harness.app);
  const path = `/v1/projects/${projectId}/model-presets`;

  const missingIdempotency = await harness.app.request(path, {
    method: "POST",
    headers: {
      cookie,
      origin: "http://localhost",
      "content-type": "application/json",
    },
    body: JSON.stringify(validPreset),
  });
  assert.equal(missingIdempotency.status, 400);

  const unversioned = await harness.app.request(
    path,
    createRequest(cookie, { ...validPreset, key: "no-version-suffix" }),
  );
  assert.equal(unversioned.status, 400);

  const deploymentCollision = await harness.app.request(
    path,
    createRequest(cookie, { ...validPreset, key: "local-default" }),
  );
  assert.equal(deploymentCollision.status, 400);

  const unknownModel = await harness.app.request(
    path,
    createRequest(cookie, {
      ...validPreset,
      model: "openrouter/not-a-real/model",
    }),
  );
  assert.equal(unknownModel.status, 400);
  assert.match((await unknownModel.json()).error.message, /provider catalog/u);

  const providerWireNames = await harness.app.request(
    path,
    createRequest(cookie, {
      ...validPreset,
      routing: { allow_fallbacks: false },
    }),
  );
  assert.equal(providerWireNames.status, 400);

  const credential = await harness.app.request(
    path,
    createRequest(cookie, { ...validPreset, apiKey: "never-accepted" }),
  );
  assert.equal(credential.status, 400);
});

test("encryption-disabled deployments refuse to approve a hosted preset", async () => {
  const harness = app({
    catalog,
    encryptionConfigured: false,
  });
  const { cookie, projectId } = await authenticate(harness.app);
  const response = await harness.app.request(
    `/v1/projects/${projectId}/model-presets`,
    createRequest(cookie, validPreset),
  );
  assert.equal(response.status, 500);
  assert.match(
    (await response.json()).error.message,
    /credential encryption is not configured/u,
  );
});

test("encryption-disabled project presets cannot be linked to a new agent version", async () => {
  const harness = app({
    catalog,
    encryptionConfigured: false,
    rows: { "FROM oao.project_model_presets": [{ approved: 1 }] },
  });
  const { cookie, projectId } = await authenticate(harness.app);
  const response = await harness.app.request(
    `/v1/projects/${projectId}/agents`,
    createRequest(cookie, {
      name: "Unavailable model agent",
      config: {
        systemPrompt: "Answer support questions safely.",
        modelPreset: "claude-sonnet-4-6-zdr-v1",
        tools: [],
        sandbox: {
          enabled: false,
          provider: "daytona-primary",
          network: "none",
          capabilities: [],
        },
        limits: { maxTurns: 32, timeoutMs: 60_000 },
      },
    }),
  );
  assert.equal(response.status, 400);
  assert.match((await response.json()).error.message, /not available/u);
});

test("a valid preset is inserted, audited, and returned without credentials", async () => {
  const created = {
    id: "00000000-0000-4000-8000-000000000701",
    organization_id: "00000000-0000-4000-8000-000000000001",
    project_id: "00000000-0000-4000-8000-000000000002",
    key: validPreset.key,
    display_name: validPreset.displayName,
    origin: "project",
    provider_id: validPreset.providerId,
    provider_type: "openrouter",
    model: validPreset.model,
    routing: validPreset.routing,
    settings: null,
    hosted: true,
    available: true,
    created_by_principal_id: "00000000-0000-4000-8000-000000000003",
    created_at: new Date("2026-08-20T09:00:00.000Z"),
  };
  const harness = app({
    catalog,
    rows: { "INSERT INTO oao.project_model_presets": [created] },
  });
  const { cookie, projectId } = await authenticate(harness.app);
  const response = await harness.app.request(
    `/v1/projects/${projectId}/model-presets`,
    createRequest(cookie, validPreset),
  );
  assert.equal(response.status, 201);
  const body = (await response.json()) as Record<string, unknown>;
  assert.equal(body.key, validPreset.key);
  assert.equal(body.origin, "project");
  assert.equal(body.available, true);
  assert.deepEqual(body.routing, validPreset.routing);
  assert.equal(body.settings, null);

  const insert = harness.queries.find((query) =>
    query.text.includes("INSERT INTO oao.project_model_presets"),
  );
  assert.ok(insert);
  assert.deepEqual(insert.values.slice(0, 2), [
    created.organization_id,
    projectId,
  ]);
  assert.ok(
    harness.queries.some(
      (query) =>
        query.text.includes("append_audit_entry") &&
        query.values.includes("model_preset.created"),
    ),
  );
});

for (const modelId of ["gpt-5.6-terra", "gpt-6-astra"]) {
  test(`OpenAI ${modelId} preset creation persists live model and Responses settings`, async () => {
    const settings = {
      textFormat: "text" as const,
      mode: "standard" as const,
      effort: "medium" as const,
      verbosity: "medium" as const,
      summary: "auto" as const,
    };
    const input = {
      key: "gpt-5-6-terra-v1",
      displayName: "GPT-5.6 Terra",
      providerId,
      model: `openai/${modelId}`,
      routing: {},
      settings,
    };
    const created = {
      id: "00000000-0000-4000-8000-000000000702",
      organization_id: organizationId,
      project_id: projectId,
      key: input.key,
      display_name: input.displayName,
      origin: "project",
      provider_id: providerId,
      provider_type: "openai",
      model: input.model,
      routing: {},
      settings,
      hosted: true,
      available: true,
      created_by_principal_id: "00000000-0000-4000-8000-000000000003",
      created_at: new Date("2026-08-27T09:00:00.000Z"),
    };
    const harness = app({
      catalog,
      rows: {
        "FROM oao.project_model_providers": [openAIProviderRow],
        "INSERT INTO oao.project_model_presets": [created],
      },
    });
    const { cookie, projectId: actorProjectId } = await authenticate(
      harness.app,
    );
    const response = await harness.app.request(
      `/v1/projects/${actorProjectId}/model-presets`,
      createRequest(cookie, input, "openai-terra-settings"),
    );
    assert.equal(response.status, 201);
    assert.deepEqual((await response.json()).settings, settings);
    const insert = harness.queries.find((query) =>
      query.text.includes("INSERT INTO oao.project_model_presets"),
    );
    assert.deepEqual(insert?.values[8], settings);
  });
}

test("OpenAI preset creation rejects unavailable models and disabled Astra reasoning", async () => {
  for (const [model, effort, message] of [
    ["openai/gpt-6-astra", "none", /requires reasoning effort/],
    ["openai/gpt-7-future", "medium", /requires verified runtime metadata/],
    [
      "openai/gpt-7-not-in-account",
      "medium",
      /not present in the provider catalog/,
    ],
  ] as const) {
    const harness = app({
      catalog,
      rows: { "FROM oao.project_model_providers": [openAIProviderRow] },
    });
    const { cookie, projectId: actorProjectId } = await authenticate(
      harness.app,
    );
    const response = await harness.app.request(
      `/v1/projects/${actorProjectId}/model-presets`,
      createRequest(
        cookie,
        {
          key: "astra-v1",
          displayName: "Astra",
          providerId,
          model,
          routing: {},
          settings: {
            textFormat: "text",
            mode: "standard",
            effort,
            verbosity: "medium",
            summary: "auto",
          },
        },
        "openai-invalid",
      ),
    );
    assert.equal(response.status, 400);
    assert.match(await response.text(), message);
    assert.equal(
      harness.queries.some((query) =>
        query.text.includes("INSERT INTO oao.project_model_presets"),
      ),
      false,
    );
  }
});

test("Anthropic preset creation persists validated Claude settings", async () => {
  const settings = {
    thinking: "adaptive" as const,
    maxTokens: 20_000,
    effort: "high" as const,
  };
  const input = {
    key: "claude-sonnet-5-v1",
    displayName: "Claude Sonnet 5",
    providerId,
    model: "anthropic/claude-sonnet-5",
    routing: {},
    settings,
  };
  const created = {
    id: "00000000-0000-4000-8000-000000000703",
    organization_id: organizationId,
    project_id: projectId,
    key: input.key,
    display_name: input.displayName,
    origin: "project",
    provider_id: providerId,
    provider_type: "anthropic",
    model: input.model,
    routing: {},
    settings,
    hosted: true,
    available: true,
    created_by_principal_id: "00000000-0000-4000-8000-000000000003",
    created_at: new Date("2026-08-28T09:00:00.000Z"),
  };
  const harness = app({
    catalog,
    rows: {
      "FROM oao.project_model_providers": [anthropicProviderRow],
      "INSERT INTO oao.project_model_presets": [created],
    },
  });
  const { cookie, projectId: actorProjectId } = await authenticate(harness.app);
  const response = await harness.app.request(
    `/v1/projects/${actorProjectId}/model-presets`,
    createRequest(cookie, input, "anthropic-sonnet-settings"),
  );
  assert.equal(response.status, 201);
  assert.deepEqual((await response.json()).settings, settings);
  const insert = harness.queries.find((query) =>
    query.text.includes("INSERT INTO oao.project_model_presets"),
  );
  assert.deepEqual(insert?.values[8], settings);

  const excessive = await harness.app.request(
    `/v1/projects/${actorProjectId}/model-presets`,
    createRequest(
      cookie,
      {
        ...input,
        key: ["claude", "too", "large", "v1"].join("-"),
        settings: { ...settings, maxTokens: 128_001 },
      },
      "anthropic-too-large",
    ),
  );
  assert.equal(excessive.status, 400);
  assert.match((await excessive.json()).error.message, /exceeds/u);
});

test("xAI preset creation persists supported Grok generation settings", async () => {
  const input = {
    key: "grok-4-6-v1",
    displayName: "Grok 4.6",
    providerId,
    model: "xai/grok-4.6",
    routing: {},
    settings: { textFormat: "text", effort: "low" },
  };
  const created = {
    id: "00000000-0000-4000-8000-000000000704",
    organization_id: organizationId,
    project_id: projectId,
    key: input.key,
    display_name: input.displayName,
    origin: "project",
    provider_id: providerId,
    provider_type: "xai",
    model: input.model,
    routing: {},
    settings: input.settings,
    hosted: true,
    available: true,
    created_by_principal_id: "00000000-0000-4000-8000-000000000003",
    created_at: new Date("2026-08-28T09:00:00.000Z"),
  };
  const harness = app({
    catalog,
    rows: {
      "FROM oao.project_model_providers": [xaiProviderRow],
      "INSERT INTO oao.project_model_presets": [created],
    },
  });
  const { cookie, projectId: actorProjectId } = await authenticate(harness.app);
  const response = await harness.app.request(
    `/v1/projects/${actorProjectId}/model-presets`,
    createRequest(cookie, input, "xai-grok-model"),
  );
  assert.equal(response.status, 201);
  assert.deepEqual((await response.json()).settings, input.settings);

  const unsupportedSettings = await harness.app.request(
    `/v1/projects/${actorProjectId}/model-presets`,
    createRequest(
      cookie,
      {
        ...input,
        key: "grok-4-6-settings-v2",
        settings: {
          textFormat: "text",
          mode: "standard",
          effort: "medium",
          verbosity: "medium",
          summary: "auto",
        },
      },
      "xai-grok-settings",
    ),
  );
  assert.equal(unsupportedSettings.status, 400);
  assert.match(
    (await unsupportedSettings.json()).error.message,
    /xAI model presets require xAI generation settings/u,
  );
});

test("Bedrock preset creation stores no settings and rejects generation settings", async () => {
  const input = {
    key: "claude-sonnet-5-bedrock-v1",
    displayName: "Claude Sonnet 5 (Bedrock)",
    providerId,
    model: "bedrock/eu.anthropic.claude-sonnet-5",
    routing: {},
  };
  const created = {
    id: "00000000-0000-4000-8000-000000000705",
    organization_id: organizationId,
    project_id: projectId,
    key: input.key,
    display_name: input.displayName,
    origin: "project",
    provider_id: providerId,
    provider_type: "bedrock",
    model: input.model,
    routing: {},
    settings: null,
    hosted: true,
    available: true,
    created_by_principal_id: "00000000-0000-4000-8000-000000000003",
    created_at: new Date("2026-08-28T09:00:00.000Z"),
  };
  const harness = app({
    catalog,
    rows: {
      "FROM oao.project_model_providers": [bedrockProviderRow],
      "INSERT INTO oao.project_model_presets": [created],
    },
  });
  const { cookie, projectId: actorProjectId } = await authenticate(harness.app);
  const response = await harness.app.request(
    `/v1/projects/${actorProjectId}/model-presets`,
    createRequest(cookie, input, "bedrock-model"),
  );
  assert.equal(response.status, 201);
  assert.equal((await response.json()).settings, null);

  const withSettings = await harness.app.request(
    `/v1/projects/${actorProjectId}/model-presets`,
    createRequest(
      cookie,
      {
        ...input,
        key: "claude-sonnet-5-bedrock-v2",
        settings: { textFormat: "text", effort: "low" },
      },
      "bedrock-settings",
    ),
  );
  assert.equal(withSettings.status, 400);
  assert.match(
    (await withSettings.json()).error.message,
    /Bedrock model presets do not support direct generation settings/u,
  );
});

test("OpenRouter EU preset creation keeps OpenRouter routing and rejects generation settings", async () => {
  const input = {
    key: "claude-sonnet-4-6-eu-v1",
    displayName: "Claude Sonnet 4.6 (EU)",
    providerId,
    model: "openrouter-eu/anthropic/claude-sonnet-4.6",
    routing: { zeroDataRetention: true, providerAllowlist: ["anthropic"] },
  };
  const created = {
    id: "00000000-0000-4000-8000-000000000706",
    organization_id: organizationId,
    project_id: projectId,
    key: input.key,
    display_name: input.displayName,
    origin: "project",
    provider_id: providerId,
    provider_type: "openrouter-eu",
    model: input.model,
    routing: input.routing,
    settings: null,
    hosted: true,
    available: true,
    created_by_principal_id: "00000000-0000-4000-8000-000000000003",
    created_at: new Date("2026-08-28T09:00:00.000Z"),
  };
  const harness = app({
    catalog,
    rows: {
      "FROM oao.project_model_providers": [openRouterEuProviderRow],
      "INSERT INTO oao.project_model_presets": [created],
    },
  });
  const { cookie, projectId: actorProjectId } = await authenticate(harness.app);
  const response = await harness.app.request(
    `/v1/projects/${actorProjectId}/model-presets`,
    createRequest(cookie, input, "openrouter-eu-model"),
  );
  assert.equal(response.status, 201);
  const body = await response.json();
  assert.equal(body.providerType, "openrouter-eu");
  assert.deepEqual(body.routing, input.routing);
  assert.equal(body.settings, null);

  const withSettings = await harness.app.request(
    `/v1/projects/${actorProjectId}/model-presets`,
    createRequest(
      cookie,
      {
        ...input,
        key: "claude-sonnet-4-6-eu-v2",
        settings: { textFormat: "text", effort: "low" },
      },
      "openrouter-eu-settings",
    ),
  );
  assert.equal(withSettings.status, 400);
  assert.match(
    (await withSettings.json()).error.message,
    /OpenRouter model presets do not support direct generation settings/u,
  );
});

test("agent publication rejects a preset the project never approved", async () => {
  const harness = app({ catalog });
  const { cookie, projectId } = await authenticate(harness.app);
  const response = await harness.app.request(
    `/v1/projects/${projectId}/agents`,
    createRequest(
      cookie,
      {
        name: "Support agent",
        config: {
          systemPrompt: "Answer support questions.",
          modelPreset: "never-approved-v1",
          tools: [],
          sandbox: {
            enabled: false,
            provider: "daytona-primary",
            network: "none",
            capabilities: [],
          },
          limits: { maxTurns: 32, timeoutMs: 60_000 },
        },
      },
      "agent-1",
    ),
  );
  assert.equal(response.status, 400);
  assert.match(
    (await response.json()).error.message,
    /not an approved model preset/u,
  );
  assert.ok(
    harness.queries.some((query) =>
      query.text.includes("FROM oao.project_model_presets"),
    ),
  );
});

test("agent publication reports reserved tool schema fields as bad requests", async () => {
  const harness = app({ catalog });
  const { cookie, projectId } = await authenticate(harness.app);
  const response = await harness.app.request(
    `/v1/projects/${projectId}/agents`,
    createRequest(
      cookie,
      {
        name: "Sensitive schema agent",
        config: {
          systemPrompt: "Call the configured tool.",
          modelPreset: "local-default",
          tools: [
            {
              schemaVersion: 1,
              name: "verify_challenge",
              description: "Verify one challenge value.",
              owner: "caller",
              approval: "never",
              inputSchema: {
                type: "object",
                properties: { token: { type: "string" } },
                required: ["token"],
                additionalProperties: false,
              },
              outputSchema: {
                type: "object",
                properties: { accepted: { type: "boolean" } },
                required: ["accepted"],
                additionalProperties: false,
              },
            },
          ],
          sandbox: {
            enabled: false,
            provider: "daytona-primary",
            network: "none",
            capabilities: [],
          },
          limits: { maxTurns: 32, timeoutMs: 60_000 },
        },
      },
      "agent-sensitive-schema",
    ),
  );

  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), {
    error: {
      code: "bad_request",
      message:
        "Public payload field names must not use reserved sensitive-data names",
      requestId: response.headers.get("x-request-id"),
      details: { path: "$.tools[0].inputSchema.properties.token" },
    },
  });
  assert.equal(
    harness.queries.some((query) =>
      query.text.includes("INSERT INTO oao.agent_definitions"),
    ),
    false,
  );
});
