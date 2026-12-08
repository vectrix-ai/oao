import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { DevelopmentAuthAdapter } from "@oao/auth-core";
import type { ModelPreset, ModelPresetLimits } from "@oao/contracts";
import { createPool, migrate } from "@oao/db-postgres";
import {
  brandedId,
  type AuthorizationScope,
  type OrganizationId,
  type Principal,
  type PrincipalId,
  type ProjectId,
} from "@oao/domain";
import {
  isApprovedCatalogModel,
  listApprovedModelCatalog,
  supportedPromptCacheTtls,
} from "@oao/models-openrouter";
import { ProviderCredentialCipher } from "@oao/provider-credentials";
import { createApiApp } from "../../src/app.js";
import type { RuntimeCommandPort } from "../../src/runtime-commands.js";
import { PostgresApiStore } from "../../src/store.js";

const databaseUrl = process.env.DATABASE_URL;
const principal: Principal = {
  id: brandedId<PrincipalId>("00000000-0000-4000-8000-000002419003"),
  organizationId: brandedId<OrganizationId>(
    "00000000-0000-4000-8000-000002419001",
  ),
  projectId: brandedId<ProjectId>("00000000-0000-4000-8000-000002419002"),
  kind: "human",
  subject: "preset-limits-user",
  scopes: new Set<AuthorizationScope>(["*"]),
};
const projectPath = `/v1/projects/${principal.projectId}`;

class NoRuntimeCommands implements RuntimeCommandPort {
  enqueue(): Promise<void> {
    return Promise.resolve();
  }
}

function write(body: Readonly<Record<string, unknown>>): RequestInit {
  return {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "idempotency-key": randomUUID(),
    },
    body: JSON.stringify(body),
  };
}

