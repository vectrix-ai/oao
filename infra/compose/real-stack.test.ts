import assert from "node:assert/strict";
import test from "node:test";
import { HttpConsoleApi } from "../../apps/console/src/api/http.ts";

const apiOrigin = process.env.OAO_TEST_API_URL;

test(
  "fresh stack starts without fake providers and fails closed until real providers are configured",
  { skip: apiOrigin ? false : "OAO_TEST_API_URL is required", timeout: 30_000 },
  async () => {
    assert.ok(apiOrigin);
    const api = new HttpConsoleApi({ baseUrl: `${apiOrigin}/v1` });
    const context = await api.getContext();
    assert.equal(context.project.id, "00000000-0000-4000-8000-000000000002");
    assert.deepEqual(context.activeModelPresets, []);

    const [models, modelProviders, sandboxes] = await Promise.all([
      api.listModelPresets(),
      api.listModelProviders(),
      api.listSandboxProviders(),
    ]);
    assert.deepEqual(models.data, []);
    assert.deepEqual(modelProviders, []);
    assert.deepEqual(sandboxes.data, []);

    await assert.rejects(
      api.createAgent({
        name: "Unconfigured provider agent",
        description: "The fresh stack must not substitute a fake provider.",
        initialConfig: {
          systemPrompt: "Answer succinctly.",
          modelPreset: "missing-real-preset",
          tools: [],
          sandbox: {
            enabled: false,
            provider: "missing-daytona-provider",
            network: "none",
            capabilities: [],
          },
          limits: { maxTurns: 32, timeoutMs: 30_000 },
        },
      }),
      /not an approved model preset/u,
    );
    assert.deepEqual((await api.listAgents({})).data, []);
  },
);

test(
  "the console defaults boxd to Frankfurt and can select New York on the running stack",
  {
    skip:
      apiOrigin && process.env.OAO_TEST_RUNTIME_URL
        ? false
        : "fresh stack required",
    timeout: 30_000,
  },
  async () => {
    const ready = await fetch(`${process.env.OAO_TEST_RUNTIME_URL}/readyz`);
    assert.equal(ready.status, 200);
    const runtime = (await ready.json()) as { sandboxProviders: string[] };
    assert.ok(runtime.sandboxProviders.includes("boxd"));
    const api = new HttpConsoleApi({ baseUrl: `${apiOrigin}/v1` });
    await api.getContext();
    const restrictedEgress = { allowedDomains: [], allowedCidrs: [] };
    const input = {
      key: "stack-boxd",
      providerType: "boxd" as const,
      displayName: "Stack test",
      apiKey: "synthetic-credential-one",
      restrictedEgress,
      target: null,
    };
    const created = await api.createSandboxProvider(input);
    assert.equal(created.target, "fra");
    assert.equal(created.providerType, "boxd");
    assert.equal(created.credentialConfigured, true);
    const rotated = await api.rotateSandboxProviderCredential(
      created.id,
      "synthetic-credential-two",
    );
    assert.equal(rotated.credentialVersion, created.credentialVersion + 1);
    assert.notEqual(
      rotated.credentialFingerprint,
      created.credentialFingerprint,
    );
    const updated = await api.updateSandboxProviderConfiguration(created.id, {
      target: "nyc",
      restrictedEgress,
    });
    assert.equal(updated.target, "nyc");
    await assert.rejects(
      api.updateSandboxProviderConfiguration(created.id, {
        target: "all",
        restrictedEgress,
      }),
      /Frankfurt.*New York/u,
    );
    const listed = await api.listSandboxProviders();
    assert.equal(listed.credentialEncryptionConfigured, true);
    assert.equal(listed.data.length, 1);
    assert.equal(listed.data[0]?.target, "nyc");
    assert.equal(
      listed.data[0]?.credentialFingerprint,
      rotated.credentialFingerprint,
    );
    assert.doesNotMatch(
      JSON.stringify([created, rotated, listed]),
      /synthetic-credential|apiKey/u,
    );
  },
);