test(
  "model preset limits are set on create, changed later, and kept as history",
  { skip: databaseUrl ? false : "DATABASE_URL is required" },
  async (t) => {
    assert.ok(databaseUrl);
    const pool = createPool(databaseUrl);
    await migrate(pool);
    t.after(() => pool.end());
    await pool.query(
      `SELECT oao.bootstrap_project(
        $1,'preset-limits','Preset limits organization',
        $2,'preset-limits','Preset limits project',$3,$4,'development'
      )`,
      [
        principal.organizationId,
        principal.projectId,
        principal.id,
        principal.subject,
      ],
    );
    const app = createApiApp({
      store: new PostgresApiStore(pool, "preset-limits-pepper"),
      auth: new DevelopmentAuthAdapter({ principal }),
      runtimeCommands: new NoRuntimeCommands(),
      credentialCipher: new ProviderCredentialCipher(Buffer.alloc(32, 8)),
      modelCatalog: {
        deploymentPresets: [],
        listCatalog: (input) => listApprovedModelCatalog(input?.providerType),
        isApprovedModel: isApprovedCatalogModel,
        promptCacheTtls: supportedPromptCacheTtls,
      },
    });
    const post = (path: string, body: Record<string, unknown>) =>
      app.request(`${projectPath}${path}`, write(body));
    const created = async <T>(path: string, body: Record<string, unknown>) => {
      const response = await post(path, body);
      assert.equal(response.status, 201, await response.clone().text());
      return (await response.json()) as T;
    };
    const get = async <T>(path: string) => {
      const response = await app.request(`${projectPath}${path}`);
      assert.equal(response.status, 200, await response.clone().text());
      return (await response.json()) as T;
    };
    const refused = async (
      path: string,
      body: Record<string, unknown>,
      status = 400,
    ) => {
      const response = await post(path, body);
      assert.equal(response.status, status, await response.clone().text());
      return ((await response.json()) as { error: { message: string } }).error
        .message;
    };

    const model = listApprovedModelCatalog("openrouter")[0]?.model;
    assert.ok(model);
    const provider = await created<{ id: string }>("/model-providers", {
      key: "preset-limits-openrouter",
      displayName: "Preset limits OpenRouter",
      providerType: "openrouter",
      apiKey: "sk-preset-limits-provider-secret",
    });

    // A preset can be created with its first limits, or without any.
    const limited = await created<ModelPreset>("/model-presets", {
      key: "limited-model-v1",
      displayName: "Limited model",
      providerId: provider.id,
      model,
      limits: {
        contextWindow: 250_000,
        maxOutputTokens: 128_000,
        maxPromptCachePrefixChars: 800_000,
      },
    });
    assert.equal(limited.limits?.contextWindow, 250_000);
    assert.equal(limited.limits?.maxOutputTokens, 128_000);
    assert.equal(limited.limits?.maxPromptCachePrefixChars, 800_000);
    // Setting only maxPromptCachePrefixChars on create still records a row.
    const prefixOnly = await created<ModelPreset>("/model-presets", {
      key: "prefix-only-model-v1",
      displayName: "Prefix only model",
      providerId: provider.id,
      model,
      limits: { maxPromptCachePrefixChars: 600_000 },
    });
    assert.equal(prefixOnly.limits?.contextWindow, null);
    assert.equal(prefixOnly.limits?.maxOutputTokens, null);
    assert.equal(prefixOnly.limits?.maxPromptCachePrefixChars, 600_000);
    const plain = await created<ModelPreset>("/model-presets", {
      key: "plain-model-v1",
      displayName: "Plain model",
      providerId: provider.id,
      model,
    });
    assert.equal(plain.limits, null);
    // Limits with all values empty keep no row, so the preset is plain.
    const empty = await created<ModelPreset>("/model-presets", {
      key: "empty-limits-model-v1",
      displayName: "Empty limits model",
      providerId: provider.id,
      model,
      limits: {
        contextWindow: null,
        maxOutputTokens: null,
        maxPromptCachePrefixChars: null,
      },
    });
    assert.equal(empty.limits, null);
    for (const limits of [
      { contextWindow: 1_000 },
      { contextWindow: 10_000_001 },
      { maxOutputTokens: 0 },
      { maxOutputTokens: 1.5 },
      { maxPromptCachePrefixChars: 0 },
      { maxPromptCachePrefixChars: -1 },
      { maxPromptCachePrefixChars: 2_000_001 },
      { maxPromptCachePrefixChars: 800_000.5 },
      { maxPromptCachePrefixChars: "800000" },
      { contextWindow: 100_000, maxOutputTokens: 100_001 },
      { contextWindow: "250000" },
      { contextWindow: 250_000, extra: 1 },
    ])
      assert.match(
        await refused("/model-presets", {
          key: `bad-limits-${randomUUID().slice(0, 8)}-v1`,
          displayName: "Bad limits",
          providerId: provider.id,
          model,
          limits,
        }),
        /limits within range/u,
      );

    // The list shows the limits in effect now.
    const listed = await get<{ data: ModelPreset[] }>("/model-presets");
    const byKey = new Map(listed.data.map((preset) => [preset.key, preset]));
    assert.equal(byKey.get("limited-model-v1")?.limits?.contextWindow, 250_000);
    assert.equal(
      byKey.get("limited-model-v1")?.limits?.maxPromptCachePrefixChars,
      800_000,
    );
    assert.equal(
      byKey.get("prefix-only-model-v1")?.limits?.maxPromptCachePrefixChars,
      600_000,
    );
    assert.equal(byKey.get("plain-model-v1")?.limits, null);

    // A change adds a row; the newest applies, and the old one stays.
    const changed = await created<ModelPresetLimits>(
      `/model-presets/${limited.id}/limits`,
      { contextWindow: 200_000, maxPromptCachePrefixChars: 900_000 },
    );
    assert.equal(changed.contextWindow, 200_000);
    assert.equal(changed.maxOutputTokens, null);
    assert.equal(changed.maxPromptCachePrefixChars, 900_000);
    assert.equal(changed.presetId, limited.id);
    assert.equal(changed.createdByPrincipalId, principal.id);
    const history = await get<{ data: ModelPresetLimits[] }>(
      `/model-presets/${limited.id}/limits`,
    );
    assert.deepEqual(
      history.data.map((entry) => [
        entry.contextWindow,
        entry.maxOutputTokens,
        entry.maxPromptCachePrefixChars,
      ]),
      [
        [200_000, null, 900_000],
        [250_000, 128_000, 800_000],
      ],
    );
    const relisted = await get<{ data: ModelPreset[] }>("/model-presets");
    assert.equal(
      relisted.data.find((preset) => preset.id === limited.id)?.limits?.id,
      changed.id,
    );
    // Clearing all goes back to defaults.
    const cleared = await created<ModelPresetLimits>(
      `/model-presets/${limited.id}/limits`,
      {
        contextWindow: null,
        maxOutputTokens: null,
        maxPromptCachePrefixChars: null,
      },
    );
    assert.equal(cleared.contextWindow, null);
    assert.equal(cleared.maxOutputTokens, null);
    assert.equal(cleared.maxPromptCachePrefixChars, null);
    // Edits right after each other still get their own, later times, so the
    // last one is the newest and the order survives a restore.
    const ordered = await get<{ data: ModelPresetLimits[] }>(
      `/model-presets/${limited.id}/limits`,
    );
    assert.equal(ordered.data[0]?.id, cleared.id);
    const times = ordered.data.map((entry) => Date.parse(entry.createdAt));
    assert.deepEqual(
      times,
      [...times].sort((left, right) => right - left),
    );
    assert.equal(new Set(times).size, times.length);
    // A plain preset gets its first limits the same way.
    await created<ModelPresetLimits>(`/model-presets/${plain.id}/limits`, {
      contextWindow: 250_000,
      maxOutputTokens: 128_000,
    });

    assert.match(
      await refused(`/model-presets/${limited.id}/limits`, {
        contextWindow: 100_000,
        maxOutputTokens: 120_000,
      }),
      /maxOutputTokens not larger than contextWindow/u,
    );
    assert.equal(
      await refused(
        `/model-presets/${randomUUID()}/limits`,
        { contextWindow: 250_000 },
        404,
      ),
      "Model preset not found",
    );
    const unknownHistory = await app.request(
      `${projectPath}/model-presets/${randomUUID()}/limits`,
    );
    assert.equal(unknownHistory.status, 404);

    // Each change is audited with the values it set.
    const audits = await pool.query<{ safe_detail: Record<string, unknown> }>(
      `SELECT safe_detail FROM oao.audit_entries
        WHERE organization_id=$1 AND action='model_preset.limits_set'
        ORDER BY sequence`,
      [principal.organizationId],
    );
    assert.deepEqual(
      audits.rows.map((row) => [
        row.safe_detail.key,
        row.safe_detail.contextWindow,
        row.safe_detail.maxOutputTokens,
        row.safe_detail.maxPromptCachePrefixChars,
      ]),
      [
        ["limited-model-v1", 200_000, null, 900_000],
        ["limited-model-v1", null, null, null],
        ["plain-model-v1", 250_000, 128_000, null],
      ],
    );

    // Session creation validates promptCache.prefixChars against the target
    // agent version's preset limit (default 400,000 when unset or cleared).
    const disabledSandbox = {
      enabled: false,
      provider: "daytona",
      network: "none",
      capabilities: [],
    };
    const agent = await created<{ id: string }>("/agents", {
      key: "prefix-limit-agent",
      name: "Prefix limit agent",
      config: {
        systemPrompt: "Process the input.",
        modelPreset: limited.key,
        tools: [],
        sandbox: disabledSandbox,
        limits: { maxTurns: 16, timeoutMs: 60_000 },
      },
    });
    const rest = "r".repeat(100_000);

    // Currently cleared to null -> falls back to 400,000.
    assert.equal(
      await refused("/sessions", {
        agentId: agent.id,
        initialMessage: `${"p".repeat(400_001)}${rest}`,
        promptCache: { key: "cfg:default", prefixChars: 400_001 },
      }),
      "The cached start of initialMessage (promptCache.prefixChars) must be at most 400000 characters",
    );

    // Raising the preset's limit to 800,000 accepts 800,000 + 100,000 and
    // rejects 800,001 quoting the effective limit.
    await created<ModelPresetLimits>(`/model-presets/${limited.id}/limits`, {
      contextWindow: 250_000,
      maxOutputTokens: 128_000,
      maxPromptCachePrefixChars: 800_000,
    });
    const raised = await created<{ id: string; latestRunId: string }>(
      "/sessions",
      {
        agentId: agent.id,
        initialMessage: `${"p".repeat(800_000)}${rest}`,
        promptCache: { key: "cfg:raised", prefixChars: 800_000 },
      },
    );
    const storedRaised = await pool.query<{
      run_message: number;
      transcript_message: number;
      prefix_chars: number;
    }>(
      `SELECT length(r.input_public->>'message') AS run_message,
              length(m.redacted_content) AS transcript_message,
              c.initial_prefix_chars AS prefix_chars
         FROM oao.runs r
         JOIN oao.messages m ON m.run_id=r.id AND m.role='user'
         JOIN oao.session_prompt_caches c ON c.initial_run_id=r.id
        WHERE r.id=$1`,
      [raised.latestRunId],
    );
    assert.deepEqual(storedRaised.rows, [
      {
        run_message: 900_000,
        transcript_message: 900_000,
        prefix_chars: 800_000,
      },
    ]);
    assert.equal(
      await refused("/sessions", {
        agentId: agent.id,
        initialMessage: `${"p".repeat(800_001)}${rest}`,
        promptCache: { key: "cfg:raised", prefixChars: 800_001 },
      }),
      "The cached start of initialMessage (promptCache.prefixChars) must be at most 800000 characters",
    );
    // Callers without promptCache.prefixChars still hit the 100,000 limit.
    assert.equal(
      await refused("/sessions", {
        agentId: agent.id,
        initialMessage: "m".repeat(100_001),
      }),
      "initialMessage must be a non-empty string of at most 100000 characters",
    );

    // Lowering below 400,000 enforces the lower limit; clearing restores 400,000.
    await created<ModelPresetLimits>(`/model-presets/${limited.id}/limits`, {
      maxPromptCachePrefixChars: 200_000,
    });
    assert.equal(
      await refused("/sessions", {
        agentId: agent.id,
        initialMessage: `${"p".repeat(200_001)}ok`,
        promptCache: { key: "cfg:lowered", prefixChars: 200_001 },
      }),
      "The cached start of initialMessage (promptCache.prefixChars) must be at most 200000 characters",
    );
    await created<ModelPresetLimits>(`/model-presets/${limited.id}/limits`, {
      maxPromptCachePrefixChars: null,
    });
    const backToDefault = await created<{ id: string }>("/sessions", {
      agentId: agent.id,
      initialMessage: `${"p".repeat(400_000)}ok`,
      promptCache: { key: "cfg:restored", prefixChars: 400_000 },
    });
    assert.ok(backToDefault.id);
    assert.equal(
      await refused("/sessions", {
        agentId: agent.id,
        initialMessage: `${"p".repeat(400_001)}ok`,
        promptCache: { key: "cfg:restored", prefixChars: 400_001 },
      }),
      "The cached start of initialMessage (promptCache.prefixChars) must be at most 400000 characters",
    );

    // Prompt cache lifetime: valid for OpenRouter Claude (1h), refused for unsupported TTLs.
    const claudePreset = await created<ModelPreset>("/model-presets", {
      key: "claude-ttl-v1",
      displayName: "Claude 1h",
      providerId: provider.id,
      model: "openrouter/anthropic/claude-sonnet-4.6",
      limits: { promptCacheTtl: "1h" },
    });
    assert.equal(claudePreset.limits?.promptCacheTtl, "1h");
    assert.deepEqual(claudePreset.promptCacheTtls, ["1h"]);
    assert.match(
      await refused(`/model-presets/${claudePreset.id}/limits`, {
        promptCacheTtl: "12h",
      }),
      /does not support prompt cache lifetime 12h/u,
    );
    const clearedTtl = await created<ModelPresetLimits>(
      `/model-presets/${claudePreset.id}/limits`,
      { promptCacheTtl: null },
    );
    assert.equal(clearedTtl.promptCacheTtl, null);

    // OpenRouter saved @preset can opt into Anthropic Messages API format to unlock 1h caching.
    assert.match(
      await refused("/model-presets", {
        key: "bad-preset-ttl-v1",
        displayName: "Bad preset TTL",
        providerId: provider.id,
        model: "openrouter/@preset/anthropic-byok",
        limits: { promptCacheTtl: "1h" },
      }),
      /does not support prompt cache lifetime 1h/u,
    );
    assert.match(
      await refused("/model-presets", {
        key: "bad-nonpreset-format-v1",
        displayName: "Bad format on model",
        providerId: provider.id,
        model: "openrouter/anthropic/claude-sonnet-4.6",
        settings: { apiFormat: "anthropic-messages" },
      }),
      /only supported on saved @preset models/u,
    );
    const byokPreset = await created<ModelPreset>("/model-presets", {
      key: "byok-claude-v1",
      displayName: "BYOK Claude",
      providerId: provider.id,
      model: "openrouter/@preset/anthropic-byok",
      settings: { apiFormat: "anthropic-messages" },
      limits: { promptCacheTtl: "1h" },
    });
    assert.deepEqual(byokPreset.settings, { apiFormat: "anthropic-messages" });
    assert.equal(byokPreset.limits?.promptCacheTtl, "1h");
    assert.deepEqual(byokPreset.promptCacheTtls, ["1h"]);
  },
);
