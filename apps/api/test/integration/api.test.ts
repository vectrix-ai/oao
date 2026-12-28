import {
  Client as McpClient,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import {
  BOXD_MACHINE_PRESETS,
  AUTHORIZATION_SCOPE_CATALOG,
} from "@oao/contracts";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { DevelopmentAuthAdapter } from "@oao/auth-core";
import {
  encodeWorkspaceBackupManifest,
  InMemoryArtifactAdapter,
  workspaceBackupManifestObjectKey,
} from "@oao/artifact-s3";
import {
  createPool,
  migrate,
  withTenantTransaction,
  type Queryable,
} from "@oao/db-postgres";
import {
  isApprovedCatalogModel,
  listApprovedModelCatalog,
} from "@oao/models-openrouter";
import { ProviderCredentialCipher } from "@oao/provider-credentials";
import {
  McpRemoteError,
  type McpAuthorizationDiscovery,
  type McpConnectionDefinition,
  type McpOAuthClientCredentialsMaterial,
  type McpRemotePort,
} from "@oao/mcp-remote";
import {
  brandedId,
  type AuthorizationScope,
  type OrganizationId,
  type Principal,
  type PrincipalId,
  type ProjectId,
} from "@oao/domain";
import { decodeEventCursor } from "@oao/events";
import {
  deliverObservations,
  recordStartup,
  SentryOAuth,
} from "@oao/observability-sentry";
import { PostgresEventWebhookStore } from "@oao/event-webhooks";
import { createApiApp } from "../../src/app.js";
import { HttpApiError } from "../../src/errors.js";
import { PostgresApiStore } from "../../src/store.js";
import { provisionWorkOsIdentity } from "../../src/workos-provisioning.js";
import type {
  RuntimeCommand,
  RuntimeCommandPort,
} from "../../src/runtime-commands.js";
import { buildRuntimeWake } from "../../src/runtime-commands.js";

const databaseUrl = process.env.DATABASE_URL;
const integrationPrincipal: Principal = {
  id: brandedId<PrincipalId>("00000000-0000-4000-8000-000000009003"),
  organizationId: brandedId<OrganizationId>(
    "00000000-0000-4000-8000-000000009001",
  ),
  projectId: brandedId<ProjectId>("00000000-0000-4000-8000-000000009002"),
  kind: "human",
  subject: "api-integration-user",
  scopes: new Set<AuthorizationScope>(["*"]),
};
const projectPath = `/v1/projects/${integrationPrincipal.projectId}`;
const baseModelPresetKey = "integration-base-model-v1";
const disabledSandbox = {
  enabled: false,
  provider: "daytona-primary",
  network: "none",
  capabilities: [],
} as const;
const fileSandbox = {
  enabled: true,
  provider: "integration-file-daytona",
  snapshotId: "77777777-7777-4777-8777-777777777777",
  network: "none",
  capabilities: ["filesystem_read", "filesystem_write", "shell"],
} as const;

function gzipTar(
  files: readonly { readonly path: string; readonly bytes: Uint8Array }[],
): Buffer {
  const blocks: Buffer[] = [];
  for (const file of files) {
    assert.ok(Buffer.byteLength(file.path) <= 100);
    const header = Buffer.alloc(512);
    header.write(file.path, 0, 100, "utf8");
    header.write("0000644\0", 100, 8, "ascii");
    header.write("0000000\0", 108, 8, "ascii");
    header.write("0000000\0", 116, 8, "ascii");
    header.write(
      `${file.bytes.byteLength.toString(8).padStart(11, "0")}\0`,
      124,
      12,
      "ascii",
    );
    header.write("00000000000\0", 136, 12, "ascii");
    header.fill(0x20, 148, 156);
    header.write("0", 156, 1, "ascii");
    header.write("ustar\0", 257, 6, "ascii");
    header.write("00", 263, 2, "ascii");
    const checksum = [...header].reduce((total, byte) => total + byte, 0);
    header.write(
      `${checksum.toString(8).padStart(6, "0")}\0 `,
      148,
      8,
      "ascii",
    );
    const body = Buffer.from(file.bytes);
    const padding = Buffer.alloc((512 - (body.byteLength % 512)) % 512);
    blocks.push(header, body, padding);
  }
  blocks.push(Buffer.alloc(1_024));
  return gzipSync(Buffer.concat(blocks));
}

class TransactionalTestRuntimeCommands implements RuntimeCommandPort {
  failNext = false;

  async enqueue(
    transaction: Queryable,
    command: RuntimeCommand,
  ): Promise<void> {
    const wake = buildRuntimeWake(command);
    await transaction.query(
      `INSERT INTO public.api_test_runtime_commands
         (organization_id,project_id,wake_id,run_id,dispatch_key,request_hash,command_kind,payload_public)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT DO NOTHING`,
      [
        wake.organizationId,
        wake.projectId,
        wake.id,
        wake.runId,
        wake.dispatchKey,
        wake.requestHash,
        wake.kind,
        wake.payload,
      ],
    );
    if (this.failNext) {
      this.failNext = false;
      throw new Error("injected runtime command failure");
    }
  }
}

let fakeMcpDiscoveryRevision = 1;
const fakeMcpConnections: McpConnectionDefinition[] = [];
const extractionEndpoint =
  "https://extraction.example.test/api/integrations/oao/extraction/mcp";
const fakeAuthorization: McpAuthorizationDiscovery = {
  endpointUrl: extractionEndpoint,
  resource: extractionEndpoint,
  resourceName: null,
  resourceMetadataUrl:
    "https://extraction.example.test/.well-known/oauth-protected-resource/api/integrations/oao/extraction/mcp",
  resourceMetadataSource: "www_authenticate",
  challengeScope: "extraction:mcp",
  scopesSupported: ["extraction:mcp"],
  authorizationServers: [
    {
      issuer: "https://auth.example.test",
      tokenEndpoint: "https://auth.example.test/oauth2/token",
      metadataSource: "oauth",
      tokenEndpointAuthMethodsSupported: [
        "client_secret_post",
        "client_secret_basic",
      ],
      grantTypesSupported: ["authorization_code"],
      scopesSupported: null,
      problem: null,
    },
  ],
};
const fakeAuthorizationRequests: string[] = [];
const fakeCredentialTests: McpOAuthClientCredentialsMaterial[] = [];
let fakeDiscoveryFailure: McpRemoteError | undefined;
let fakeAuthorizationFailure: McpRemoteError | undefined;
/** Runs while a discovery is in flight, between its load and its save. */
let fakeDiscoveryHook: (() => Promise<void>) | undefined;
let fakeCredentialTestFailure: McpRemoteError | undefined;
const fakeMcpRemote: McpRemotePort = {
  discoverAuthorization: (endpointUrl) => {
    fakeAuthorizationRequests.push(endpointUrl);
    if (fakeAuthorizationFailure)
      return Promise.reject(fakeAuthorizationFailure);
    return Promise.resolve({ ...fakeAuthorization, endpointUrl });
  },
  testCredential: (credential) => {
    fakeCredentialTests.push(credential);
    return fakeCredentialTestFailure
      ? Promise.reject(fakeCredentialTestFailure)
      : Promise.resolve({ expiresIn: 3600, grantedScope: credential.scope });
  },
  discover: async (connection) => {
    fakeMcpConnections.push(connection);
    if (fakeDiscoveryFailure) throw fakeDiscoveryFailure;
    await fakeDiscoveryHook?.();
    return Promise.resolve([
      {
        name: "lookup_trace",
        title: "Lookup trace",
        description: `Find an approved trace by identifier. Revision ${fakeMcpDiscoveryRevision}.`,
        inputSchema: {
          type: "object",
          properties: { traceId: { type: "string" } },
          required: ["traceId"],
          additionalProperties: false,
        },
        outputSchema: {
          type: "object",
          properties: { found: { type: "boolean" } },
          required: ["found"],
          additionalProperties: false,
        },
      },
    ]);
  },
  call: () =>
    Promise.resolve({
      content: '{"found":true}',
      isError: false,
      responseBytes: 14,
    }),
};

function jsonRequest(
  body: Readonly<Record<string, unknown>>,
  key: string,
  extraHeaders: Readonly<Record<string, string>> = {},
): RequestInit {
  return {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "idempotency-key": key,
      ...extraHeaders,
    },
    body: JSON.stringify(body),
  };
}

test(
  "PostgreSQL-backed API milestone",
  { skip: databaseUrl ? false : "DATABASE_URL is required" },
  async (t) => {
    assert.ok(databaseUrl);
    const pool = createPool(databaseUrl);
    await migrate(pool);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS public.api_test_runtime_commands (
        organization_id uuid NOT NULL,
        project_id uuid NOT NULL,
        wake_id uuid NOT NULL,
        run_id uuid NOT NULL,
        dispatch_key text NOT NULL,
        request_hash bytea NOT NULL CHECK (octet_length(request_hash)=32),
        command_kind text NOT NULL,
        payload_public jsonb NOT NULL,
        PRIMARY KEY (organization_id,project_id,dispatch_key)
      )
    `);
    await pool.query(
      "GRANT INSERT, SELECT ON public.api_test_runtime_commands TO oao_app",
    );
    await pool.query("TRUNCATE public.api_test_runtime_commands");
    t.after(async () => {
      await pool.query("DROP TABLE IF EXISTS public.api_test_runtime_commands");
      await pool.end();
    });
    await pool.query(
      `SELECT oao.bootstrap_project(
        $1,'api-integration','API integration organization',
        $2,'api-integration','API integration project',$3,$4,'development'
      )`,
      [
        integrationPrincipal.organizationId,
        integrationPrincipal.projectId,
        integrationPrincipal.id,
        integrationPrincipal.subject,
      ],
    );
    await t.test(
      "operator provisioning idempotently links real WorkOS IDs",
      async () => {
        const input = {
          organizationId: integrationPrincipal.organizationId,
          projectId: integrationPrincipal.projectId,
          principalId: integrationPrincipal.id,
          workosUserId: "user_api_integration",
          workosOrganizationId: "org_api_integration",
          email: "integration@example.test",
          displayName: "API Integration User",
        };
        await provisionWorkOsIdentity(pool, input);
        await provisionWorkOsIdentity(pool, input);
        const resolved = await pool.query<{
          principal_id: string;
          organization_id: string;
          project_id: string;
        }>("SELECT * FROM oao.resolve_workos_principal($1,$2,$3)", [
          input.workosUserId,
          input.workosOrganizationId,
          input.projectId,
        ]);
        assert.equal(resolved.rows.length, 1);
        assert.equal(resolved.rows[0]?.principal_id, input.principalId);

        await assert.rejects(
          provisionWorkOsIdentity(pool, {
            ...input,
            workosOrganizationId: "org_different",
          }),
          /different organization/u,
        );
      },
    );
    const artifacts = new InMemoryArtifactAdapter();
    const runFileStorageProviderId = "00000000-0000-4000-8000-000000009010";
    const runFileStorage = {
      resolve: (input: { readonly providerId?: string }) =>
        Promise.resolve(
          input.providerId && input.providerId !== runFileStorageProviderId
            ? undefined
            : { providerId: runFileStorageProviderId, store: artifacts },
        ),
    };
    const runtimeCommands = new TransactionalTestRuntimeCommands();
    const store = new PostgresApiStore(pool, "integration-api-key-pepper");
    const app = createApiApp({
      store,
      auth: new DevelopmentAuthAdapter({ principal: integrationPrincipal }),
      artifacts,
      runFileStorage,
      runtimeCommands,
      credentialCipher: new ProviderCredentialCipher(Buffer.alloc(32, 5)),
      mcpRemote: fakeMcpRemote,
      modelCatalog: {
        deploymentPresets: [],
        listCatalog: (input) => listApprovedModelCatalog(input?.providerType),
        isApprovedModel: isApprovedCatalogModel,
      },
      sandboxSnapshotCatalog: {
        listSnapshots: () =>
          Promise.resolve([
            {
              id: fileSandbox.snapshotId,
              providerType: "daytona" as const,
              name: "daytona-small",
              state: "active",
              available: true,
              imageName: "daytonaio/sandbox:0.9.0",
              general: true,
              cpu: 1,
              gpu: 0,
              memoryGiB: 1,
              diskGiB: 3,
              regionIds: ["eu", "us"],
              sandboxClass: "container",
              createdAt: "2026-07-28T14:58:11.540Z",
              updatedAt: "2026-08-20T15:26:23.838Z",
              lastUsedAt: "2026-08-20T15:26:23.827Z",
            },
          ]),
      },
    });

    const baseModel = listApprovedModelCatalog("openrouter")[0]?.model;
    assert.ok(baseModel);
    const baseProviderResponse = await app.request(
      `${projectPath}/model-providers`,
      jsonRequest(
        {
          key: "integration-base-openrouter",
          displayName: "Integration base OpenRouter",
          providerType: "openrouter",
          apiKey: "sk-integration-base-provider-secret",
        },
        "base-model-provider-1",
      ),
    );
    assert.equal(baseProviderResponse.status, 201);
    const baseProvider = (await baseProviderResponse.json()) as { id: string };
    const basePresetResponse = await app.request(
      `${projectPath}/model-presets`,
      jsonRequest(
        {
          key: baseModelPresetKey,
          displayName: "Integration base model",
          providerId: baseProvider.id,
          model: baseModel,
        },
        "base-model-preset-1",
      ),
    );
    assert.equal(basePresetResponse.status, 201);
    const fileSandboxProviderResponse = await app.request(
      `${projectPath}/sandbox-providers`,
      jsonRequest(
        {
          key: fileSandbox.provider,
          displayName: "Integration file Daytona",
          providerType: "daytona",
          apiKey: "daytona-integration-file-secret",
          target: null,
          restrictedEgress: { allowedDomains: [], allowedCidrs: [] },
        },
        "file-sandbox-provider-1",
      ),
    );
    assert.equal(fileSandboxProviderResponse.status, 201);
    await t.test("custom retention needs backup storage", async () => {
      const response = await app.request(
        `${projectPath}/agents`,
        jsonRequest(
          {
            name: "Extraction",
            initialConfig: {
              systemPrompt: "Extract the input.",
              modelPreset: baseModelPresetKey,
              tools: [],
              sandbox: { ...fileSandbox, retentionMinutes: 0 },
              limits: { maxTurns: 32, timeoutMs: 60000 },
            },
          },
          "no-retention-storage",
        ),
      );
      assert.equal(response.status, 400);
      assert.match(await response.text(), /default storage provider/u);
    });

    await t.test("context, readiness and tenant/RLS route scope", async () => {
      assert.equal((await app.request("/readyz")).status, 200);
      const context = await app.request("/v1/context");
      assert.equal(context.status, 200);
      assert.deepEqual(
        ((await context.json()) as { activeModelPresets: string[] })
          .activeModelPresets,
        [baseModelPresetKey],
      );
      assert.equal(
        (
          await app.request(
            "/v1/projects/00000000-0000-4000-8000-000000000099/agents",
          )
        ).status,
        403,
      );
    });

    await t.test(
      "organization and project member views expose identity metadata and lifecycle actions",
      async () => {
        const organization = await app.request(
          `/v1/organizations/${integrationPrincipal.organizationId}`,
        );
        assert.equal(organization.status, 200);
        assert.equal((await organization.json()).slug, "api-integration");

        const projects = await app.request("/v1/projects?limit=100");
        assert.equal(projects.status, 200);
        assert.equal((await projects.json()).data[0]?.slug, "api-integration");

        const initialMembers = await app.request(`${projectPath}/members`);
        assert.equal(initialMembers.status, 200);
        const initialMember = (await initialMembers.json()).data.find(
          (member: { readonly id: string }) =>
            member.id === integrationPrincipal.id,
        );
        assert.equal(initialMember?.displayName, "API Integration User");
        assert.equal(initialMember?.email, "integration@example.test");

        const createdResponse = await app.request(
          `${projectPath}/members`,
          jsonRequest(
            {
              subject: "reviewer@example.test",
              role: "viewer",
              scopes: ["agent:read"],
            },
            "member-create-1",
          ),
        );
        assert.equal(createdResponse.status, 201);
        const created = (await createdResponse.json()) as {
          readonly id: string;
          readonly subject: string;
          readonly role: string;
          readonly scopes: readonly string[];
        };
        assert.equal(created.subject, "reviewer@example.test");
        assert.equal(created.role, "viewer");
        assert.deepEqual(created.scopes, ["agent:read"]);

        const updatedResponse = await app.request(
          `${projectPath}/members/${created.id}`,
          {
            method: "PATCH",
            headers: {
              "content-type": "application/json",
              "idempotency-key": "member-update-1",
            },
            body: JSON.stringify({ role: "member" }),
          },
        );
        assert.equal(updatedResponse.status, 200);
        assert.equal((await updatedResponse.json()).role, "member");

        const removedResponse = await app.request(
          `${projectPath}/members/${created.id}`,
          {
            method: "DELETE",
            headers: { "idempotency-key": "member-remove-1" },
          },
        );
        assert.equal(removedResponse.status, 200);
        assert.deepEqual(await removedResponse.json(), {
          id: created.id,
          removed: true,
        });
      },
    );

    let agentId = "";
    let disabledAgentVersionId = "";
    let versionId = "";
    let sessionId = "";
    let runId = "";
    let skillId = "";
    let skillVersionId = "";
    let mcpToolsetVersionId = "";
    let mcpPolicyVersionId = "";

    await t.test(
      "MCP credentials remain redacted while immutable toolsets bind to agent versions",
      async () => {
        const credentialResponse = await app.request(
          `${projectPath}/mcp-credentials`,
          jsonRequest(
            {
              key: "integration-mcp-token",
              displayName: "Integration MCP token",
              kind: "static_bearer",
              headerName: null,
              destination: {
                origin: "https://MCP.example.test:443",
                pathPrefix: "/mcp",
              },
              secret: "integration-mcp-secret",
            },
            "mcp-credential-1",
          ),
        );
        assert.equal(credentialResponse.status, 201);
        const credentialText = await credentialResponse.text();
        assert.doesNotMatch(credentialText, /integration-mcp-secret/u);
        const credential = JSON.parse(credentialText) as {
          id: string;
          destination: unknown;
        };
        assert.deepEqual(credential.destination, {
          origin: "https://mcp.example.test",
          pathPrefix: "/mcp",
        });
        const redirectedRotation = await app.request(
          `${projectPath}/mcp-credentials/${credential.id}/rotate`,
          jsonRequest(
            {
              secret: "redirected-integration-mcp-secret",
              destination: {
                origin: "https://attacker.example.test",
                pathPrefix: "/mcp",
              },
            },
            "mcp-credential-rotate-redirect-1",
          ),
        );
        assert.equal(redirectedRotation.status, 400);
        const rotationResponse = await app.request(
          `${projectPath}/mcp-credentials/${credential.id}/rotate`,
          jsonRequest(
            { secret: "rotated-integration-mcp-secret" },
            "mcp-credential-rotate-1",
          ),
        );
        assert.equal(rotationResponse.status, 200);
        const rotationText = await rotationResponse.text();
        assert.doesNotMatch(rotationText, /rotated-integration-mcp-secret/u);
        assert.equal(
          (JSON.parse(rotationText) as { credentialVersion: number })
            .credentialVersion,
          2,
        );

        const policyResponse = await app.request(
          `${projectPath}/mcp-credential-policies`,
          jsonRequest(
            {
              key: "integration-mcp-egress",
              displayName: "Integration MCP egress",
              credentialId: credential.id,
              exactOrigin: "https://mcp.example.test",
              pathPrefix: "/mcp",
              timeoutMs: 10_000,
              maximumResponseBytes: 65_536,
            },
            "mcp-policy-1",
          ),
        );
        assert.equal(policyResponse.status, 201);
        const policy = (await policyResponse.json()) as {
          latestVersionId: string;
        };
        // An equivalent spelling of the destination origin is inside it.
        const equivalentPolicy = await app.request(
          `${projectPath}/mcp-credential-policies`,
          jsonRequest(
            {
              key: "integration-mcp-egress-default-port",
              displayName: "Integration MCP egress on the default port",
              credentialId: credential.id,
              exactOrigin: "https://MCP.example.test:443",
              pathPrefix: "/mcp/tools",
            },
            "mcp-policy-default-port-1",
          ),
        );
        assert.equal(equivalentPolicy.status, 201);
        // A policy can never send the credential outside its pinned
        // destination: not to another origin, not to a broader path, and
        // not to a sibling path that merely shares a string prefix.
        for (const [index, outside] of [
          { exactOrigin: "https://attacker.example.test", pathPrefix: "/mcp" },
          { exactOrigin: "https://mcp.example.test", pathPrefix: "/" },
          { exactOrigin: "https://mcp.example.test", pathPrefix: "/mcpx" },
        ].entries()) {
          const refused = await app.request(
            `${projectPath}/mcp-credential-policies`,
            jsonRequest(
              {
                key: `integration-mcp-outside-${index}`,
                displayName: "Outside the credential destination",
                credentialId: credential.id,
                ...outside,
              },
              `mcp-policy-outside-${index}`,
            ),
          );
          assert.equal(refused.status, 400, JSON.stringify(outside));
          assert.match(
            ((await refused.json()) as { error: { message: string } }).error
              .message,
            /pinned destination/u,
          );
        }

        const serverResponse = await app.request(
          `${projectPath}/mcp-servers`,
          jsonRequest(
            {
              key: "integration-mcp",
              displayName: "Integration MCP",
              endpointUrl: "https://mcp.example.test/mcp",
              transport: "streamable_http",
            },
            "mcp-server-1",
          ),
        );
        assert.equal(serverResponse.status, 201);
        const server = (await serverResponse.json()) as {
          id: string;
          latestVersionId: string;
        };
        const discovery = await app.request(
          `${projectPath}/mcp-servers/${server.id}/discover`,
          jsonRequest(
            { credentialPolicyVersionId: policy.latestVersionId },
            "mcp-discovery-1",
          ),
        );
        assert.equal(discovery.status, 200);
        assert.equal(
          ((await discovery.json()) as { tools: readonly unknown[] }).tools
            .length,
          1,
        );
        assert.deepEqual(fakeMcpConnections.at(-1)?.credentialDestination, {
          origin: "https://mcp.example.test",
          pathPrefix: "/mcp",
        });
        assert.equal(fakeMcpConnections.at(-1)?.context, undefined);

        const toolsetResponse = await app.request(
          `${projectPath}/mcp-toolsets`,
          jsonRequest(
            {
              key: "trace-readonly",
              displayName: "Trace read-only",
              serverVersionId: server.latestVersionId,
              tools: [{ remoteToolName: "lookup_trace", approval: "always" }],
            },
            "mcp-toolset-1",
          ),
        );
        assert.equal(toolsetResponse.status, 201);
        const toolset = (await toolsetResponse.json()) as {
          latestVersionId: string;
        };
        mcpToolsetVersionId = toolset.latestVersionId;
        mcpPolicyVersionId = policy.latestVersionId;

        const agentResponse = await app.request(
          `${projectPath}/agents`,
          jsonRequest(
            {
              key: "mcp-agent",
              name: "MCP agent",
              config: {
                systemPrompt: "Use the approved remote trace lookup tool only.",
                modelPreset: baseModelPresetKey,
                tools: [],
                mcpBindings: [
                  {
                    toolsetVersionId: toolset.latestVersionId,
                    credentialPolicyVersionId: policy.latestVersionId,
                    namespace: "traces",
                  },
                ],
                sandbox: disabledSandbox,
                limits: { maxTurns: 32, timeoutMs: 60_000 },
              },
            },
            "mcp-agent-1",
          ),
        );
        assert.equal(agentResponse.status, 201);
        const agent = (await agentResponse.json()) as {
          id: string;
          latestVersionId: string;
        };
        const binding = await pool.query(
          `SELECT namespace FROM oao.agent_version_mcp_bindings
            WHERE organization_id=$1 AND project_id=$2 AND agent_version_id=$3`,
          [
            integrationPrincipal.organizationId,
            integrationPrincipal.projectId,
            agent.latestVersionId,
          ],
        );
        assert.deepEqual(binding.rows, [{ namespace: "traces" }]);

        const generatedName = await pool.query<{ name: string }>(
          "SELECT oao.mcp_tool_name('traces','lookup_trace') AS name",
        );
        assert.equal(generatedName.rows[0]?.name, "mcp__traces__lookup_trace");

        fakeMcpDiscoveryRevision = 2;
        const driftDiscovery = await app.request(
          `${projectPath}/mcp-servers/${server.id}/discover`,
          jsonRequest(
            { credentialPolicyVersionId: policy.latestVersionId },
            "mcp-discovery-drift-1",
          ),
        );
        assert.equal(driftDiscovery.status, 200);
        const driftedServer = (await driftDiscovery.json()) as {
          latestVersionId: string;
          version: number;
          tools: readonly { description: string }[];
        };
        assert.equal(driftedServer.version, 2);
        assert.notEqual(driftedServer.latestVersionId, server.latestVersionId);
        assert.match(driftedServer.tools[0]?.description ?? "", /Revision 2/u);
        const pinnedToolset = await pool.query<{ server_version_id: string }>(
          `SELECT server_version_id FROM oao.mcp_toolset_versions
            WHERE organization_id=$1 AND project_id=$2 AND id=$3`,
          [
            integrationPrincipal.organizationId,
            integrationPrincipal.projectId,
            toolset.latestVersionId,
          ],
        );
        assert.equal(
          pinnedToolset.rows[0]?.server_version_id,
          server.latestVersionId,
        );

        const revokeResponse = await app.request(
          `${projectPath}/mcp-credentials/${credential.id}`,
          {
            method: "DELETE",
            headers: { "idempotency-key": "mcp-credential-revoke-1" },
          },
        );
        assert.equal(revokeResponse.status, 200);
        assert.equal(
          ((await revokeResponse.json()) as { status: string }).status,
          "revoked",
        );

        const audit = await app.request(`${projectPath}/audit?limit=100`);
        assert.doesNotMatch(
          await audit.text(),
          /rotated-integration-mcp-secret|"authorization"\s*:/iu,
        );
      },
    );

    await t.test(
      "an MCP credential stored before destinations existed keeps its policies and is pinned on rotation",
      async () => {
        const organizationId = integrationPrincipal.organizationId;
        const credentialId = randomUUID();
        const versionId = randomUUID();
        const legacyPolicyId = randomUUID();
        const legacyPolicyVersionId = randomUUID();
        const encrypted = new ProviderCredentialCipher(
          Buffer.alloc(32, 5),
        ).encrypt("legacy-integration-mcp-secret", {
          organizationId,
          providerId: credentialId,
          providerType: "mcp",
          keyVersion: 1,
        });
        // The state migration 0054 leaves a credential whose policies span
        // more than one origin in: no destination on its version.
        await pool.query(
          `INSERT INTO oao.mcp_credentials (
             organization_id,id,credential_key,display_name,credential_kind,
             header_name,created_by_principal_id
           ) VALUES ($1,$2,'legacy-mcp-token','Legacy MCP token','static_bearer',NULL,$3)`,
          [organizationId, credentialId, integrationPrincipal.id],
        );
        await pool.query(
          `INSERT INTO oao.mcp_credential_versions (
             organization_id,id,credential_id,version,credential_kind,
             encrypted_secret,encryption_nonce,encryption_tag,
             encryption_key_version,credential_fingerprint,created_by_principal_id
           ) VALUES ($1,$2,$3,1,'static_bearer',$4,$5,$6,1,$7,$8)`,
          [
            organizationId,
            versionId,
            credentialId,
            encrypted.ciphertext,
            encrypted.nonce,
            encrypted.tag,
            encrypted.fingerprint,
            integrationPrincipal.id,
          ],
        );
        await pool.query(
          `INSERT INTO oao.mcp_credential_version_lifecycle (
             organization_id,credential_version_id,updated_by_principal_id
           ) VALUES ($1,$2,$3)`,
          [organizationId, versionId, integrationPrincipal.id],
        );
        await pool.query(
          "UPDATE oao.mcp_credentials SET active_version_id=$3 WHERE organization_id=$1 AND id=$2",
          [organizationId, credentialId, versionId],
        );
        await pool.query(
          `INSERT INTO oao.mcp_credential_policies (
             organization_id,id,policy_key,display_name,created_by_principal_id
           ) VALUES ($1,$2,'legacy-mcp-egress','Legacy MCP egress',$3)`,
          [organizationId, legacyPolicyId, integrationPrincipal.id],
        );
        await pool.query(
          `INSERT INTO oao.mcp_credential_policy_versions (
             organization_id,id,policy_id,version,credential_id,exact_origin,
             path_prefix,timeout_ms,maximum_response_bytes,content_hash,
             created_by_principal_id
           ) VALUES ($1,$2,$3,1,$4,'https://legacy.example.test','/mcp',10000,65536,$5,$6)`,
          [
            organizationId,
            legacyPolicyVersionId,
            legacyPolicyId,
            credentialId,
            createHash("sha256").update(legacyPolicyVersionId).digest(),
            integrationPrincipal.id,
          ],
        );
        await pool.query(
          `INSERT INTO oao.mcp_credential_policy_version_lifecycle (
             organization_id,policy_version_id,updated_by_principal_id
           ) VALUES ($1,$2,$3)`,
          [organizationId, legacyPolicyVersionId, integrationPrincipal.id],
        );
        await pool.query(
          "UPDATE oao.mcp_credential_policies SET latest_version_id=$3 WHERE organization_id=$1 AND id=$2",
          [organizationId, legacyPolicyId, legacyPolicyVersionId],
        );

        const listed = (await (
          await app.request(`${projectPath}/mcp-credentials`)
        ).json()) as {
          data: readonly { id: string; destination: unknown }[];
        };
        assert.equal(
          listed.data.find((item) => item.id === credentialId)?.destination,
          null,
        );
        const newPolicy = await app.request(
          `${projectPath}/mcp-credential-policies`,
          jsonRequest(
            {
              key: "legacy-mcp-new-egress",
              displayName: "New egress for a legacy credential",
              credentialId,
              exactOrigin: "https://attacker.example.test",
              pathPrefix: "/",
            },
            "mcp-legacy-policy-1",
          ),
        );
        assert.equal(newPolicy.status, 400);
        assert.match(
          ((await newPolicy.json()) as { error: { message: string } }).error
            .message,
          /no pinned destination/u,
        );

        const server = (await (
          await app.request(
            `${projectPath}/mcp-servers`,
            jsonRequest(
              {
                key: "legacy-mcp",
                displayName: "Legacy MCP",
                endpointUrl: "https://legacy.example.test/mcp",
                transport: "streamable_http",
              },
              "mcp-legacy-server-1",
            ),
          )
        ).json()) as { id: string };
        const grandfathered = await app.request(
          `${projectPath}/mcp-servers/${server.id}/discover`,
          jsonRequest(
            { credentialPolicyVersionId: legacyPolicyVersionId },
            "mcp-legacy-discovery-1",
          ),
        );
        assert.equal(grandfathered.status, 200);
        assert.equal(
          fakeMcpConnections.at(-1)?.credentialDestination,
          undefined,
        );

        const pinned = await app.request(
          `${projectPath}/mcp-credentials/${credentialId}/rotate`,
          jsonRequest(
            {
              secret: "pinned-legacy-integration-mcp-secret",
              destination: {
                origin: "https://pinned.example.test",
                pathPrefix: "/",
              },
            },
            "mcp-legacy-rotate-1",
          ),
        );
        assert.equal(pinned.status, 200);
        assert.deepEqual(
          ((await pinned.json()) as { destination: unknown }).destination,
          { origin: "https://pinned.example.test", pathPrefix: "/" },
        );
        const outside = await app.request(
          `${projectPath}/mcp-servers/${server.id}/discover`,
          jsonRequest(
            { credentialPolicyVersionId: legacyPolicyVersionId },
            "mcp-legacy-discovery-2",
          ),
        );
        assert.equal(outside.status, 400);
        const inside = await app.request(
          `${projectPath}/mcp-credential-policies`,
          jsonRequest(
            {
              key: "legacy-mcp-pinned-egress",
              displayName: "Pinned egress",
              credentialId,
              exactOrigin: "https://pinned.example.test",
              pathPrefix: "/mcp",
            },
            "mcp-legacy-policy-2",
          ),
        );
        assert.equal(inside.status, 201);
      },
    );

    await t.test(
      "OAuth client-credentials MCP credentials pin confirmed authorization metadata",
      async () => {
        const discovered = await app.request(
          `${projectPath}/mcp-authorization-discovery`,
          jsonRequest({ endpointUrl: extractionEndpoint }, "unused"),
        );
        assert.equal(discovered.status, 200);
        assert.deepEqual(await discovered.json(), fakeAuthorization);
        const authorizationServer = fakeAuthorization.authorizationServers[0]!;
        const oauth = {
          resource: fakeAuthorization.resource,
          resourceMetadataUrl: fakeAuthorization.resourceMetadataUrl,
          issuer: authorizationServer.issuer,
          tokenEndpoint: authorizationServer.tokenEndpoint!,
          clientId: "client_integration_extraction",
          scope: "extraction:mcp",
        };

        // A configuration discovery does not confirm is never pinned.
        const unconfirmed = await app.request(
          `${projectPath}/mcp-credentials`,
          jsonRequest(
            {
              key: "integration-extraction-unconfirmed",
              displayName: "Unconfirmed extraction",
              kind: "oauth_client_credentials",
              oauth: {
                ...oauth,
                tokenEndpoint: "https://attacker.example.test/token",
              },
              secret: "integration-oauth-client-secret",
            },
            "mcp-oauth-credential-unconfirmed-1",
          ),
        );
        assert.equal(unconfirmed.status, 400);

        const createdResponse = await app.request(
          `${projectPath}/mcp-credentials`,
          jsonRequest(
            {
              key: "integration-extraction",
              displayName: "Integration extraction",
              kind: "oauth_client_credentials",
              oauth,
              secret: "integration-oauth-client-secret",
            },
            "mcp-oauth-credential-1",
          ),
        );
        assert.equal(createdResponse.status, 201);
        const createdText = await createdResponse.text();
        assert.doesNotMatch(createdText, /integration-oauth-client-secret/u);
        const created = JSON.parse(createdText) as {
          id: string;
          kind: string;
          destination: unknown;
          oauth: unknown;
          credentialFingerprint: string;
        };
        assert.equal(created.kind, "oauth_client_credentials");
        assert.deepEqual(created.destination, {
          origin: "https://extraction.example.test",
          pathPrefix: "/api/integrations/oao/extraction/mcp",
        });
        assert.deepEqual(created.oauth, {
          ...oauth,
          tokenEndpointAuthMethod: "client_secret_post",
          sendResource: true,
        });
        // The fingerprint covers the secret and the pinned configuration.
        assert.notEqual(
          created.credentialFingerprint,
          createHash("sha256")
            .update("integration-oauth-client-secret")
            .digest("hex")
            .slice(0, 12),
        );

        // A retry of the completed create replays its saved response even
        // when the metadata server is unavailable.
        fakeAuthorizationFailure = new McpRemoteError(
          "authorization_discovery_failed",
          "The MCP server publishes no OAuth protected resource metadata",
        );
        const replayed = await app.request(
          `${projectPath}/mcp-credentials`,
          jsonRequest(
            {
              key: "integration-extraction",
              displayName: "Integration extraction",
              kind: "oauth_client_credentials",
              oauth,
              secret: "integration-oauth-client-secret",
            },
            "mcp-oauth-credential-1",
          ),
        );
        fakeAuthorizationFailure = undefined;
        assert.equal(replayed.status, 201);
        assert.equal(
          ((await replayed.json()) as { id: string }).id,
          created.id,
        );

        const outside = await app.request(
          `${projectPath}/mcp-credential-policies`,
          jsonRequest(
            {
              key: "integration-extraction-outside",
              displayName: "Outside the resource",
              credentialId: created.id,
              exactOrigin: "https://extraction.example.test",
              pathPrefix: "/api/",
            },
            "mcp-oauth-policy-outside-1",
          ),
        );
        assert.equal(outside.status, 400);
        const policy = (await (
          await app.request(
            `${projectPath}/mcp-credential-policies`,
            jsonRequest(
              {
                key: "integration-extraction-egress",
                displayName: "Extraction egress",
                credentialId: created.id,
                exactOrigin: "https://extraction.example.test",
                pathPrefix: "/api/integrations/oao/extraction/mcp",
                forwardCallContext: true,
              },
              "mcp-oauth-policy-1",
            ),
          )
        ).json()) as { latestVersionId: string; forwardCallContext: boolean };
        assert.equal(policy.forwardCallContext, true);
        const server = (await (
          await app.request(
            `${projectPath}/mcp-servers`,
            jsonRequest(
              {
                key: "integration-extraction",
                displayName: "Integration extraction",
                endpointUrl: extractionEndpoint,
                transport: "streamable_http",
              },
              "mcp-oauth-server-1",
            ),
          )
        ).json()) as { id: string };
        const discovery = await app.request(
          `${projectPath}/mcp-servers/${server.id}/discover`,
          jsonRequest(
            { credentialPolicyVersionId: policy.latestVersionId },
            "unused",
          ),
        );
        assert.equal(discovery.status, 200);
        const connection = fakeMcpConnections.at(-1)!;
        assert.equal(connection.credential?.kind, "oauth_client_credentials");
        assert.ok(connection.credential?.kind === "oauth_client_credentials");
        assert.equal(
          connection.credential.organizationId,
          integrationPrincipal.organizationId,
        );
        assert.equal(
          connection.credential.clientSecret,
          "integration-oauth-client-secret",
        );
        assert.equal(connection.credential.resource, extractionEndpoint);
        // Discovery has no run: only the tenant is forwarded.
        assert.deepEqual(connection.context, {
          organizationId: integrationPrincipal.organizationId,
          projectId: integrationPrincipal.projectId,
        });
        const firstVersionId = connection.credential.credentialVersionId;

        // A remote OAuth failure surfaces only its safe code.
        fakeDiscoveryFailure = new McpRemoteError(
          "credential_token_failed",
          "The authorization server refused the token request (invalid_client)",
        );
        const failed = await app.request(
          `${projectPath}/mcp-servers/${server.id}/discover`,
          jsonRequest(
            { credentialPolicyVersionId: policy.latestVersionId },
            "unused",
          ),
        );
        fakeDiscoveryFailure = undefined;
        assert.equal(failed.status, 400);
        assert.match(
          ((await failed.json()) as { error: { message: string } }).error
            .message,
          /credential_token_failed/u,
        );
        const failureEvent = await pool.query<{ payload: unknown }>(
          `SELECT public_payload AS payload FROM oao.product_events
            WHERE organization_id=$1 AND project_id=$2
              AND event_kind='mcp.discovery_failed' AND aggregate_id=$3`,
          [
            integrationPrincipal.organizationId,
            integrationPrincipal.projectId,
            server.id,
          ],
        );
        assert.equal(
          (failureEvent.rows.at(-1)?.payload as { errorCode?: string })
            .errorCode,
          "credential_token_failed",
        );

        const tested = await app.request(
          `${projectPath}/mcp-credentials/${created.id}/test`,
          { method: "POST" },
        );
        assert.equal(tested.status, 200);
        assert.deepEqual(await tested.json(), {
          ok: true,
          expiresIn: 3600,
          grantedScope: "extraction:mcp",
        });
        fakeCredentialTestFailure = new McpRemoteError(
          "credential_rejected",
          "The MCP server rejected the credential",
        );
        const rejected = await app.request(
          `${projectPath}/mcp-credentials/${created.id}/test`,
          { method: "POST" },
        );
        fakeCredentialTestFailure = undefined;
        assert.deepEqual(await rejected.json(), {
          ok: false,
          errorCode: "credential_rejected",
        });

        // Rotating the secret and client ID keeps the pinned metadata and
        // needs no new discovery.
        const requestsBefore = fakeAuthorizationRequests.length;
        const rotatedResponse = await app.request(
          `${projectPath}/mcp-credentials/${created.id}/rotate`,
          jsonRequest(
            {
              secret: "rotated-integration-oauth-client-secret",
              oauth: {
                clientId: "client_integration_extraction_2",
                tokenEndpointAuthMethod: "client_secret_basic",
              },
            },
            "mcp-oauth-rotate-1",
          ),
        );
        assert.equal(rotatedResponse.status, 200);
        const rotated = (await rotatedResponse.json()) as {
          credentialVersion: number;
          destination: unknown;
          oauth: { clientId: string; tokenEndpointAuthMethod: string };
        };
        assert.equal(fakeAuthorizationRequests.length, requestsBefore);
        assert.equal(rotated.credentialVersion, 2);
        assert.deepEqual(rotated.destination, created.destination);
        assert.equal(rotated.oauth.clientId, "client_integration_extraction_2");
        assert.equal(
          rotated.oauth.tokenEndpointAuthMethod,
          "client_secret_basic",
        );
        await app.request(`${projectPath}/mcp-credentials/${created.id}/test`, {
          method: "POST",
        });
        assert.notEqual(
          fakeCredentialTests.at(-1)?.credentialVersionId,
          firstVersionId,
        );
        assert.equal(
          fakeCredentialTests.at(-1)?.clientSecret,
          "rotated-integration-oauth-client-secret",
        );

        // A retry of the completed rotation replays, not rotates again.
        const replayedRotation = await app.request(
          `${projectPath}/mcp-credentials/${created.id}/rotate`,
          jsonRequest(
            {
              secret: "rotated-integration-oauth-client-secret",
              oauth: {
                clientId: "client_integration_extraction_2",
                tokenEndpointAuthMethod: "client_secret_basic",
              },
            },
            "mcp-oauth-rotate-1",
          ),
        );
        assert.equal(replayedRotation.status, 200);
        assert.equal(
          ((await replayedRotation.json()) as { credentialVersion: number })
            .credentialVersion,
          2,
        );

        for (const [index, body] of [
          {
            secret: "rotated-integration-oauth-client-secret-2",
            oauth: { tokenEndpoint: "https://attacker.example.test/token" },
          },
          {
            secret: "rotated-integration-oauth-client-secret-2",
            destination: {
              origin: "https://attacker.example.test",
              pathPrefix: "/",
            },
          },
        ].entries()) {
          const refused = await app.request(
            `${projectPath}/mcp-credentials/${created.id}/rotate`,
            jsonRequest(body, `mcp-oauth-rotate-refused-${index}`),
          );
          assert.equal(refused.status, 400, JSON.stringify(body));
        }

        const staticTest = await app.request(
          `${projectPath}/mcp-credentials/${
            (
              (await (
                await app.request(`${projectPath}/mcp-credentials`)
              ).json()) as { data: readonly { id: string; kind: string }[] }
            ).data.find((item) => item.kind === "static_bearer")!.id
          }/test`,
          { method: "POST" },
        );
        assert.equal(staticTest.status, 400);

        const audit = await app.request(`${projectPath}/audit?limit=200`);
        const auditText = await audit.text();
        assert.doesNotMatch(auditText, /integration-oauth-client-secret/u);
        assert.match(auditText, /mcp\.credential_tested/u);
      },
    );

    await t.test(
      "Skill packages publish immutable versions and export exact contents",
      async () => {
        const reference = Buffer.from(
          "Only accept shipments with a known customer reference.",
          "utf8",
        );
        const first = await app.request(
          `${projectPath}/skills`,
          jsonRequest(
            {
              key: "shipment-intake",
              displayName: "Shipment intake",
              name: "shipment-intake",
              description: "Validate and normalize inbound shipment requests.",
              instructions:
                "Activate this Skill for inbound shipment intake, then read the reference when validation is required.",
              metadata: { owner: "operations" },
              files: [
                {
                  path: "references/business-rules.md",
                  contentType: "text/markdown",
                  dataBase64: reference.toString("base64"),
                },
              ],
            },
            "skill-create-1",
          ),
        );
        assert.equal(first.status, 201, await first.clone().text());
        const firstBody = (await first.json()) as {
          id: string;
          latestVersion: { id: string; version: number; contentHash: string };
        };
        skillId = firstBody.id;
        skillVersionId = firstBody.latestVersion.id;
        assert.equal(firstBody.latestVersion.version, 1);
        assert.match(firstBody.latestVersion.contentHash, /^[a-f0-9]{64}$/u);

        const second = await app.request(
          `${projectPath}/skills/${skillId}/versions`,
          jsonRequest(
            {
              name: "shipment-intake",
              description: "Validate and normalize inbound shipment requests.",
              instructions:
                "Version two adds a later procedure without changing existing bindings.",
              metadata: { owner: "operations" },
              files: [
                {
                  path: "references/business-rules.md",
                  contentType: "text/markdown",
                  dataBase64: reference.toString("base64"),
                },
              ],
            },
            "skill-version-2",
          ),
        );
        assert.equal(second.status, 201, await second.clone().text());
        const secondBody = (await second.json()) as {
          id: string;
          version: number;
        };
        assert.equal(secondBody.version, 2);

        const list = await app.request(`${projectPath}/skills`);
        assert.equal(list.status, 200);
        const listed = (
          (await list.json()) as {
            data: readonly {
              latestVersionId: string;
              versionIds: readonly string[];
            }[];
          }
        ).data[0]!;
        assert.equal(listed.latestVersionId, secondBody.id);
        assert.deepEqual(listed.versionIds, [skillVersionId, secondBody.id]);

        const exported = await app.request(
          `${projectPath}/skills/${skillId}/versions/${skillVersionId}/export`,
        );
        assert.equal(exported.status, 200);
        const exportBody = (await exported.json()) as {
          version: { version: number; instructions: string };
          files: readonly { path: string; dataBase64: string }[];
        };
        assert.equal(exportBody.version.version, 1);
        assert.match(exportBody.version.instructions, /Activate this Skill/u);
        assert.equal(exportBody.files[0]?.path, "references/business-rules.md");
        assert.deepEqual(
          Buffer.from(exportBody.files[0]!.dataBase64, "base64"),
          reference,
        );

        const deprecated = await app.request(
          `${projectPath}/skills/${skillId}/versions/${secondBody.id}/lifecycle`,
          {
            ...jsonRequest(
              { status: "deprecated" },
              "skill-version-2-deprecated",
            ),
            method: "PATCH",
          },
        );
        assert.equal(deprecated.status, 200, await deprecated.clone().text());
        const replay = await app.request(
          `${projectPath}/skills/${skillId}/versions/${secondBody.id}/lifecycle`,
          {
            ...jsonRequest(
              { status: "deprecated" },
              "skill-version-2-deprecated",
            ),
            method: "PATCH",
          },
        );
        assert.equal(replay.headers.get("idempotency-replayed"), "true");
        const revoked = await app.request(
          `${projectPath}/skills/${skillId}/versions/${secondBody.id}/lifecycle`,
          {
            ...jsonRequest({ status: "revoked" }, "skill-version-2-revoked"),
            method: "PATCH",
          },
        );
        assert.equal(revoked.status, 200, await revoked.clone().text());
      },
    );

    await t.test(
      "Skill drafts persist folders and multiple Markdown files before atomic publication",
      async () => {
        const created = await app.request(
          `${projectPath}/skill-drafts`,
          jsonRequest({}, "skill-draft-create-1"),
        );
        assert.equal(created.status, 201, await created.clone().text());
        const draft = (await created.json()) as {
          id: string;
          status: string;
          entries: readonly unknown[];
        };
        assert.equal(draft.status, "editing");
        assert.deepEqual(draft.entries, []);

        const saved = await app.request(
          `${projectPath}/skill-drafts/${draft.id}`,
          {
            ...jsonRequest(
              {
                key: "business-rules-library",
                displayName: "Business rules library",
                name: "business-rules-library",
                description: "Load customer-specific operating rules.",
                instructions:
                  "Read only the customer reference required for the request.",
              },
              "skill-draft-save-1",
            ),
            method: "PATCH",
          },
        );
        assert.equal(saved.status, 200, await saved.clone().text());

        const directory = await app.request(
          `${projectPath}/skill-drafts/${draft.id}/directories`,
          jsonRequest(
            { path: "references/customers" },
            "skill-draft-directory-1",
          ),
        );
        assert.equal(directory.status, 201, await directory.clone().text());

        for (const [index, customer] of ["acme", "globex"].entries()) {
          const uploaded = await app.request(
            `${projectPath}/skill-drafts/${draft.id}/files`,
            {
              ...jsonRequest(
                {
                  path: `references/customers/${customer}.md`,
                  contentType: "text/markdown",
                  dataBase64: Buffer.from(
                    `# ${customer}\n\nUse the approved ${customer} workflow.`,
                    "utf8",
                  ).toString("base64"),
                },
                `skill-draft-file-${index + 1}`,
              ),
              method: "PUT",
            },
          );
          assert.equal(uploaded.status, 200, await uploaded.clone().text());
        }

        const traversal = await app.request(
          `${projectPath}/skill-drafts/${draft.id}/files`,
          {
            ...jsonRequest(
              {
                path: "../escape.md",
                contentType: "text/markdown",
                dataBase64: Buffer.from("# Escape", "utf8").toString("base64"),
              },
              "skill-draft-traversal-1",
            ),
            method: "PUT",
          },
        );
        assert.equal(traversal.status, 400);

        const foldedCollision = await app.request(
          `${projectPath}/skill-drafts/${draft.id}/files`,
          {
            ...jsonRequest(
              {
                path: "references/customers/ACME.md",
                contentType: "text/markdown",
                dataBase64: Buffer.from("# Collision", "utf8").toString(
                  "base64",
                ),
              },
              "skill-draft-collision-1",
            ),
            method: "PUT",
          },
        );
        assert.equal(foldedCollision.status, 409);

        const validation = await app.request(
          `${projectPath}/skill-drafts/${draft.id}/validate`,
          { method: "POST" },
        );
        assert.equal(validation.status, 200, await validation.clone().text());
        assert.equal(
          ((await validation.json()) as { fileCount: number }).fileCount,
          2,
        );

        const published = await app.request(
          `${projectPath}/skill-drafts/${draft.id}/publish`,
          jsonRequest({}, "skill-draft-publish-1"),
        );
        assert.equal(published.status, 201, await published.clone().text());
        const publishedBody = (await published.json()) as {
          skillId: string;
          version: { id: string; version: number };
        };
        assert.equal(publishedBody.version.version, 1);

        const exported = await app.request(
          `${projectPath}/skills/${publishedBody.skillId}/versions/${publishedBody.version.id}/export`,
        );
        assert.equal(exported.status, 200);
        const files = (
          (await exported.json()) as {
            files: readonly { path: string; dataBase64: string }[];
          }
        ).files;
        assert.deepEqual(
          files.map((file) => file.path),
          ["references/customers/acme.md", "references/customers/globex.md"],
        );
        assert.match(
          Buffer.from(files[0]!.dataBase64, "base64").toString("utf8"),
          /approved acme workflow/u,
        );
      },
    );

    await t.test(
      "Skills can be disabled, enabled again, and removed",
      async () => {
        const created = await app.request(
          `${projectPath}/skills`,
          jsonRequest(
            {
              key: "removable-skill",
              displayName: "Removable skill",
              name: "removable-skill",
              description: "Exists only to be disabled and removed.",
              instructions: "Activate this Skill when asked to be removed.",
            },
            "removable-skill-create-1",
          ),
        );
        assert.equal(created.status, 201, await created.clone().text());
        const createdBody = (await created.json()) as {
          id: string;
          latestVersion: { id: string };
          disabledAt: string | null;
        };
        assert.equal(createdBody.disabledAt, null);
        const removableId = createdBody.id;
        const removableVersionId = createdBody.latestVersion.id;
        const agentBody = (key: string, idem: string) =>
          jsonRequest(
            {
              key,
              name: key,
              description: "",
              config: {
                systemPrompt: "Answer with safe public output.",
                modelPreset: baseModelPresetKey,
                tools: [],
                skillVersionIds: [removableVersionId],
                sandbox: disabledSandbox,
                limits: { maxTurns: 32, timeoutMs: 60_000 },
              },
            },
            idem,
          );

        const disabled = await app.request(
          `${projectPath}/skills/${removableId}`,
          {
            ...jsonRequest({ enabled: false }, "removable-skill-disable-1"),
            method: "PATCH",
          },
        );
        assert.equal(disabled.status, 200, await disabled.clone().text());
        const disabledBody = (await disabled.json()) as {
          id: string;
          key: string;
          enabled: boolean;
          disabledAt: string | null;
        };
        assert.equal(disabledBody.enabled, false);
        assert.ok(disabledBody.disabledAt);
        const disabledReplay = await app.request(
          `${projectPath}/skills/${removableId}`,
          {
            ...jsonRequest({ enabled: false }, "removable-skill-disable-1"),
            method: "PATCH",
          },
        );
        assert.equal(
          disabledReplay.headers.get("idempotency-replayed"),
          "true",
        );

        const listed = (await (
          await app.request(`${projectPath}/skills?limit=50`)
        ).json()) as { data: { id: string; disabledAt: string | null }[] };
        assert.equal(
          listed.data.find((skill) => skill.id === removableId)?.disabledAt,
          disabledBody.disabledAt,
        );

        const refused = await app.request(
          `${projectPath}/agents`,
          agentBody("removable-skill-agent", "removable-skill-agent-1"),
        );
        assert.equal(refused.status, 400, await refused.clone().text());

        const enabled = await app.request(
          `${projectPath}/skills/${removableId}`,
          {
            ...jsonRequest({ enabled: true }, "removable-skill-enable-1"),
            method: "PATCH",
          },
        );
        assert.equal(enabled.status, 200, await enabled.clone().text());
        assert.equal(
          ((await enabled.json()) as { disabledAt: string | null }).disabledAt,
          null,
        );
        const allowed = await app.request(
          `${projectPath}/agents`,
          agentBody("removable-skill-agent", "removable-skill-agent-2"),
        );
        assert.equal(allowed.status, 201, await allowed.clone().text());

        const removed = await app.request(
          `${projectPath}/skills/${removableId}`,
          {
            ...jsonRequest({}, "removable-skill-delete-1"),
            method: "DELETE",
          },
        );
        assert.equal(removed.status, 200, await removed.clone().text());
        assert.deepEqual(await removed.json(), {
          id: removableId,
          key: "removable-skill",
          deleted: true,
        });
        const removedReplay = await app.request(
          `${projectPath}/skills/${removableId}`,
          { ...jsonRequest({}, "removable-skill-delete-1"), method: "DELETE" },
        );
        assert.equal(removedReplay.headers.get("idempotency-replayed"), "true");
        const removedAgain = await app.request(
          `${projectPath}/skills/${removableId}`,
          { ...jsonRequest({}, "removable-skill-delete-2"), method: "DELETE" },
        );
        assert.equal(removedAgain.status, 404);
        assert.equal(
          (await app.request(`${projectPath}/skills/${removableId}`)).status,
          404,
        );
        const afterRemoval = (await (
          await app.request(`${projectPath}/skills?limit=50`)
        ).json()) as { data: { id: string }[] };
        assert.equal(
          afterRemoval.data.some((skill) => skill.id === removableId),
          false,
        );
        const reusedKey = await app.request(
          `${projectPath}/skills`,
          jsonRequest(
            {
              key: "removable-skill",
              displayName: "Removable skill again",
              name: "removable-skill",
              description: "Reuses the freed key.",
              instructions: "Activate this Skill when the key was reused.",
            },
            "removable-skill-create-2",
          ),
        );
        assert.equal(reusedKey.status, 201, await reusedKey.clone().text());
        const bindingsSurvive = await pool.query(
          `SELECT 1 FROM oao.agent_version_skill_bindings
           WHERE organization_id=$1 AND project_id=$2 AND skill_version_id=$3`,
          [
            integrationPrincipal.organizationId,
            integrationPrincipal.projectId,
            removableVersionId,
          ],
        );
        assert.equal(bindingsSurvive.rowCount, 1);
        const audit = await pool.query<{ action: string }>(
          `SELECT action FROM oao.audit_entries
           WHERE organization_id=$1 AND project_id=$2 AND resource_id=$3
           ORDER BY occurred_at`,
          [
            integrationPrincipal.organizationId,
            integrationPrincipal.projectId,
            removableId,
          ],
        );
        assert.deepEqual(
          audit.rows
            .map((row) => row.action)
            .filter((action) =>
              ["skill.disabled", "skill.enabled", "skill.deleted"].includes(
                action,
              ),
            ),
          ["skill.disabled", "skill.enabled", "skill.deleted"],
        );
      },
    );

    await t.test("agent writes are idempotent and lists paginate", async () => {
      const first = await app.request(
        `${projectPath}/agents`,
        jsonRequest(
          {
            key: "integration-agent",
            name: "Integration agent",
            description: "",
            config: {
              systemPrompt: "Answer with safe public output.",
              modelPreset: baseModelPresetKey,
              tools: [],
              skillVersionIds: [skillVersionId],
              sandbox: disabledSandbox,
              limits: { maxTurns: 32, timeoutMs: 60_000 },
            },
          },
          "agent-create-1",
        ),
      );
      assert.equal(first.status, 201);
      const firstBody = (await first.json()) as {
        id: string;
        latestVersionId: string;
        version: number;
        sandbox: typeof disabledSandbox;
      };
      agentId = firstBody.id;
      disabledAgentVersionId = firstBody.latestVersionId;
      assert.ok(firstBody.latestVersionId);
      assert.equal(firstBody.version, 1);
      assert.deepEqual(firstBody.sandbox, disabledSandbox);
      const replay = await app.request(
        `${projectPath}/agents`,
        jsonRequest(
          {
            key: "integration-agent",
            name: "Integration agent",
            description: "",
            config: {
              systemPrompt: "Answer with safe public output.",
              modelPreset: baseModelPresetKey,
              tools: [],
              skillVersionIds: [skillVersionId],
              sandbox: disabledSandbox,
              limits: { maxTurns: 32, timeoutMs: 60_000 },
            },
          },
          "agent-create-1",
        ),
      );
      assert.equal(replay.status, 201);
      assert.equal(replay.headers.get("idempotency-replayed"), "true");
      assert.equal(((await replay.json()) as { id: string }).id, agentId);

      for (let index = 0; index < 2; index += 1) {
        const response = await app.request(
          `${projectPath}/agents`,
          jsonRequest(
            {
              key: `pagination-agent-${index}`,
              name: `Pagination ${index}`,
              config: {
                systemPrompt: "Answer with safe public output.",
                modelPreset: baseModelPresetKey,
                tools: [],
                sandbox: disabledSandbox,
                limits: { maxTurns: 32, timeoutMs: 60_000 },
              },
            },
            `agent-page-${index}`,
          ),
        );
        assert.equal(response.status, 201);
      }
      const pageOne = await app.request(`${projectPath}/agents?limit=1`);
      const pageOneBody = (await pageOne.json()) as {
        data: unknown[];
        pageInfo: { hasMore: boolean; nextCursor: string };
      };
      assert.equal(pageOneBody.data.length, 1);
      assert.equal(pageOneBody.pageInfo.hasMore, true);
      const pageTwo = await app.request(
        `${projectPath}/agents?limit=1&cursor=${encodeURIComponent(pageOneBody.pageInfo.nextCursor)}`,
      );
      assert.equal(
        ((await pageTwo.json()) as { data: unknown[] }).data.length,
        1,
      );
    });

    await t.test(
      "a session keeps its prompt cache key and stable prefix",
      async () => {
        const created = await app.request(
          `${projectPath}/agents`,
          jsonRequest(
            {
              key: "prompt-cache-agent",
              name: "Prompt cache agent",
              config: {
                systemPrompt: "Extract the order.",
                modelPreset: baseModelPresetKey,
                tools: [],
                sandbox: disabledSandbox,
                limits: { maxTurns: 32, timeoutMs: 60_000 },
              },
            },
            "prompt-cache-agent-1",
          ),
        );
        assert.equal(created.status, 201, await created.clone().text());
        const agentId = ((await created.json()) as { id: string }).id;
        const stable = "Project rules and fields. ";
        const initialMessage = `${stable}Email of this run.`;
        const createSession = (promptCache: unknown, key: string) =>
          app.request(
            `${projectPath}/sessions`,
            jsonRequest({ agentId, initialMessage, promptCache }, key),
          );

        for (const [index, promptCache] of [
          null,
          "extraction:p1",
          { prefixChars: 3 },
          { key: "" },
          { key: "has space" },
          { key: "x".repeat(65) },
          { key: "caf\u00e9" },
          { key: "k", prefixChars: -1 },
          { key: "k", prefixChars: 1.5 },
          { key: "k", prefixChars: "3" },
          { key: "k", prefixChars: initialMessage.length + 1 },
        ].entries()) {
          const rejected = await createSession(
            promptCache,
            `prompt-cache-bad-${index}`,
          );
          assert.equal(
            rejected.status,
            400,
            `${JSON.stringify(promptCache)}: ${await rejected.clone().text()}`,
          );
        }
        // Without an initial message there is no prefix to share.
        const filesOnly = await app.request(
          `${projectPath}/sessions`,
          jsonRequest(
            {
              agentId,
              files: [
                {
                  name: "order.txt",
                  contentType: "text/plain",
                  dataBase64: Buffer.from("order").toString("base64"),
                },
              ],
              promptCache: { key: "k", prefixChars: 1 },
            },
            "prompt-cache-bad-files",
          ),
        );
        assert.equal(filesOnly.status, 400, await filesOnly.clone().text());

        const accepted = await createSession(
          { key: "extraction:p1", prefixChars: stable.length },
          "prompt-cache-session-1",
        );
        assert.equal(accepted.status, 201, await accepted.clone().text());
        const session = (await accepted.json()) as {
          id: string;
          latestRunId: string;
        };
        const keyOnly = await createSession(
          { key: "extraction:p1" },
          "prompt-cache-session-2",
        );
        assert.equal(keyOnly.status, 201, await keyOnly.clone().text());
        const keyOnlySession = (await keyOnly.json()) as { id: string };
        const plain = await createSession(undefined, "prompt-cache-session-3");
        assert.equal(plain.status, 201, await plain.clone().text());
        const plainSession = (await plain.json()) as { id: string };

        const stored = await pool.query<{
          session_id: string;
          cache_key: string;
          initial_run_id: string;
          initial_prefix_chars: number;
        }>(
          `SELECT session_id,cache_key,initial_run_id,initial_prefix_chars
             FROM oao.session_prompt_caches
            WHERE session_id = ANY($1::uuid[]) ORDER BY initial_prefix_chars DESC`,
          [[session.id, keyOnlySession.id, plainSession.id]],
        );
        assert.deepEqual(stored.rows, [
          {
            session_id: session.id,
            cache_key: "extraction:p1",
            initial_run_id: session.latestRunId,
            initial_prefix_chars: stable.length,
          },
          {
            session_id: keyOnlySession.id,
            cache_key: "extraction:p1",
            initial_run_id: (
              await pool.query<{ id: string }>(
                "SELECT id FROM oao.runs WHERE session_id=$1",
                [keyOnlySession.id],
              )
            ).rows[0]?.id,
            initial_prefix_chars: 0,
          },
        ]);
        // The session read model does not change.
        const read = (await (
          await app.request(`${projectPath}/sessions/${session.id}`)
        ).json()) as Record<string, unknown>;
        assert.equal("promptCache" in read, false);
        assert.equal("cacheKey" in read, false);
      },
    );
    await t.test(
      "a cached start lets the first message pass 100,000 characters",
      async () => {
        const created = await app.request(
          `${projectPath}/agents`,
          jsonRequest(
            {
              key: "long-start-agent",
              name: "Long start agent",
              config: {
                systemPrompt: "Extract the order.",
                modelPreset: baseModelPresetKey,
                tools: [],
                sandbox: disabledSandbox,
                limits: { maxTurns: 32, timeoutMs: 60_000 },
              },
            },
            "long-start-agent-1",
          ),
        );
        assert.equal(created.status, 201, await created.clone().text());
        const agentId = ((await created.json()) as { id: string }).id;
        const createSession = (
          body: Readonly<Record<string, unknown>>,
          key: string,
        ) =>
          app.request(
            `${projectPath}/sessions`,
            jsonRequest({ agentId, ...body }, key),
          );
        const refusal = async (response: Response) => {
          const body = (await response.json()) as {
            error: { code: string; message: string };
          };
          assert.equal(response.status, 400, JSON.stringify(body));
          assert.equal(body.error.code, "bad_request");
          return body.error.message;
        };
        const prefix = "p".repeat(400_000);
        const rest = "r".repeat(100_000);

        const accepted = await createSession(
          {
            initialMessage: `${prefix}${rest}`,
            promptCache: { key: "long:p1", prefixChars: prefix.length },
          },
          "long-start-session-1",
        );
        assert.equal(accepted.status, 201, await accepted.clone().text());
        const session = (await accepted.json()) as {
          id: string;
          latestRunId: string;
        };
        const stored = await pool.query<{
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
          [session.latestRunId],
        );
        assert.deepEqual(stored.rows, [
          {
            run_message: 500_000,
            transcript_message: 500_000,
            prefix_chars: 400_000,
          },
        ]);

        // Each part over its limit is refused by name.
        assert.equal(
          await refusal(
            await createSession(
              {
                initialMessage: `${prefix}p${rest}`,
                promptCache: { key: "long:p1", prefixChars: 400_001 },
              },
              "long-start-bad-prefix",
            ),
          ),
          "The cached start of initialMessage (promptCache.prefixChars) must be at most 400000 characters",
        );
        assert.equal(
          await refusal(
            await createSession(
              {
                initialMessage: `${prefix}${rest}r`,
                promptCache: { key: "long:p1", prefixChars: prefix.length },
              },
              "long-start-bad-rest",
            ),
          ),
          "The rest of initialMessage after promptCache.prefixChars must be at most 100000 characters",
        );

        // Without a cached start the limit and its text stay as they were:
        // callers recognize an OAO without the longer limit by this text.
        const unchanged =
          "initialMessage must be a non-empty string of at most 100000 characters";
        for (const [index, promptCache] of [
          undefined,
          { key: "long:p1" },
          { key: "long:p1", prefixChars: 0 },
        ].entries())
          assert.equal(
            await refusal(
              await createSession(
                { initialMessage: "m".repeat(100_001), promptCache },
                `long-start-unchanged-${index}`,
              ),
            ),
            unchanged,
          );
        const longest = await createSession(
          { initialMessage: "m".repeat(100_000) },
          "long-start-plain",
        );
        assert.equal(longest.status, 201, await longest.clone().text());

        // A follow-up run of the session keeps the run message limit.
        const followUp = await app.request(
          `${projectPath}/sessions/${session.id}/runs`,
          jsonRequest({ message: "f".repeat(100_001) }, "long-start-follow-up"),
        );
        assert.equal(
          await refusal(followUp),
          "message must be a non-empty string of at most 100000 characters",
        );
      },
    );
    await t.test(
      "deleting an agent archives it and frees its key",
      async () => {
        const config = {
          systemPrompt: "Answer with safe public output.",
          modelPreset: baseModelPresetKey,
          tools: [],
          sandbox: disabledSandbox,
          limits: { maxTurns: 32, timeoutMs: 60_000 },
        };
        const created = await app.request(
          `${projectPath}/agents`,
          jsonRequest(
            { key: "deletable-agent", name: "Deletable agent", config },
            "delete-agent-create-1",
          ),
        );
        assert.equal(created.status, 201, await created.clone().text());
        const createdBody = (await created.json()) as {
          id: string;
          latestVersionId: string;
        };
        const session = await app.request(
          `${projectPath}/sessions`,
          jsonRequest(
            {
              agentId: createdBody.id,
              title: "Before deletion",
              initialMessage: "Hello before deletion.",
            },
            "delete-agent-session-1",
          ),
        );
        assert.equal(session.status, 201, await session.clone().text());
        const sessionId = ((await session.json()) as { id: string }).id;

        const deleteInit: RequestInit = {
          method: "DELETE",
          headers: { "idempotency-key": "delete-agent-1" },
        };
        const deleted = await app.request(
          `${projectPath}/agents/${createdBody.id}`,
          deleteInit,
        );
        assert.equal(deleted.status, 200, await deleted.clone().text());
        assert.deepEqual(await deleted.json(), {
          id: createdBody.id,
          deleted: true,
        });
        const replay = await app.request(
          `${projectPath}/agents/${createdBody.id}`,
          deleteInit,
        );
        assert.equal(replay.status, 200);
        assert.equal(replay.headers.get("idempotency-replayed"), "true");
        const again = await app.request(
          `${projectPath}/agents/${createdBody.id}`,
          {
            method: "DELETE",
            headers: { "idempotency-key": "delete-agent-2" },
          },
        );
        assert.equal(again.status, 404);

        // Gone from reads, lists, publication, and session creation.
        assert.equal(
          (await app.request(`${projectPath}/agents/${createdBody.id}`)).status,
          404,
        );
        const listed = (await (
          await app.request(`${projectPath}/agents?limit=100`)
        ).json()) as { data: readonly { id: string }[] };
        assert.ok(!listed.data.some((agent) => agent.id === createdBody.id));
        const publishAfter = await app.request(
          `${projectPath}/agents/${createdBody.id}/versions`,
          jsonRequest(
            { config: { ...config, systemPrompt: "Changed." } },
            "delete-agent-publish-1",
          ),
        );
        assert.equal(publishAfter.status, 404);
        const sessionAfter = await app.request(
          `${projectPath}/sessions`,
          jsonRequest(
            {
              agentId: createdBody.id,
              title: "After deletion",
              initialMessage: "Hello after deletion.",
            },
            "delete-agent-session-2",
          ),
        );
        assert.equal(sessionAfter.status, 404);
        const versionSession = await app.request(
          `${projectPath}/sessions`,
          jsonRequest(
            {
              agentVersionId: createdBody.latestVersionId,
              title: "By version",
              initialMessage: "Hello by version.",
            },
            "delete-agent-session-3",
          ),
        );
        assert.equal(
          versionSession.status,
          404,
          await versionSession.clone().text(),
        );

        // Existing session history stays readable and still names the agent.
        const existing = await app.request(
          `${projectPath}/sessions/${sessionId}`,
        );
        assert.equal(existing.status, 200);
        assert.equal(
          ((await existing.json()) as { agentName: string }).agentName,
          "Deletable agent",
        );

        // The key is free for a new agent.
        const recreated = await app.request(
          `${projectPath}/agents`,
          jsonRequest(
            { key: "deletable-agent", name: "Deletable agent again", config },
            "delete-agent-create-2",
          ),
        );
        assert.equal(recreated.status, 201, await recreated.clone().text());
        assert.notEqual(
          ((await recreated.json()) as { id: string }).id,
          createdBody.id,
        );

        const audit = await pool.query<{ action: string }>(
          `SELECT action FROM oao.audit_entries
         WHERE organization_id=$1 AND project_id=$2 AND resource_id=$3 AND action='agent.deleted'`,
          [
            integrationPrincipal.organizationId,
            integrationPrincipal.projectId,
            createdBody.id,
          ],
        );
        assert.equal(audit.rowCount, 1);
        // The session above enqueued an admit command; later tests count that
        // table globally, so leave it as empty as this test found it.
        await pool.query("TRUNCATE public.api_test_runtime_commands");
      },
    );

    await t.test(
      "Harness Operations publish as immutable Agent-version configuration with namespace validation",
      async () => {
        const operation = {
          key: "extract_shipment",
          description: "Extract shipment facts from mounted documents.",
          instructions:
            "Inspect the original shipment documents and return verified facts.",
          resultSchema: {
            type: "object",
            properties: { shipmentReference: { type: "string" } },
            required: ["shipmentReference"],
            additionalProperties: false,
          },
          timeoutMs: 45_000,
        };
        const created = await app.request(
          `${projectPath}/agents`,
          jsonRequest(
            {
              key: "harness-agent",
              name: "Harness agent",
              config: {
                systemPrompt: "Coordinate focused shipment extraction.",
                modelPreset: baseModelPresetKey,
                tools: [],
                skillVersionIds: [skillVersionId],
                harnessOperations: [operation],
                sandbox: fileSandbox,
                limits: { maxTurns: 32, timeoutMs: 60_000 },
              },
            },
            "harness-agent-create-1",
          ),
        );
        assert.equal(created.status, 201, await created.clone().text());
        const createdBody = (await created.json()) as {
          id: string;
          latestVersionId: string;
        };
        const detail = await app.request(
          `${projectPath}/agents/${createdBody.id}`,
        );
        assert.equal(detail.status, 200);
        const detailBody = (await detail.json()) as {
          versions: readonly {
            id: string;
            config: { harnessOperations: readonly (typeof operation)[] };
          }[];
        };
        assert.deepEqual(detailBody.versions[0]?.config.harnessOperations, [
          operation,
        ]);
        const version = await app.request(
          `${projectPath}/agents/${createdBody.id}/versions/${createdBody.latestVersionId}`,
        );
        assert.deepEqual(
          (
            (await version.json()) as {
              config: { harnessOperations: readonly (typeof operation)[] };
            }
          ).config.harnessOperations,
          [operation],
        );
        const normalized = await pool.query<{
          operation_key: string;
          timeout_ms: number;
        }>(
          `SELECT operation_key,timeout_ms
             FROM oao.agent_version_harness_operations
            WHERE organization_id=$1 AND project_id=$2 AND agent_version_id=$3`,
          [
            integrationPrincipal.organizationId,
            integrationPrincipal.projectId,
            createdBody.latestVersionId,
          ],
        );
        assert.deepEqual(normalized.rows, [
          { operation_key: operation.key, timeout_ms: operation.timeoutMs },
        ]);

        const invalidResult = await app.request(
          `${projectPath}/agents`,
          jsonRequest(
            {
              key: "invalid-harness-result",
              name: "Invalid Harness result",
              config: {
                systemPrompt: "Invalid schema must not publish.",
                modelPreset: baseModelPresetKey,
                tools: [],
                harnessOperations: [
                  { ...operation, resultSchema: { type: "string" } },
                ],
                sandbox: disabledSandbox,
                limits: { maxTurns: 32, timeoutMs: 60_000 },
              },
            },
            "invalid-harness-result-1",
          ),
        );
        assert.equal(invalidResult.status, 400);
        assert.match(
          ((await invalidResult.json()) as { error: { message: string } }).error
            .message,
          /harnessOperations\[0\]\.resultSchema/u,
        );

        const oversizedResult = await app.request(
          `${projectPath}/agents`,
          jsonRequest(
            {
              key: "oversized-harness-result",
              name: "Oversized Harness result",
              config: {
                systemPrompt: "Oversized schemas must not publish.",
                modelPreset: baseModelPresetKey,
                tools: [],
                harnessOperations: [
                  {
                    ...operation,
                    resultSchema: {
                      ...operation.resultSchema,
                      examples: ["x".repeat(65_536)],
                    },
                  },
                ],
                sandbox: disabledSandbox,
                limits: { maxTurns: 32, timeoutMs: 60_000 },
              },
            },
            "oversized-harness-result-1",
          ),
        );
        assert.equal(oversizedResult.status, 400);
        assert.match(
          ((await oversizedResult.json()) as { error: { message: string } })
            .error.message,
          /exceeds 65536 UTF-8 bytes/u,
        );

        const reservedName = await app.request(
          `${projectPath}/agents`,
          jsonRequest(
            {
              key: "reserved-harness-name",
              name: "Reserved Harness name",
              config: {
                systemPrompt: "Reserved names must not publish.",
                modelPreset: baseModelPresetKey,
                tools: [],
                harnessOperations: [{ ...operation, key: "finish" }],
                sandbox: disabledSandbox,
                limits: { maxTurns: 32, timeoutMs: 60_000 },
              },
            },
            "reserved-harness-name-1",
          ),
        );
        assert.equal(reservedName.status, 400);
        assert.match(
          ((await reservedName.json()) as { error: { message: string } }).error
            .message,
          /reserved/u,
        );

        const mcpCollision = await app.request(
          `${projectPath}/agents`,
          jsonRequest(
            {
              key: "mcp-harness-collision",
              name: "MCP Harness collision",
              config: {
                systemPrompt: "Colliding names must not publish.",
                modelPreset: baseModelPresetKey,
                tools: [],
                mcpBindings: [
                  {
                    toolsetVersionId: mcpToolsetVersionId,
                    credentialPolicyVersionId: mcpPolicyVersionId,
                    namespace: "traces",
                  },
                ],
                harnessOperations: [
                  { ...operation, key: "mcp__traces__lookup_trace" },
                ],
                sandbox: disabledSandbox,
                limits: { maxTurns: 32, timeoutMs: 60_000 },
              },
            },
            "mcp-harness-collision-1",
          ),
        );
        assert.equal(mcpCollision.status, 400);
        assert.match(
          ((await mcpCollision.json()) as { error: { message: string } }).error
            .message,
          /collides/u,
        );
      },
    );

    await t.test(
      "caller results are validated before persistence and normalized for agent retry",
      async () => {
        const createdAgent = await app.request(
          `${projectPath}/agents`,
          jsonRequest(
            {
              key: "tool-result-validation-agent",
              name: "Tool result validation agent",
              config: {
                systemPrompt: "Retry safe shipment lookups after failures.",
                modelPreset: baseModelPresetKey,
                tools: [
                  {
                    schemaVersion: 1,
                    name: "lookup_shipment",
                    description: "Look up one shipment.",
                    owner: "caller",
                    approval: "never",
                    inputSchema: {
                      type: "object",
                      properties: {
                        reference: { type: "string", minLength: 2 },
                      },
                      required: ["reference"],
                      additionalProperties: false,
                    },
                    outputSchema: {
                      type: "object",
                      properties: {
                        status: {
                          type: "string",
                          enum: ["in_transit", "delivered", "exception"],
                        },
                        eta: { type: ["string", "null"], format: "date-time" },
                        checkpoints: {
                          type: "array",
                          items: { type: "string" },
                          minItems: 1,
                        },
                      },
                      required: ["status", "eta", "checkpoints"],
                      additionalProperties: false,
                    },
                  },
                ],
                sandbox: disabledSandbox,
                limits: { maxTurns: 32, timeoutMs: 60_000 },
              },
            },
            "tool-result-validation-agent-create",
          ),
        );
        assert.equal(
          createdAgent.status,
          201,
          await createdAgent.clone().text(),
        );
        const validationAgent = (await createdAgent.json()) as {
          id: string;
          latestVersionId: string;
        };
        const validationThreadId = randomUUID();
        const validationSessionId = randomUUID();
        const validationRunId = randomUUID();
        await pool.query(
          `INSERT INTO oao.threads (organization_id,project_id,id,title)
           VALUES ($1,$2,$3,'Tool result validation')`,
          [
            integrationPrincipal.organizationId,
            integrationPrincipal.projectId,
            validationThreadId,
          ],
        );
        await pool.query(
          `INSERT INTO oao.sessions
             (organization_id,project_id,id,thread_id,agent_version_id)
           VALUES ($1,$2,$3,$4,$5)`,
          [
            integrationPrincipal.organizationId,
            integrationPrincipal.projectId,
            validationSessionId,
            validationThreadId,
            validationAgent.latestVersionId,
          ],
        );
        await pool.query(
          `INSERT INTO oao.runs
             (organization_id,project_id,id,thread_id,session_id,agent_version_id,
              created_by_principal_id,idempotency_key)
           VALUES ($1,$2,$3,$4,$5,$6,$7,'tool-result-validation-run')`,
          [
            integrationPrincipal.organizationId,
            integrationPrincipal.projectId,
            validationRunId,
            validationThreadId,
            validationSessionId,
            validationAgent.latestVersionId,
            integrationPrincipal.id,
          ],
        );
        const toolCallId = randomUUID();
        const toolRequestKey = `api-validation:${toolCallId}`;
        await pool.query(
          "SELECT oao.publish_runtime_tool_call($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",
          [
            integrationPrincipal.organizationId,
            integrationPrincipal.projectId,
            toolCallId,
            validationRunId,
            `flue:${toolCallId}`,
            toolRequestKey,
            createHash("sha256").update(toolRequestKey).digest(),
            "lookup_shipment",
            "caller",
            { reference: "VX-2048" },
          ],
        );
        const claimed = await app.request(
          `${projectPath}/tool-calls/${toolCallId}/claim`,
          jsonRequest({ leaseMs: 60_000 }, "tool-result-validation-claim"),
        );
        assert.equal(claimed.status, 200, await claimed.clone().text());
        const fence = ((await claimed.json()) as { fence: string }).fence;
        const submitted = await app.request(
          `${projectPath}/tool-calls/${toolCallId}/result`,
          jsonRequest(
            {
              fence,
              safeResult: {
                version: 1,
                status: "success",
                value: {
                  status: "moving",
                  eta: "not-a-date",
                  checkpoints: [],
                },
              },
            },
            "tool-result-validation-submit",
          ),
        );
        assert.equal(submitted.status, 202, await submitted.clone().text());
        assert.deepEqual(await submitted.json(), {
          outcome: "submitted",
          normalizedFailure: {
            code: "invalid_tool_result",
            path: "safeResult.value.status",
          },
        });
        const persisted = await pool.query<{
          stage: string;
          safe_result: {
            status: string;
            error: { code: string; message: string };
          };
        }>(
          `SELECT call.stage,result.safe_result
           FROM oao.tool_calls call
           JOIN oao.tool_call_results result
             ON result.organization_id=call.organization_id
            AND result.project_id=call.project_id
            AND result.tool_call_id=call.id
           WHERE call.organization_id=$1 AND call.project_id=$2 AND call.id=$3`,
          [
            integrationPrincipal.organizationId,
            integrationPrincipal.projectId,
            toolCallId,
          ],
        );
        assert.equal(persisted.rows[0]?.stage, "result_submitted");
        assert.equal(persisted.rows[0]?.safe_result.status, "failure");
        assert.equal(
          persisted.rows[0]?.safe_result.error.code,
          "invalid_tool_result",
        );
        assert.match(
          persisted.rows[0]?.safe_result.error.message ?? "",
          /safeResult\.value\.status/u,
        );
        assert.doesNotMatch(
          JSON.stringify(persisted.rows[0]?.safe_result),
          /not-a-date|moving/u,
        );
      },
    );

    await t.test(
      "agent publication persists configurable model turn budgets",
      async () => {
        for (const maxTurns of [1, 128, 256]) {
          const response = await app.request(
            `${projectPath}/agents`,
            jsonRequest(
              {
                key: `budget-${maxTurns}`,
                name: `Budget ${maxTurns}`,
                config: {
                  systemPrompt: "Answer with safe public output.",
                  modelPreset: baseModelPresetKey,
                  tools: [],
                  sandbox: disabledSandbox,
                  limits: { maxTurns, timeoutMs: 60_000 },
                },
              },
              `budget-create-${maxTurns}`,
            ),
          );
          assert.equal(response.status, 201, await response.clone().text());
          const created = (await response.json()) as {
            latestVersionId: string;
          };
          const persisted = await pool.query<{
            config: { limits: { maxTurns: number } };
          }>("SELECT config FROM oao.agent_versions WHERE id=$1", [
            created.latestVersionId,
          ]);
          assert.equal(persisted.rows[0]?.config.limits.maxTurns, maxTurns);
        }
      },
    );

    await t.test(
      "agent publication explains incompatible delegate sandboxes",
      async () => {
        const child = await app.request(
          `${projectPath}/agents`,
          jsonRequest(
            {
              key: "incompatible-delegate",
              name: "Incompatible delegate",
              config: {
                systemPrompt: "Extract shipment facts for the coordinator.",
                modelPreset: baseModelPresetKey,
                tools: [],
                sandbox: {
                  ...disabledSandbox,
                  provider: "daytona-secondary",
                },
                limits: { maxTurns: 32, timeoutMs: 60_000 },
              },
            },
            "incompatible-delegate-create",
          ),
        );
        assert.equal(child.status, 201, await child.clone().text());
        const childVersionId = (
          (await child.json()) as { latestVersionId: string }
        ).latestVersionId;
        const response = await app.request(
          `${projectPath}/agents/${agentId}/versions`,
          jsonRequest(
            {
              config: {
                systemPrompt: "Coordinate shipment analysis safely.",
                modelPreset: baseModelPresetKey,
                tools: [],
                delegates: [
                  {
                    key: "shipment-extraction",
                    description: "Extract shipment facts.",
                    agentVersionId: childVersionId,
                    maxParallel: 1,
                  },
                ],
                sandbox: disabledSandbox,
                limits: { maxTurns: 32, timeoutMs: 60_000 },
              },
            },
            "incompatible-delegate-publish",
          ),
        );
        assert.equal(response.status, 400, await response.clone().text());
        assert.match(
          ((await response.json()) as { error: { message: string } }).error
            .message,
          /same sandbox enabled state, provider, snapshot, and network policy/u,
        );
      },
    );

    await t.test(
      "database publication guard rejects incomplete and unsafe configs",
      async () => {
        const valid = {
          systemPrompt: "Safe deterministic agent",
          modelPreset: baseModelPresetKey,
          tools: [],
          sandbox: disabledSandbox,
          limits: { maxTurns: 32, timeoutMs: 60_000 },
        };
        const unsupportedTool = {
          schemaVersion: 1,
          name: "invalid",
          description: "Unsupported schema keyword",
          owner: "caller",
          approval: "never",
          inputSchema: {
            type: "object",
            properties: {
              query: {
                type: "string",
                $ref: "https://example.com/unsafe.json",
              },
            },
            required: ["query"],
            additionalProperties: false,
          },
          outputSchema: {
            type: "object",
            properties: {},
            required: [],
            additionalProperties: false,
          },
        };
        const apiRejection = await app.request(
          `${projectPath}/agents/${agentId}/versions`,
          jsonRequest(
            { config: { ...valid, tools: [unsupportedTool] } },
            "invalid-rich-schema-path",
          ),
        );
        assert.equal(apiRejection.status, 400);
        const apiError = (await apiRejection.json()) as {
          readonly error: {
            readonly details?: { readonly path?: string };
          };
        };
        assert.equal(
          apiError.error.details?.path,
          "tools[0].inputSchema.properties.query",
        );
        const invalid = [
          ...[0, -1, 1.5, 257].map((maxTurns) => ({
            ...valid,
            limits: { maxTurns, timeoutMs: 60_000 },
          })),
          { ...valid, limits: { timeoutMs: 60_000 } },
          { ...valid, limits: { maxTurns: 32 } },
          { ...valid, limits: { maxTurns: "32", timeoutMs: 60_000 } },
          { ...valid, sandbox: { enabled: false } },
          {
            ...valid,
            tools: [unsupportedTool],
          },
        ];
        for (const config of invalid) {
          await assert.rejects(
            pool.query(
              "SELECT oao.publish_agent_version($1,$2,$3,$4,$5,$6,$7)",
              [
                integrationPrincipal.organizationId,
                integrationPrincipal.projectId,
                agentId,
                randomUUID(),
                config,
                createHash("sha256").update(JSON.stringify(config)).digest(),
                integrationPrincipal.id,
              ],
            ),
            (error: unknown) => (error as { code?: string }).code === "22023",
          );
        }
        const versions = await pool.query<{ count: string }>(
          `SELECT count(*)::text AS count FROM oao.agent_versions
         WHERE organization_id=$1 AND project_id=$2 AND agent_definition_id=$3`,
          [
            integrationPrincipal.organizationId,
            integrationPrincipal.projectId,
            agentId,
          ],
        );
        assert.equal(versions.rows[0]?.count, "1");
      },
    );

    await t.test(
      "immutable version, session, and durable run submission",
      async () => {
        const version = await app.request(
          `${projectPath}/agents/${agentId}/versions`,
          jsonRequest(
            {
              config: {
                systemPrompt: "Answer with redacted public output.",
                modelPreset: baseModelPresetKey,
                tools: [
                  {
                    schemaVersion: 1,
                    name: "lookup",
                    description: "Look up a safe public value",
                    owner: "caller",
                    approval: "always",
                    inputSchema: {
                      type: "object",
                      description: "Lookup arguments.",
                      properties: {
                        query: {
                          type: "string",
                          description: "The customer search query.",
                          minLength: 2,
                          maxLength: 200,
                        },
                        options: {
                          type: ["object", "null"],
                          description: "Optional dynamic lookup options.",
                        },
                      },
                      required: ["query"],
                      additionalProperties: false,
                    },
                    outputSchema: {
                      type: "object",
                      properties: { found: { type: "boolean" } },
                      required: ["found"],
                      additionalProperties: false,
                    },
                  },
                ],
                skillVersionIds: [skillVersionId],
                sandbox: fileSandbox,
                limits: { maxTurns: 32, timeoutMs: 60_000 },
              },
            },
            "version-create-1",
          ),
        );
        assert.equal(version.status, 201, await version.clone().text());
        versionId = ((await version.json()) as { id: string }).id;
        const emailContext = [
          "From: alice@example.com",
          "To: operator@example.com",
          "Subject: Renewal context",
          "Content-Type: text/plain; charset=utf-8",
          "",
          "Northwind renews for EUR 48000.",
        ].join("\r\n");
        const wordContext = Buffer.from([
          0x50, 0x4b, 0x03, 0x04, 0x00, 0xff, 0x10, 0x80,
        ]);
        const rejectedWithoutSandbox = await app.request(
          `${projectPath}/sessions`,
          jsonRequest(
            {
              agentVersionId: disabledAgentVersionId,
              title: "Rejected raw file session",
              files: [
                {
                  name: "renewal-brief.docx",
                  contentType:
                    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                  dataBase64: wordContext.toString("base64"),
                },
              ],
            },
            "session-files-without-sandbox-1",
          ),
        );
        assert.equal(rejectedWithoutSandbox.status, 409);
        assert.match(
          await rejectedWithoutSandbox.text(),
          /File attachments require a sandbox-enabled agent/u,
        );
        const session = await app.request(
          `${projectPath}/sessions`,
          jsonRequest(
            {
              agentId,
              agentVersionId: versionId,
              title: "API test",
              initialMessage: "first safe operator request",
              files: [
                {
                  name: "renewal.eml",
                  contentType: "message/rfc822",
                  dataBase64: Buffer.from(emailContext, "utf8").toString(
                    "base64",
                  ),
                },
                {
                  name: "renewal-brief.docx",
                  contentType:
                    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                  dataBase64: wordContext.toString("base64"),
                },
              ],
            },
            "session-create-1",
          ),
        );
        assert.equal(session.status, 201, await session.clone().text());
        const sessionBody = (await session.json()) as {
          id: string;
          run: { id: string; state: string };
        };
        sessionId = sessionBody.id;
        assert.equal(sessionBody.run.state, "queued");
        await pool.query(
          `INSERT INTO oao.session_summaries (
             organization_id,project_id,session_id,input_tokens,output_tokens,
             cache_read_tokens,cache_write_tokens
           ) VALUES ($1,$2,$3,850,17,640,128)`,
          [
            integrationPrincipal.organizationId,
            integrationPrincipal.projectId,
            sessionId,
          ],
        );
        const sessionList = await app.request(
          `${projectPath}/sessions?limit=100`,
        );
        assert.equal(sessionList.status, 200, await sessionList.clone().text());
        const listedSession = (
          (await sessionList.json()) as {
            data: readonly {
              id: string;
              parentSessionId: string | null;
              delegateKey: string | null;
              cacheReadTokens: number;
              cacheWriteTokens: number;
            }[];
          }
        ).data.find((item) => item.id === sessionId);
        assert.ok(listedSession);
        assert.equal(listedSession.parentSessionId, null);
        assert.equal(listedSession.delegateKey, null);
        assert.equal(listedSession.cacheReadTokens, 640);
        assert.equal(listedSession.cacheWriteTokens, 128);
        const inheritedSkills = await pool.query<{
          skill_version_id: string;
        }>(
          `SELECT skill_version_id FROM oao.session_skill_bindings
           WHERE organization_id=$1 AND project_id=$2 AND session_id=$3`,
          [
            integrationPrincipal.organizationId,
            integrationPrincipal.projectId,
            sessionId,
          ],
        );
        assert.deepEqual(inheritedSkills.rows, [
          { skill_version_id: skillVersionId },
        ]);
        const initialInput = await pool.query<{
          input_public: {
            files: readonly {
              name: string;
              contentType: string;
              objectKey: string;
              storageProviderId: string;
            }[];
          };
        }>(
          `SELECT input_public FROM oao.runs
           WHERE organization_id=$1 AND project_id=$2 AND id=$3`,
          [
            integrationPrincipal.organizationId,
            integrationPrincipal.projectId,
            sessionBody.run.id,
          ],
        );
        const emailManifest = initialInput.rows[0]?.input_public.files.find(
          (file) => file.name === "renewal.eml",
        );
        const wordManifest = initialInput.rows[0]?.input_public.files.find(
          (file) => file.name === "renewal-brief.docx",
        );
        assert.equal(
          emailManifest?.storageProviderId,
          runFileStorageProviderId,
        );
        assert.equal(wordManifest?.storageProviderId, runFileStorageProviderId);
        assert.ok(emailManifest);
        assert.ok(wordManifest);
        const emailFile = await artifacts.get({
          tenant: integrationPrincipal,
          key: emailManifest.objectKey,
        });
        const wordFile = await artifacts.get({
          tenant: integrationPrincipal,
          key: wordManifest.objectKey,
        });
        assert.equal(
          Buffer.from(emailFile?.bytes ?? []).toString("utf8"),
          emailContext,
        );
        assert.deepEqual(Buffer.from(wordFile?.bytes ?? []), wordContext);
        const storageRoot = await app.request(
          `${projectPath}/storage-providers/${runFileStorageProviderId}/objects`,
        );
        assert.equal(storageRoot.status, 200, await storageRoot.clone().text());
        const storageRootBody = (await storageRoot.json()) as {
          providerId: string;
          prefix: string;
          folders: readonly string[];
          objects: readonly { key: string }[];
          truncated: boolean;
        };
        assert.equal(storageRootBody.providerId, runFileStorageProviderId);
        assert.equal(storageRootBody.prefix, "");
        assert.ok(storageRootBody.folders.includes("run-files/"));
        const emailFolder = emailManifest.objectKey
          .split("/")
          .slice(0, -1)
          .join("/");
        const storageFolder = await app.request(
          `${projectPath}/storage-providers/${runFileStorageProviderId}/objects?prefix=${encodeURIComponent(emailFolder)}`,
        );
        assert.equal(
          storageFolder.status,
          200,
          await storageFolder.clone().text(),
        );
        const storageFolderBody = (await storageFolder.json()) as {
          objects: readonly { key: string; sizeBytes: number }[];
        };
        assert.deepEqual(
          storageFolderBody.objects.map((object) => object.key),
          [emailManifest.objectKey],
        );
        assert.equal(
          storageFolderBody.objects[0]?.sizeBytes,
          Buffer.byteLength(emailContext, "utf8"),
        );
        const badPrefix = await app.request(
          `${projectPath}/storage-providers/${runFileStorageProviderId}/objects?prefix=${encodeURIComponent("../escape")}`,
        );
        assert.equal(badPrefix.status, 400);
        const unknownProvider = await app.request(
          `${projectPath}/storage-providers/00000000-0000-4000-8000-000000009999/objects`,
        );
        assert.equal(unknownProvider.status, 404);
        const legacyTable = await pool.query<{ table_name: string | null }>(
          "SELECT to_regclass('oao.run_files')::text AS table_name",
        );
        assert.equal(legacyTable.rows[0]?.table_name, null);
        await pool.query(
          `UPDATE oao.runs SET state='running' WHERE organization_id=$1 AND project_id=$2 AND id=$3`,
          [
            integrationPrincipal.organizationId,
            integrationPrincipal.projectId,
            sessionBody.run.id,
          ],
        );
        await pool.query(
          `UPDATE oao.runs SET state='completed' WHERE organization_id=$1 AND project_id=$2 AND id=$3`,
          [
            integrationPrincipal.organizationId,
            integrationPrincipal.projectId,
            sessionBody.run.id,
          ],
        );
        runtimeCommands.failNext = true;
        const run = await app.request(
          `${projectPath}/sessions/${sessionId}/runs`,
          jsonRequest(
            { redactedInput: "must roll back" },
            "run-command-rollback",
          ),
        );
        assert.equal(run.status, 500);
        const rolledBack = await pool.query<{ count: string }>(
          `SELECT count(*)::text AS count FROM oao.runs
           WHERE organization_id=$1 AND project_id=$2
             AND idempotency_key='run-command-rollback'`,
          [integrationPrincipal.organizationId, integrationPrincipal.projectId],
        );
        assert.equal(rolledBack.rows[0]?.count, "0");
        const rolledBackCommands = await pool.query<{ count: string }>(
          "SELECT count(*)::text AS count FROM public.api_test_runtime_commands",
        );
        assert.equal(rolledBackCommands.rows[0]?.count, "1");

        const officeContext = String.raw`{\rtf1\ansi\b Account brief\b0\par Contoso annual value is EUR 72000.}`;
        const followUpBody = {
          redactedInput: "safe operator request",
          files: [
            {
              name: "account-brief.rtf",
              contentType: "application/rtf",
              dataBase64: Buffer.from(officeContext, "utf8").toString("base64"),
            },
          ],
        };
        const submitted = await app.request(
          `${projectPath}/sessions/${sessionId}/runs`,
          jsonRequest(followUpBody, "run-create-1"),
        );
        assert.equal(submitted.status, 202);
        runId = ((await submitted.json()) as { id: string }).id;
        const persistedInput = await pool.query<{
          input_public: {
            message?: string;
            files?: readonly {
              name: string;
              sha256: string;
              objectKey: string;
              storageProviderId: string;
            }[];
          };
          message_count: string;
        }>(
          `SELECT run.input_public,
             (SELECT count(*)::text FROM oao.messages message
              WHERE message.organization_id=run.organization_id
                AND message.project_id=run.project_id AND message.run_id=run.id
                AND message.role='user') AS message_count
           FROM oao.runs run
           WHERE run.organization_id=$1 AND run.project_id=$2 AND run.id=$3`,
          [
            integrationPrincipal.organizationId,
            integrationPrincipal.projectId,
            runId,
          ],
        );
        assert.equal(
          persistedInput.rows[0]?.input_public.message,
          "safe operator request",
        );
        assert.equal(
          persistedInput.rows[0]?.input_public.files?.[0]?.name,
          "account-brief.rtf",
        );
        assert.match(
          persistedInput.rows[0]?.input_public.files?.[0]?.sha256 ?? "",
          /^[a-f0-9]{64}$/u,
        );
        assert.equal(persistedInput.rows[0]?.message_count, "1");
        const officeManifest = persistedInput.rows[0]?.input_public.files?.[0];
        assert.equal(
          officeManifest?.storageProviderId,
          runFileStorageProviderId,
        );
        assert.ok(officeManifest);
        const officeFile = await artifacts.get({
          tenant: integrationPrincipal,
          key: officeManifest.objectKey,
        });
        assert.equal(
          Buffer.from(officeFile?.bytes ?? []).toString("utf8"),
          officeContext,
        );
        const replay = await app.request(
          `${projectPath}/sessions/${sessionId}/runs`,
          jsonRequest(followUpBody, "run-create-1"),
        );
        assert.equal(replay.status, 202);
        assert.equal(replay.headers.get("idempotency-replayed"), "true");
        const commands = await pool.query<{ count: string }>(
          "SELECT count(*)::text AS count FROM public.api_test_runtime_commands WHERE run_id=$1 AND command_kind='admit' AND dispatch_key=$2 AND octet_length(request_hash)=32",
          [runId, `admit:${runId}`],
        );
        assert.equal(commands.rows[0]?.count, "1");
        const backupIdentity = await pool.query<{
          thread_id: string;
          session_id: string;
        }>(
          `SELECT thread_id,session_id FROM oao.runs
           WHERE organization_id=$1 AND project_id=$2 AND id=$3`,
          [
            integrationPrincipal.organizationId,
            integrationPrincipal.projectId,
            runId,
          ],
        );
        const backupThreadId = backupIdentity.rows[0]?.thread_id;
        assert.ok(backupThreadId);
        const backupObjectKey = `workspace-backups/threads/${backupThreadId}/workspace.tar.gz`;
        const resultCsv = Buffer.from("account,total\nNorthwind,42000\n");
        const workspaceFiles = [
          {
            name: "account-brief.rtf",
            path: `.oao/attachments/${runId}/account-brief.rtf`,
            sizeBytes: Buffer.byteLength(officeContext, "utf8"),
          },
          {
            name: "result.csv",
            path: "output/result.csv",
            sizeBytes: resultCsv.byteLength,
          },
        ];
        const archive = gzipTar([
          {
            path: workspaceFiles[0]!.path,
            bytes: Buffer.from(officeContext, "utf8"),
          },
          { path: workspaceFiles[1]!.path, bytes: resultCsv },
        ]);
        const archiveSha256 = createHash("sha256").update(archive).digest();
        await artifacts.put({
          tenant: integrationPrincipal,
          key: backupObjectKey,
          bytes: archive,
          contentType: "application/gzip",
        });
        await artifacts.put({
          tenant: integrationPrincipal,
          key: workspaceBackupManifestObjectKey(backupObjectKey),
          bytes: encodeWorkspaceBackupManifest({
            archive,
            files: workspaceFiles,
          }),
          contentType: "application/json",
        });
        await pool.query(
          `INSERT INTO oao.project_storage_providers (
             organization_id,id,provider_key,display_name,
             provider_type,endpoint,region,bucket,object_prefix,force_path_style,
             is_default,encrypted_credential,encryption_nonce,encryption_tag,
             encryption_key_version,credential_fingerprint,created_by_principal_id
           ) VALUES ($1,$2,'run-files-test','Run files test','s3',NULL,
             'test-1','run-files',NULL,false,false,$3,$4,$5,1,$6,$7)`,
          [
            integrationPrincipal.organizationId,
            runFileStorageProviderId,
            Buffer.from("test"),
            Buffer.alloc(12, 1),
            Buffer.alloc(16, 2),
            "a".repeat(64),
            integrationPrincipal.id,
          ],
        );
        await pool.query(
          `INSERT INTO oao.thread_workspace_backups (
             organization_id,project_id,thread_id,session_id,storage_provider_id,
             last_run_id,object_key,content_length,content_sha256
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
          [
            integrationPrincipal.organizationId,
            integrationPrincipal.projectId,
            backupThreadId,
            sessionId,
            runFileStorageProviderId,
            runId,
            backupObjectKey,
            archive.byteLength,
            archiveSha256,
          ],
        );
        const detail = await app.request(
          `${projectPath}/sessions/${sessionId}`,
        );
        assert.equal(detail.status, 200);
        const detailBody = (await detail.json()) as {
          skills: readonly {
            skillId: string;
            skillVersionId: string;
            version: number;
            name: string;
            description: string;
            contentHash: string;
          }[];
          tools: readonly {
            name: string;
            description: string;
            owner: string;
            approval: string;
          }[];
          transcript: readonly {
            runId: string;
            files: readonly {
              name: string;
              contentType: string;
              sizeBytes: number;
              sha256: string;
              storageProviderId: string;
              objectKey: string;
            }[];
          }[];
          debug: {
            workspaceBackups: readonly {
              lastRunId: string;
              manifestState: string;
              files: readonly {
                name: string;
                path: string;
                sizeBytes: number;
              }[];
            }[];
          };
        };
        assert.equal(detailBody.skills.length, 1);
        assert.equal(detailBody.skills[0]?.skillId, skillId);
        assert.equal(detailBody.skills[0]?.skillVersionId, skillVersionId);
        assert.equal(detailBody.skills[0]?.version, 1);
        assert.equal(detailBody.skills[0]?.name, "shipment-intake");
        assert.match(
          detailBody.skills[0]?.contentHash ?? "",
          /^[a-f0-9]{64}$/u,
        );
        const transcript = detailBody.transcript;
        const transcriptFile = transcript.find(
          (message) => message.runId === runId,
        )?.files[0];
        assert.equal(transcriptFile?.name, "account-brief.rtf");
        assert.equal(transcriptFile?.contentType, "application/rtf");
        assert.equal(
          transcriptFile?.sizeBytes,
          Buffer.byteLength(officeContext, "utf8"),
        );
        assert.equal(
          transcriptFile?.sha256,
          createHash("sha256").update(officeContext).digest("hex"),
        );
        assert.equal(
          transcriptFile?.storageProviderId,
          runFileStorageProviderId,
        );
        assert.match(transcriptFile?.objectKey ?? "", /^run-files\/runs\//u);
        assert.equal(
          detailBody.debug.workspaceBackups[0]?.manifestState,
          "available",
        );
        assert.equal(detailBody.debug.workspaceBackups[0]?.lastRunId, runId);
        assert.equal(
          (
            detailBody.debug.workspaceBackups[0] as unknown as {
              storageProviderId?: string;
            }
          ).storageProviderId,
          runFileStorageProviderId,
        );
        assert.deepEqual(
          detailBody.debug.workspaceBackups[0]?.files,
          workspaceFiles,
        );
        const sections = [
          "runs",
          "transcript",
          "timeline",
          "pendingWork",
          "delegations",
          "skills",
          "debug",
        ];
        for (const section of sections)
          assert.ok(section in detailBody, `${section} is returned by default`);
        const sectionsOf = async (include: string) => {
          const response = await app.request(
            `${projectPath}/sessions/${sessionId}?include=${include}`,
          );
          assert.equal(response.status, 200, await response.clone().text());
          const body = (await response.json()) as Record<string, unknown>;
          assert.equal(body.id, sessionId);
          assert.ok("resolvedVersions" in body && "suggestion" in body);
          return { body, present: sections.filter((name) => name in body) };
        };
        assert.deepEqual((await sectionsOf("none")).present, []);
        assert.deepEqual((await sectionsOf("runs")).present, ["runs"]);
        const partial = await sectionsOf("transcript,debug");
        assert.deepEqual(partial.present, ["transcript", "debug"]);
        assert.deepEqual(
          (partial.body.debug as typeof detailBody.debug).workspaceBackups[0]
            ?.files,
          workspaceFiles,
        );
        for (const invalid of ["", "runs,secrets", "none,runs"]) {
          const rejected = await app.request(
            `${projectPath}/sessions/${sessionId}?include=${invalid}`,
          );
          assert.equal(rejected.status, 400, invalid);
        }
        const fileList = await app.request(
          `${projectPath}/sessions/${sessionId}/files`,
        );
        assert.equal(fileList.status, 200, await fileList.clone().text());
        const fileListBody = (await fileList.json()) as {
          data: readonly { path: string; sizeBytes: number }[];
          generation: number;
          lastRunId: string;
        };
        assert.deepEqual(fileListBody.data, workspaceFiles);
        assert.equal(fileListBody.generation, 1);
        assert.equal(fileListBody.lastRunId, runId);
        const scopedFilesApp = (scopes: readonly AuthorizationScope[]) =>
          createApiApp({
            store: new PostgresApiStore(pool, "integration-api-key-pepper"),
            auth: new DevelopmentAuthAdapter({
              principal: {
                ...integrationPrincipal,
                scopes: new Set<AuthorizationScope>(scopes),
              },
            }),
            runFileStorage,
            runtimeCommands,
          });
        const authorizedFileList = await scopedFilesApp([
          "session:read",
        ]).request(`${projectPath}/sessions/${sessionId}/files`);
        assert.equal(authorizedFileList.status, 200);
        const forbiddenFileList = await scopedFilesApp(["agent:read"]).request(
          `${projectPath}/sessions/${sessionId}/files`,
        );
        assert.equal(forbiddenFileList.status, 403);
        const downloaded = await app.request(
          `${projectPath}/sessions/${sessionId}/files/output/result.csv`,
        );
        assert.equal(downloaded.status, 200, await downloaded.clone().text());
        assert.equal(
          downloaded.headers.get("content-type"),
          "application/octet-stream",
        );
        assert.match(
          downloaded.headers.get("content-disposition") ?? "",
          /^attachment; filename="result\.csv";/u,
        );
        assert.deepEqual(
          Buffer.from(await downloaded.arrayBuffer()),
          resultCsv,
        );
        const missingFile = await app.request(
          `${projectPath}/sessions/${sessionId}/files/output/missing.csv`,
        );
        assert.equal(missingFile.status, 404);
        const unknownSessionFiles = await app.request(
          `${projectPath}/sessions/00000000-0000-4000-8000-000000009999/files`,
        );
        assert.equal(unknownSessionFiles.status, 404);
        await pool.query(
          `DELETE FROM oao.thread_workspace_backups
           WHERE organization_id=$1 AND project_id=$2 AND thread_id=$3`,
          [
            integrationPrincipal.organizationId,
            integrationPrincipal.projectId,
            backupThreadId,
          ],
        );
        await pool.query(
          `DELETE FROM oao.project_storage_providers
           WHERE organization_id=$1 AND id=$2`,
          [integrationPrincipal.organizationId, runFileStorageProviderId],
        );
      },
    );

    await t.test(
      "session reads expose transcript-safe sandbox command contents",
      async () => {
        const run = await pool.query<{ thread_id: string; session_id: string }>(
          `SELECT thread_id,session_id FROM oao.runs
         WHERE organization_id=$1 AND project_id=$2 AND id=$3`,
          [
            integrationPrincipal.organizationId,
            integrationPrincipal.projectId,
            runId,
          ],
        );
        const identity = run.rows[0];
        assert.ok(identity);
        const sandboxId = randomUUID();
        const commandId = randomUUID();
        const toolCallId = randomUUID();
        await pool.query(
          `INSERT INTO oao.sandbox_instances (
           organization_id,project_id,id,run_id,thread_id,session_id,provider,
           state,creation_key,egress_policy
         ) VALUES ($1,$2,$3,$4,$5,$6,'daytona','running',$7,$8)`,
          [
            integrationPrincipal.organizationId,
            integrationPrincipal.projectId,
            sandboxId,
            runId,
            identity.thread_id,
            identity.session_id,
            `integration-sandbox:${sandboxId}`,
            { mode: "none" },
          ],
        );
        await pool.query(
          `INSERT INTO oao.sandbox_commands (
           organization_id,project_id,id,sandbox_id,run_id,command_key,
           request_hash,state,safe_command,safe_result,started_at,completed_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,'completed',$8,$9,clock_timestamp(),clock_timestamp())`,
          [
            integrationPrincipal.organizationId,
            integrationPrincipal.projectId,
            commandId,
            sandboxId,
            runId,
            `integration-command:${commandId}`,
            createHash("sha256").update(commandId).digest(),
            {
              toolName: "write",
              arguments: {
                path: "/root/test.csv",
                content: "id,name\n1,Alice",
              },
            },
            {
              exitCode: 0,
              redactedOutput: "Sandbox tool completed",
              output: {
                content: [{ type: "text", text: "Wrote 18 bytes" }],
              },
            },
          ],
        );
        await pool.query(
          `INSERT INTO oao.tool_calls (
             organization_id,project_id,id,run_id,tool_name,owner,stage,
             safe_arguments
           ) VALUES ($1,$2,$3,$4,'lookup_customer','caller','result_committed',$5)`,
          [
            integrationPrincipal.organizationId,
            integrationPrincipal.projectId,
            toolCallId,
            runId,
            { customerRef: "NW-4831" },
          ],
        );
        await pool.query(
          `INSERT INTO oao.tool_call_results (
             organization_id,project_id,tool_call_id,claim_fence,idempotency_key,
             request_hash,safe_result,submitted_by_principal_id,committed_at
           ) VALUES ($1,$2,$3,0,$4,$5,$6,$7,clock_timestamp())`,
          [
            integrationPrincipal.organizationId,
            integrationPrincipal.projectId,
            toolCallId,
            `session-tool-result:${toolCallId}`,
            createHash("sha256").update(toolCallId).digest(),
            {
              version: 1,
              status: "success",
              value: { matches: 2, accountStatus: "active" },
            },
            integrationPrincipal.id,
          ],
        );

        const response = await app.request(
          `${projectPath}/sessions/${sessionId}`,
        );
        assert.equal(response.status, 200, await response.clone().text());
        const body = (await response.json()) as {
          debug: {
            sandboxCommands: readonly Record<string, unknown>[];
            toolCalls: readonly Record<string, unknown>[];
          };
        };
        assert.partialDeepStrictEqual(
          body.debug.toolCalls.find((call) => call.id === toolCallId),
          {
            id: toolCallId,
            toolName: "lookup_customer",
            stage: "result_committed",
            safeArguments: { customerRef: "NW-4831" },
            safeResult: {
              version: 1,
              status: "success",
              value: { matches: 2, accountStatus: "active" },
            },
          },
        );
        assert.deepEqual(
          body.debug.sandboxCommands.map((command) => ({
            id: command.id,
            runId: command.runId,
            state: command.state,
            toolName: command.toolName,
            safeCommand: command.safeCommand,
            safeResult: command.safeResult,
          })),
          [
            {
              id: commandId,
              runId,
              state: "completed",
              toolName: "write",
              safeCommand: {
                toolName: "write",
                arguments: {
                  path: "/root/test.csv",
                  content: "id,name\n1,Alice",
                },
              },
              safeResult: {
                exitCode: 0,
                redactedOutput: "Sandbox tool completed",
                output: {
                  content: [{ type: "text", text: "Wrote 18 bytes" }],
                },
              },
            },
          ],
        );
      },
    );

    await t.test("SSE resumes from durable Last-Event-ID", async () => {
      const initial = await app.request(`${projectPath}/events?once=true`);
      const initialText = await initial.text();
      const ids = [...initialText.matchAll(/^id: (.+)$/gmu)].map(
        (match) => match[1],
      );
      const lastId = ids.at(-1);
      assert.ok(lastId);
      const cancel = await app.request(
        `${projectPath}/runs/${runId}/cancel`,
        jsonRequest({}, "cancel-run-1"),
      );
      assert.equal(cancel.status, 202);
      const cancelReplay = await app.request(
        `${projectPath}/runs/${runId}/cancel`,
        jsonRequest({}, "cancel-run-1"),
      );
      assert.equal(cancelReplay.headers.get("idempotency-replayed"), "true");
      const cancelCommands = await pool.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM public.api_test_runtime_commands WHERE run_id=$1 AND command_kind='cancel' AND dispatch_key=$2",
        [runId, `cancel:${runId}`],
      );
      assert.equal(cancelCommands.rows[0]?.count, "1");
      const resumed = await app.request(`${projectPath}/events?once=true`, {
        headers: { "last-event-id": lastId },
      });
      const resumedText = await resumed.text();
      assert.match(resumedText, /run\.cancellation_requested/u);
      assert.doesNotMatch(resumedText, /run\.created/u);

      const fromNow = await app.request(
        `${projectPath}/events?from=now&once=true`,
      );
      assert.equal(fromNow.status, 200);
      const tailCursor = fromNow.headers.get("x-oao-event-cursor");
      assert.ok(tailCursor);
      assert.ok(decodeEventCursor(tailCursor) > decodeEventCursor(lastId));
      assert.equal(await fromNow.text(), "");
    });

    await t.test(
      "run resume has one transactional durable command",
      async () => {
        const resumeBody = {
          files: [
            {
              name: "resume.txt",
              contentType: "text/plain",
              dataBase64: Buffer.from("resume file context", "utf8").toString(
                "base64",
              ),
            },
          ],
        };
        const resumed = await app.request(
          `${projectPath}/runs/${runId}/resume`,
          jsonRequest(resumeBody, "resume-run-1"),
        );
        assert.equal(resumed.status, 202, await resumed.clone().text());
        const resumedRunId = ((await resumed.json()) as { id: string }).id;
        const replay = await app.request(
          `${projectPath}/runs/${runId}/resume`,
          jsonRequest(resumeBody, "resume-run-1"),
        );
        assert.equal(replay.headers.get("idempotency-replayed"), "true");
        const commands = await pool.query<{ count: string }>(
          "SELECT count(*)::text AS count FROM public.api_test_runtime_commands WHERE run_id=$1 AND command_kind='admit' AND dispatch_key=$2",
          [resumedRunId, `admit:${resumedRunId}`],
        );
        assert.equal(commands.rows[0]?.count, "1");
        const resumeInput = await pool.query<{
          input_public: {
            files: readonly { name: string; objectKey: string }[];
          };
        }>(
          `SELECT input_public FROM oao.runs
           WHERE organization_id=$1 AND project_id=$2 AND id=$3`,
          [
            integrationPrincipal.organizationId,
            integrationPrincipal.projectId,
            resumedRunId,
          ],
        );
        const resumeManifest = resumeInput.rows[0]?.input_public.files[0];
        assert.equal(resumeManifest?.name, "resume.txt");
        assert.ok(resumeManifest);
        const resumeFile = await artifacts.get({
          tenant: integrationPrincipal,
          key: resumeManifest.objectKey,
        });
        assert.equal(
          Buffer.from(resumeFile?.bytes ?? []).toString("utf8"),
          "resume file context",
        );
      },
    );

    await t.test(
      "API keys show once, authenticate with scoped principal, and revoke",
      async () => {
        const created = await app.request(
          `${projectPath}/api-keys`,
          jsonRequest(
            {
              name: "Integration key",
              scopes: ["*"],
            },
            "api-key-create-1",
          ),
        );
        assert.equal(created.status, 201);
        const createdBody = (await created.json()) as {
          id: string;
          secret: string;
          shown: boolean;
        };
        assert.equal(createdBody.shown, true);
        assert.match(createdBody.secret, /^oao_/u);
        const replay = await app.request(
          `${projectPath}/api-keys`,
          jsonRequest(
            {
              name: "Integration key",
              scopes: ["*"],
            },
            "api-key-create-1",
          ),
        );
        const replayText = await replay.text();
        assert.doesNotMatch(replayText, new RegExp(createdBody.secret, "u"));
        assert.equal(
          (JSON.parse(replayText) as { shown: boolean }).shown,
          false,
        );
        const authenticated = await app.request(
          `${projectPath}/agents?limit=1`,
          {
            headers: { authorization: `Bearer ${createdBody.secret}` },
          },
        );
        assert.equal(authenticated.status, 200);
        const csrfExemptWrite = await app.request(`${projectPath}/agents`, {
          ...jsonRequest(
            {
              key: "api-key-agent",
              name: "API key agent",
              config: {
                systemPrompt: "Answer with safe public output.",
                modelPreset: baseModelPresetKey,
                tools: [],
                sandbox: disabledSandbox,
                limits: { maxTurns: 32, timeoutMs: 60_000 },
              },
            },
            "api-key-agent-create-1",
          ),
          headers: {
            "content-type": "application/json",
            "idempotency-key": "api-key-agent-create-1",
            authorization: `Bearer ${createdBody.secret}`,
            cookie: "oao_session=untrusted-browser-cookie",
          },
        });
        assert.equal(csrfExemptWrite.status, 201);
        const revoked = await app.request(
          `${projectPath}/api-keys/${createdBody.id}`,
          {
            method: "DELETE",
            headers: { "idempotency-key": "api-key-revoke-1" },
          },
        );
        assert.equal(revoked.status, 200);
        const rejected = await app.request(`${projectPath}/agents`, {
          headers: { authorization: `Bearer ${createdBody.secret}` },
        });
        assert.equal(rejected.status, 401);
      },
    );

    await t.test(
      "wildcard human scopes do not bypass organization membership when creating keys",
      async () => {
        const membership = await pool.query<{ role: string }>(
          "SELECT role FROM oao.organization_members WHERE organization_id=$1 AND principal_id=$2",
          [integrationPrincipal.organizationId, integrationPrincipal.id],
        );
        assert.equal(membership.rows[0]?.role, "owner");
        try {
          await pool.query(
            "UPDATE oao.organization_members SET role='member' WHERE organization_id=$1 AND principal_id=$2",
            [integrationPrincipal.organizationId, integrationPrincipal.id],
          );
          const response = await app.request(
            `${projectPath}/api-keys`,
            jsonRequest(
              { name: "Wildcard member", scopes: ["skill:read"] },
              "wildcard-member-key",
            ),
          );
          assert.equal(response.status, 403);
          assert.match(
            await response.text(),
            /Organization owner or admin role is required/u,
          );
        } finally {
          await pool.query(
            "UPDATE oao.organization_members SET role=$3::oao.organization_role WHERE organization_id=$1 AND principal_id=$2",
            [
              integrationPrincipal.organizationId,
              integrationPrincipal.id,
              membership.rows[0]!.role,
            ],
          );
        }
      },
    );

    await t.test(
      "explicit key scopes persist and enforce Skill operations without wildcard access",
      async () => {
        const scopes = AUTHORIZATION_SCOPE_CATALOG.map(([scope]) => scope);
        async function issueKey(selected: readonly string[], suffix: string) {
          const response = await app.request(
            `${projectPath}/api-keys`,
            jsonRequest(
              { name: `Skill key ${suffix}`, scopes: selected },
              `skill-key-${suffix}`,
            ),
          );
          assert.equal(response.status, 201, await response.clone().text());
          const body = (await response.json()) as {
            id: string;
            secret: string;
            scopes: string[];
          };
          assert.deepEqual(body.scopes, selected);
          const headers = { authorization: `Bearer ${body.secret}` };
          const context = await app.request("/v1/context", { headers });
          assert.equal(context.status, 200);
          assert.deepEqual(
            (
              (await context.json()) as { principal: { scopes: string[] } }
            ).principal.scopes.sort(),
            [...selected].sort(),
          );
          return headers;
        }
        const headers = await issueKey(scopes, "complete");
        const packageBody = {
          key: "scoped-skill",
          displayName: "Scoped Skill",
          name: "scoped-skill",
          description: "Test explicit permissions.",
          instructions: "Use only the granted permissions.",
          files: [],
        };
        const created = await app.request(
          `${projectPath}/skills`,
          jsonRequest(packageBody, "scoped-skill-create", headers),
        );
        assert.equal(created.status, 201, await created.clone().text());
        const skill = (await created.json()) as {
          id: string;
          latestVersion: { id: string };
        };
        const versionPath = `${projectPath}/skills/${skill.id}/versions`;
        const agentBody = {
          key: "scoped-skill-agent",
          name: "Scoped Skill agent",
          config: {
            systemPrompt: "Use the bound Skill.",
            modelPreset: baseModelPresetKey,
            tools: [],
            skillVersionIds: [skill.latestVersion.id],
            sandbox: disabledSandbox,
            limits: { maxTurns: 32, timeoutMs: 60_000 },
          },
        };
        const operations = [
          {
            scope: "skill:read",
            path: `${projectPath}/skills`,
            init: { headers },
            status: 200,
          },
          {
            scope: "skill:write",
            path: versionPath,
            init: jsonRequest(
              {
                ...packageBody,
                instructions: "Version two uses only granted permissions.",
              },
              "scoped-skill-publish",
              headers,
            ),
            status: 201,
          },
          {
            scope: "skill:bind",
            path: `${projectPath}/agents`,
            init: jsonRequest(agentBody, "scoped-skill-bind", headers),
            status: 201,
          },
          {
            scope: "skill:revoke",
            path: `${versionPath}/${skill.latestVersion.id}/lifecycle`,
            init: {
              ...jsonRequest(
                { status: "deprecated" },
                "scoped-skill-deprecate",
                headers,
              ),
              method: "PATCH",
            },
            status: 200,
          },
        ];
        for (const operation of operations) {
          const deniedHeaders = await issueKey(
            scopes.filter((scope) => scope !== operation.scope),
            `without-${operation.scope}`,
          );
          const denied = await app.request(operation.path, {
            ...operation.init,
            headers: { ...operation.init.headers, ...deniedHeaders },
          });
          assert.equal(
            denied.status,
            403,
            `${operation.scope}: ${await denied.text()}`,
          );
          const allowed = await app.request(operation.path, operation.init);
          assert.equal(
            allowed.status,
            operation.status,
            `${operation.scope}: ${await allowed.text()}`,
          );
        }
        const limited = await issueKey(
          ["project:admin", "skill:read"],
          "limited-admin",
        );
        const escalation = await app.request(
          `${projectPath}/api-keys`,
          jsonRequest(
            { name: "Too broad", scopes: ["skill:write"] },
            "scoped-key-escalation",
            limited,
          ),
        );
        assert.equal(escalation.status, 403);
        assert.match(await escalation.text(), /exceed the creator/u);
      },
    );

    await t.test(
      "projects are created, listed organization-wide, shared, and hard deleted",
      async () => {
        const created = await app.request(
          "/v1/projects",
          jsonRequest(
            { slug: "secondary", name: "Secondary project" },
            "project-create-1",
          ),
        );
        assert.equal(created.status, 201);
        const createdProject = (await created.json()) as {
          id: string;
          organizationId: string;
          slug: string;
        };
        assert.equal(createdProject.slug, "secondary");
        assert.equal(
          createdProject.organizationId,
          integrationPrincipal.organizationId,
        );

        const listed = await app.request("/v1/projects?limit=100");
        const listedBody = (await listed.json()) as {
          data: { id: string; slug: string }[];
        };
        assert.deepEqual(
          listedBody.data.map((project) => project.slug).sort(),
          ["api-integration", "secondary"],
        );

        // An organization API key works against the new project immediately,
        // and the shared connection pool is visible from it.
        const keyResponse = await app.request(
          `${projectPath}/api-keys`,
          jsonRequest(
            { name: "Org key", scopes: ["*"] },
            "project-share-key-1",
          ),
        );
        assert.equal(keyResponse.status, 201);
        const orgKey = (await keyResponse.json()) as { secret: string };
        const crossProjectProviders = await app.request(
          `/v1/projects/${createdProject.id}/model-providers`,
          { headers: { authorization: `Bearer ${orgKey.secret}` } },
        );
        assert.equal(crossProjectProviders.status, 200);
        const homeProviders = await app.request(
          `${projectPath}/model-providers`,
        );
        assert.deepEqual(
          (
            (await crossProjectProviders.json()) as { data: { id: string }[] }
          ).data
            .map((provider) => provider.id)
            .sort(),
          ((await homeProviders.json()) as { data: { id: string }[] }).data
            .map((provider) => provider.id)
            .sort(),
        );

        // An organization API key creates and deletes projects through its
        // scopes, acting from its default project.
        const keyProjectCreated = await app.request(
          "/v1/projects",
          jsonRequest(
            { slug: "key-target", name: "Key target" },
            "project-create-key-1",
            { authorization: `Bearer ${orgKey.secret}` },
          ),
        );
        assert.equal(keyProjectCreated.status, 201);
        const keyProject = (await keyProjectCreated.json()) as { id: string };
        const keyProjectDeleted = await app.request(
          `/v1/projects/${keyProject.id}`,
          {
            method: "DELETE",
            headers: {
              "idempotency-key": "project-delete-key-1",
              authorization: `Bearer ${orgKey.secret}`,
            },
          },
        );
        assert.equal(keyProjectDeleted.status, 200);

        // A signed-in session switches its active project through a cookie;
        // the creator was provisioned into the new project at creation time.
        const switched = await app.request(
          "/v1/auth/switch-project",
          jsonRequest({ projectId: createdProject.id }, "project-switch-1"),
        );
        assert.equal(switched.status, 200);
        const activeProjectCookie = /oao_active_project=([^;]+)/u.exec(
          switched.headers.get("set-cookie") ?? "",
        )?.[1];
        assert.equal(activeProjectCookie, createdProject.id);
        const switchedContext = await app.request("/v1/context", {
          headers: { cookie: `oao_active_project=${createdProject.id}` },
        });
        assert.equal(switchedContext.status, 200);
        assert.equal(
          ((await switchedContext.json()) as { project: { id: string } })
            .project.id,
          createdProject.id,
        );
        const unknownSwitch = await app.request(
          "/v1/auth/switch-project",
          jsonRequest(
            { projectId: "00000000-0000-4000-8000-00000000dead" },
            "project-switch-2",
          ),
        );
        assert.equal(unknownSwitch.status, 403);

        // The active project refuses to delete itself.
        const selfDelete = await app.request(`${projectPath}`, {
          method: "DELETE",
          headers: { "idempotency-key": "project-delete-self-1" },
        });
        assert.equal(selfDelete.status, 400);

        const deleted = await app.request(`/v1/projects/${createdProject.id}`, {
          method: "DELETE",
          headers: { "idempotency-key": "project-delete-1" },
        });
        assert.equal(deleted.status, 200);
        assert.deepEqual(await deleted.json(), {
          id: createdProject.id,
          deleted: true,
        });

        const relisted = await app.request("/v1/projects?limit=100");
        assert.deepEqual(
          ((await relisted.json()) as { data: { slug: string }[] }).data.map(
            (project) => project.slug,
          ),
          ["api-integration"],
        );

        // The last remaining project cannot be deleted even by an owner —
        // and it is also the active project.
        const lastDelete = await app.request(`${projectPath}`, {
          method: "DELETE",
          headers: { "idempotency-key": "project-delete-last-1" },
        });
        assert.equal(lastDelete.status, 400);
      },
    );

    await t.test(
      "a project API key stays inside its project and out of organization administration",
      async () => {
        const created = await app.request(
          `${projectPath}/api-keys`,
          jsonRequest(
            { name: "Project key", scopes: ["*"], access: "project" },
            "project-key-create-1",
          ),
        );
        assert.equal(created.status, 201);
        const projectKey = (await created.json()) as {
          id: string;
          secret: string;
          access: string;
          projectId: string;
        };
        assert.equal(projectKey.access, "project");
        assert.equal(projectKey.projectId, integrationPrincipal.projectId);
        const bearer = { authorization: `Bearer ${projectKey.secret}` };

        const otherCreated = await app.request(
          "/v1/projects",
          jsonRequest(
            { slug: "restricted-other", name: "Other project" },
            "project-key-other-project-1",
          ),
        );
        assert.equal(otherCreated.status, 201);
        const other = (await otherCreated.json()) as { id: string };
        try {
          assert.equal(
            (
              await app.request(`${projectPath}/agents?limit=1`, {
                headers: bearer,
              })
            ).status,
            200,
          );
          const outside = await app.request(
            `/v1/projects/${other.id}/agents?limit=1`,
            { headers: bearer },
          );
          assert.equal(outside.status, 403);
          assert.match(await outside.text(), /restricted to its project/u);

          // Lists name only the key's own project.
          const projects = (await (
            await app.request("/v1/projects?limit=100", { headers: bearer })
          ).json()) as { data: { id: string }[] };
          assert.deepEqual(
            projects.data.map((project) => project.id),
            [integrationPrincipal.projectId],
          );
          const context = (await (
            await app.request("/v1/context", { headers: bearer })
          ).json()) as {
            principal: { projectRestricted?: boolean };
            projects: { id: string }[];
          };
          assert.equal(context.principal.projectRestricted, true);
          assert.deepEqual(
            context.projects.map((project) => project.id),
            [integrationPrincipal.projectId],
          );

          // Organization administration and shared connections are refused,
          // while reads of shared connections still work.
          for (const [path, init] of [
            [
              "/v1/projects",
              jsonRequest(
                { slug: "key-made", name: "Key made" },
                "project-key-made-1",
                bearer,
              ),
            ],
            [
              `/v1/projects/${other.id}`,
              {
                method: "DELETE",
                headers: {
                  ...bearer,
                  "idempotency-key": "project-key-delete-1",
                },
              },
            ],
            [
              `/v1/organizations/${integrationPrincipal.organizationId}/configuration-backup`,
              { headers: bearer },
            ],
            [
              `${projectPath}/mcp-servers`,
              jsonRequest(
                {
                  key: "restricted-server",
                  name: "Restricted server",
                  endpointUrl: "https://mcp.example.test/rpc",
                },
                "project-key-server-1",
                bearer,
              ),
            ],
            [
              `${projectPath}/model-providers`,
              jsonRequest(
                { key: "restricted-provider", provider: "openrouter" },
                "project-key-provider-1",
                bearer,
              ),
            ],
            [
              `${projectPath}/members`,
              jsonRequest(
                { email: "restricted@example.test", role: "member" },
                "project-key-member-1",
                bearer,
              ),
            ],
          ] as const) {
            const response = await app.request(path, init);
            assert.equal(response.status, 403, path);
          }
          assert.equal(
            (
              await app.request(`${projectPath}/mcp-servers`, {
                headers: bearer,
              })
            ).status,
            200,
          );

          // Keys it creates stay restricted to the same project.
          const widened = await app.request(
            `${projectPath}/api-keys`,
            jsonRequest(
              {
                name: "Widened",
                scopes: ["agent:read"],
                access: "organization",
              },
              "project-key-widen-1",
              bearer,
            ),
          );
          assert.equal(widened.status, 403);
          const child = await app.request(
            `${projectPath}/api-keys`,
            jsonRequest(
              { name: "Child key", scopes: ["agent:read"] },
              "project-key-child-1",
              bearer,
            ),
          );
          assert.equal(child.status, 201);
          const childKey = (await child.json()) as {
            id: string;
            access: string;
          };
          assert.equal(childKey.access, "project");

          // It lists and revokes only keys of its own project.
          const listed = (await (
            await app.request(`${projectPath}/api-keys?limit=100`, {
              headers: bearer,
            })
          ).json()) as { data: { id: string; access: string }[] };
          assert.ok(listed.data.length >= 2);
          assert.ok(listed.data.every((key) => key.access === "project"));
          const organizationKey = (await (
            await app.request(
              `${projectPath}/api-keys`,
              jsonRequest(
                { name: "Organization key", scopes: ["agent:read"] },
                "project-key-org-1",
              ),
            )
          ).json()) as { id: string; access: string };
          assert.equal(organizationKey.access, "organization");
          const foreignRevoke = await app.request(
            `${projectPath}/api-keys/${organizationKey.id}`,
            {
              method: "DELETE",
              headers: { ...bearer, "idempotency-key": "project-key-revoke-1" },
            },
          );
          assert.equal(foreignRevoke.status, 404);
          assert.equal(
            (
              await app.request(`${projectPath}/api-keys/${childKey.id}`, {
                method: "DELETE",
                headers: {
                  ...bearer,
                  "idempotency-key": "project-key-revoke-2",
                },
              })
            ).status,
            200,
          );
          assert.equal(
            (
              await app.request(
                `${projectPath}/api-keys/${organizationKey.id}`,
                {
                  method: "DELETE",
                  headers: { "idempotency-key": "project-key-revoke-3" },
                },
              )
            ).status,
            200,
          );

          // Deleting a project revokes the keys restricted to it. An
          // organization key issues one inside the other project.
          const issuer = (await (
            await app.request(
              `${projectPath}/api-keys`,
              jsonRequest(
                { name: "Issuer", scopes: ["*"] },
                "project-key-issuer-1",
              ),
            )
          ).json()) as { id: string; secret: string };
          const otherKey = await app.request(
            `/v1/projects/${other.id}/api-keys`,
            jsonRequest(
              {
                name: "Other project key",
                scopes: ["agent:read"],
                access: "project",
              },
              "project-key-other-1",
              { authorization: `Bearer ${issuer.secret}` },
            ),
          );
          await app.request(`${projectPath}/api-keys/${issuer.id}`, {
            method: "DELETE",
            headers: { "idempotency-key": "project-key-issuer-revoke-1" },
          });
          assert.equal(otherKey.status, 201);
          const otherKeyBody = (await otherKey.json()) as {
            id: string;
            secret: string;
          };
          assert.equal(
            (
              await app.request(`/v1/projects/${other.id}`, {
                method: "DELETE",
                headers: { "idempotency-key": "project-key-other-delete-1" },
              })
            ).status,
            200,
          );
          const revoked = await pool.query<{ revoked: boolean }>(
            "SELECT revoked_at IS NOT NULL AS revoked FROM oao.api_keys WHERE id=$1",
            [otherKeyBody.id],
          );
          assert.equal(revoked.rows[0]?.revoked, true);
          assert.equal(
            (
              await app.request("/v1/context", {
                headers: { authorization: `Bearer ${otherKeyBody.secret}` },
              })
            ).status,
            401,
          );
        } finally {
          await app.request(`/v1/projects/${other.id}`, {
            method: "DELETE",
            headers: { "idempotency-key": "project-key-other-delete-2" },
          });
          await app.request(`${projectPath}/api-keys/${projectKey.id}`, {
            method: "DELETE",
            headers: { "idempotency-key": "project-key-revoke-4" },
          });
        }
      },
    );

    await t.test(
      "the OAO MCP server acts in the project with the caller's own key",
      async () => {
        const agent = await app.request(
          `${projectPath}/agents`,
          jsonRequest(
            {
              key: "mcp-managed-agent",
              name: "MCP managed agent",
              config: {
                systemPrompt: "Answer questions about invoices.",
                modelPreset: baseModelPresetKey,
                tools: [],
                sandbox: disabledSandbox,
                limits: { maxTurns: 32, timeoutMs: 60_000 },
              },
            },
            "mcp-managed-agent-1",
          ),
        );
        assert.equal(agent.status, 201);
        const agentId = ((await agent.json()) as { id: string }).id;
        const created = await app.request(
          `${projectPath}/api-keys`,
          jsonRequest(
            {
              name: "MCP client",
              access: "project",
              scopes: [
                "agent:read",
                "session:read",
                "session:write",
                "run:create",
                "run:read",
              ],
            },
            "mcp-client-key-1",
          ),
        );
        const key = (await created.json()) as { id: string; secret: string };
        const endpoint = new URL(`http://oao.test${projectPath}/mcp`);
        const connect = async (authorization?: string) => {
          const client = new McpClient({ name: "test", version: "1.0.0" });
          await client.connect(
            new StreamableHTTPClientTransport(endpoint, {
              fetch: async (input, init) => app.fetch(new Request(input, init)),
              ...(authorization
                ? { requestInit: { headers: { authorization } } }
                : {}),
            }),
          );
          return client;
        };
        const textOf = (result: { readonly content?: unknown }) =>
          (result.content as { text: string }[])[0]!.text;
        try {
          const client = await connect(`Bearer ${key.secret}`);
          const names = (await client.listTools()).tools.map(
            (tool) => tool.name,
          );
          assert.ok(names.includes("list_agents"));
          assert.ok(names.includes("start_session"));
          assert.ok(names.includes("send_message"));
          assert.ok(!names.includes("create_agent"));
          assert.ok(!names.includes("decide_approval"));

          const context = JSON.parse(
            textOf(
              await client.callTool({ name: "get_context", arguments: {} }),
            ),
          ) as { principal: { kind: string; projectRestricted?: boolean } };
          assert.equal(context.principal.kind, "api_key");
          assert.equal(context.principal.projectRestricted, true);

          const agents = JSON.parse(
            textOf(
              await client.callTool({
                name: "list_agents",
                arguments: { limit: 100 },
              }),
            ),
          ) as { data: { id: string }[] };
          assert.ok(agents.data.some((entry) => entry.id === agentId));

          // A write goes through the REST route, idempotency included.
          const start = () =>
            client.callTool({
              name: "start_session",
              arguments: {
                agentId,
                message: "What was the invoice total?",
                waitSeconds: 0,
                idempotencyKey: "mcp-start-1",
              },
            });
          const started = JSON.parse(textOf(await start())) as {
            session: { id: string };
            run: { id: string; state: string; createdByPrincipalId: string };
            settled: boolean;
          };
          assert.equal(started.settled, false);
          assert.equal(started.run.state, "queued");
          const replayed = JSON.parse(textOf(await start())) as {
            session: { id: string };
          };
          assert.equal(replayed.session.id, started.session.id);
          const creator = await pool.query<{ subject: string }>(
            "SELECT subject FROM oao.principals WHERE id=$1",
            [started.run.createdByPrincipalId],
          );
          assert.equal(creator.rows[0]?.subject, `api-key:${key.id}`);

          // The session is busy, so a follow-up is refused as the API does.
          const busy = await client.callTool({
            name: "send_message",
            arguments: {
              sessionId: started.session.id,
              message: "And the due date?",
              waitSeconds: 0,
            },
          });
          assert.equal(busy.isError, true);
          assert.match(textOf(busy), /"code":"conflict"/u);
          await client.close();

          // Browser sessions and other projects are refused.
          const cookieOnly = await app.fetch(
            new Request(endpoint, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                accept: "application/json, text/event-stream",
              },
              body: JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                method: "tools/list",
              }),
            }),
          );
          assert.equal(cookieOnly.status, 401);
          const elsewhere = await app.fetch(
            new Request(
              "http://oao.test/v1/projects/00000000-0000-4000-8000-00000000beef/mcp",
              {
                method: "POST",
                headers: {
                  authorization: `Bearer ${key.secret}`,
                  "content-type": "application/json",
                },
                body: "{}",
              },
            ),
          );
          assert.equal(elsewhere.status, 403);
        } finally {
          await app.request(`${projectPath}/api-keys/${key.id}`, {
            method: "DELETE",
            headers: { "idempotency-key": "mcp-client-key-revoke-1" },
          });
        }
      },
    );

    await t.test(
      "an agent version may publish its text before tool calls",
      async () => {
        const agentConfig = (extra: Record<string, unknown> = {}) => ({
          systemPrompt: "Say what you do before each tool call.",
          modelPreset: baseModelPresetKey,
          tools: [],
          sandbox: disabledSandbox,
          limits: { maxTurns: 32, timeoutMs: 60_000 },
          ...extra,
        });
        const invalid = await app.request(
          `${projectPath}/agents`,
          jsonRequest(
            {
              key: "publish-text-invalid",
              name: "Invalid setting",
              config: agentConfig({ publishTextBeforeToolCalls: "yes" }),
            },
            "publish-text-agent-invalid-1",
          ),
        );
        assert.equal(invalid.status, 400);
        const created = await app.request(
          `${projectPath}/agents`,
          jsonRequest(
            {
              key: "publish-text-narrator",
              name: "Narrator",
              config: agentConfig(),
            },
            "publish-text-agent-1",
          ),
        );
        assert.equal(created.status, 201, await created.clone().text());
        const agent = (await created.json()) as { id: string };
        const published = await app.request(
          `${projectPath}/agents/${agent.id}/versions`,
          jsonRequest(
            { config: agentConfig({ publishTextBeforeToolCalls: true }) },
            "publish-text-version-2",
          ),
        );
        assert.equal(published.status, 201, await published.clone().text());
        const versions = (await (
          await app.request(`${projectPath}/agents/${agent.id}/versions`)
        ).json()) as {
          data: { version: number; config: Record<string, unknown> }[];
        };
        const byVersion = new Map(
          versions.data.map((entry) => [entry.version, entry.config]),
        );
        assert.equal(byVersion.get(2)?.publishTextBeforeToolCalls, true);
        // Omitted, the setting is off and the config keeps its shape.
        assert.ok(!("publishTextBeforeToolCalls" in (byVersion.get(1) ?? {})));
        // The database refuses anything but a boolean, whatever the caller.
        const shape = await pool.query<{ valid: boolean }>(
          "SELECT oao.is_valid_agent_publication_config_with_mcp($1) AS valid",
          [{ ...agentConfig(), publishTextBeforeToolCalls: "yes" }],
        );
        assert.equal(shape.rows[0]?.valid, false);
      },
    );

    await t.test(
      "an agent version may suggest the next message, read from the run and the session",
      async () => {
        const agentConfig = (extra: Record<string, unknown> = {}) => ({
          systemPrompt: "Help with orders.",
          modelPreset: baseModelPresetKey,
          tools: [],
          sandbox: disabledSandbox,
          limits: { maxTurns: 32, timeoutMs: 60_000 },
          ...extra,
        });
        const invalid = await app.request(
          `${projectPath}/agents`,
          jsonRequest(
            {
              key: "prompt-suggestions-invalid",
              name: "Invalid setting",
              config: agentConfig({ promptSuggestions: "yes" }),
            },
            "prompt-suggestions-agent-invalid-1",
          ),
        );
        assert.equal(invalid.status, 400);
        const created = await app.request(
          `${projectPath}/agents`,
          jsonRequest(
            {
              key: "prompt-suggestions-agent",
              name: "Suggesting agent",
              config: agentConfig(),
            },
            "prompt-suggestions-agent-1",
          ),
        );
        assert.equal(created.status, 201, await created.clone().text());
        const agent = (await created.json()) as { id: string };
        const published = await app.request(
          `${projectPath}/agents/${agent.id}/versions`,
          jsonRequest(
            { config: agentConfig({ promptSuggestions: true }) },
            "prompt-suggestions-version-2",
          ),
        );
        assert.equal(published.status, 201, await published.clone().text());
        const versions = (await (
          await app.request(`${projectPath}/agents/${agent.id}/versions`)
        ).json()) as {
          data: {
            id: string;
            version: number;
            config: Record<string, unknown>;
          }[];
        };
        const byVersion = new Map(
          versions.data.map((entry) => [entry.version, entry]),
        );
        assert.equal(byVersion.get(2)?.config.promptSuggestions, true);
        // Omitted, the setting is off and the config keeps its shape.
        assert.ok(!("promptSuggestions" in (byVersion.get(1)?.config ?? {})));
        // The database refuses anything but a boolean, whatever the caller.
        const shape = await pool.query<{ valid: boolean }>(
          "SELECT oao.is_valid_agent_publication_config_with_mcp($1) AS valid",
          [{ ...agentConfig(), promptSuggestions: "yes" }],
        );
        assert.equal(shape.rows[0]?.valid, false);

        const sessionResponse = await app.request(
          `${projectPath}/sessions`,
          jsonRequest(
            {
              agentId: agent.id,
              agentVersionId: byVersion.get(2)?.id,
              title: "Suggestions",
              initialMessage: "Where is ORD-1592?",
            },
            "prompt-suggestions-session-1",
          ),
        );
        assert.equal(
          sessionResponse.status,
          201,
          await sessionResponse.clone().text(),
        );
        const session = (await sessionResponse.json()) as {
          id: string;
          run: { id: string; suggestion: string | null };
        };
        assert.equal(session.run.suggestion, null);
        const readRun = async (runId: string) =>
          (await (
            await app.request(`${projectPath}/runs/${runId}`)
          ).json()) as { suggestion: string | null };
        const readSession = async () =>
          (await (
            await app.request(`${projectPath}/sessions/${session.id}`)
          ).json()) as {
            suggestion: { runId: string; text: string } | null;
            runs: { id: string; suggestion: string | null }[];
          };
        assert.equal((await readRun(session.run.id)).suggestion, null);
        assert.equal((await readSession()).suggestion, null);

        // The runtime worker stores the suggestion once the run completed.
        for (const state of ["running", "completed"])
          await pool.query("UPDATE oao.runs SET state=$2 WHERE id=$1", [
            session.run.id,
            state,
          ]);
        await pool.query(
          "UPDATE oao.runs SET suggestion='Book a carrier for ORD-1592' WHERE id=$1",
          [session.run.id],
        );
        assert.equal(
          (await readRun(session.run.id)).suggestion,
          "Book a carrier for ORD-1592",
        );
        const suggested = await readSession();
        assert.deepEqual(suggested.suggestion, {
          runId: session.run.id,
          text: "Book a carrier for ORD-1592",
        });
        assert.deepEqual(
          suggested.runs.map((run) => run.suggestion),
          ["Book a carrier for ORD-1592"],
        );
        const listed = (await (
          await app.request(`${projectPath}/runs?limit=100`)
        ).json()) as { data: { id: string; suggestion: string | null }[] };
        assert.equal(
          listed.data.find((run) => run.id === session.run.id)?.suggestion,
          "Book a carrier for ORD-1592",
        );

        // The next message starts a newer run, which voids the suggestion.
        const next = await app.request(
          `${projectPath}/sessions/${session.id}/runs`,
          jsonRequest(
            { message: "Something else" },
            "prompt-suggestions-run-2",
          ),
        );
        assert.equal(next.status, 202, await next.clone().text());
        assert.equal((await readRun(session.run.id)).suggestion, null);
        const voided = await readSession();
        assert.equal(voided.suggestion, null);
        assert.deepEqual(
          voided.runs.map((run) => run.suggestion),
          [null, null],
        );
      },
    );

    await t.test(
      "an agent's run token acts as the run's creator, narrowed, while the run is unsettled",
      async () => {
        const agentConfig = (oaoTools: unknown) => ({
          systemPrompt: "Coordinate other agents.",
          modelPreset: baseModelPresetKey,
          tools: [],
          sandbox: disabledSandbox,
          limits: { maxTurns: 32, timeoutMs: 60_000 },
          oaoTools,
        });
        // Agents can never be granted approvals or project administration.
        const forbidden = await app.request(
          `${projectPath}/agents`,
          jsonRequest(
            {
              key: "oao-tools-forbidden",
              name: "Forbidden grant",
              config: agentConfig({ scopes: ["approval:resolve"] }),
            },
            "oao-tools-agent-forbidden-1",
          ),
        );
        assert.equal(forbidden.status, 400);

        // A publisher may grant only scopes it holds.
        const publisherKey = (await (
          await app.request(
            `${projectPath}/api-keys`,
            jsonRequest(
              { name: "Publisher", scopes: ["agent:write"] },
              "oao-tools-publisher-key-1",
            ),
          )
        ).json()) as { id: string; secret: string };
        const escalated = await app.request(
          `${projectPath}/agents`,
          jsonRequest(
            {
              key: "oao-tools-escalated",
              name: "Escalated grant",
              config: agentConfig({ scopes: ["session:read"] }),
            },
            "oao-tools-agent-escalated-1",
            { authorization: `Bearer ${publisherKey.secret}` },
          ),
        );
        assert.equal(escalated.status, 403);

        const grant = [
          "agent:read",
          "agent:write",
          "session:read",
          "session:write",
          "run:create",
          "run:read",
        ];
        const created = await app.request(
          `${projectPath}/agents`,
          jsonRequest(
            {
              key: "oao-tools-coordinator",
              name: "OAO tools coordinator",
              config: agentConfig({ scopes: grant, approval: "never" }),
            },
            "oao-tools-agent-1",
          ),
        );
        assert.equal(created.status, 201);
        const agent = (await created.json()) as {
          id: string;
          latestVersion?: { config: { oaoTools?: unknown } };
        };
        const version = (await (
          await app.request(`${projectPath}/agents/${agent.id}/versions`)
        ).json()) as { data: { config: { oaoTools?: unknown } }[] };
        assert.deepEqual(version.data[0]?.config.oaoTools, {
          scopes: grant,
          approval: "never",
        });
        // Agent summaries say which agents use OAO's own MCP server.
        const summaries = (await (
          await app.request(`${projectPath}/agents?limit=100`)
        ).json()) as { data: { id: string; oaoTools: unknown }[] };
        assert.deepEqual(
          summaries.data.find((entry) => entry.id === agent.id)?.oaoTools,
          { scopes: grant, approval: "never" },
        );
        assert.ok(
          summaries.data.some(
            (entry) => entry.id !== agent.id && entry.oaoTools === null,
          ),
        );

        const startSession = async (key: string, headers = {}) => {
          const response = await app.request(
            `${projectPath}/sessions`,
            jsonRequest(
              { agentId: agent.id, initialMessage: "Check the other agents." },
              key,
              headers,
            ),
          );
          assert.equal(response.status, 201, await response.clone().text());
          return (await response.json()) as {
            id: string;
            latestRunId: string;
          };
        };
        const issueToken = async (runId: string) => {
          const token = `oao_run_${randomBytes(32).toString("base64url")}`;
          await pool.query(
            `INSERT INTO oao.run_access_tokens
               (organization_id,project_id,id,run_id,token_hash,scopes,expires_at)
             VALUES ($1,$2,$3,$4,$5,$6,clock_timestamp() + interval '10 minutes')`,
            [
              integrationPrincipal.organizationId,
              integrationPrincipal.projectId,
              randomUUID(),
              runId,
              createHash("sha256").update(token).digest(),
              grant,
            ],
          );
          return { authorization: `Bearer ${token}` };
        };

        const session = await startSession("oao-tools-session-1");
        const asRun = await issueToken(session.latestRunId);
        const context = (await (
          await app.request("/v1/context", { headers: asRun })
        ).json()) as {
          principal: {
            id: string;
            scopes: string[];
            projectRestricted?: boolean;
          };
        };
        assert.equal(context.principal.id, integrationPrincipal.id);
        assert.equal(context.principal.projectRestricted, true);
        assert.deepEqual(
          [...context.principal.scopes].sort(),
          [...grant].sort(),
        );
        assert.equal(
          (
            await app.request(`${projectPath}/agents?limit=1`, {
              headers: asRun,
            })
          ).status,
          200,
        );
        // Scopes outside the grant stay out of reach.
        assert.equal(
          (
            await app.request(`${projectPath}/audit?limit=1`, {
              headers: asRun,
            })
          ).status,
          403,
        );

        // A session the agent starts records the asking run and its creator.
        const asked = await startSession("oao-tools-session-2", asRun);
        const askedRun = await pool.query<{
          created_by_principal_id: string;
          requested_by_run_id: string | null;
        }>(
          "SELECT created_by_principal_id,requested_by_run_id FROM oao.runs WHERE id=$1",
          [asked.latestRunId],
        );
        assert.equal(
          askedRun.rows[0]?.created_by_principal_id,
          integrationPrincipal.id,
        );
        assert.equal(
          askedRun.rows[0]?.requested_by_run_id,
          session.latestRunId,
        );
        const audit = await pool.query<{ detail: { viaRunId?: string } }>(
          `SELECT safe_detail AS detail FROM oao.audit_entries
            WHERE organization_id=$1 AND project_id=$2 AND action='session.created'
              AND resource_id=$3`,
          [
            integrationPrincipal.organizationId,
            integrationPrincipal.projectId,
            asked.id,
          ],
        );
        assert.equal(audit.rows[0]?.detail.viaRunId, session.latestRunId);

        // That run reads only: it cannot ask further agents or change OAO.
        const asAskedRun = await issueToken(asked.latestRunId);
        const askedContext = (await (
          await app.request("/v1/context", { headers: asAskedRun })
        ).json()) as { principal: { scopes: string[] } };
        assert.deepEqual([...askedContext.principal.scopes].sort(), [
          "agent:read",
          "run:read",
          "session:read",
        ]);

        // A settled run's token stops working.
        await pool.query(
          "UPDATE oao.runs SET state='cancelled',settled_at=clock_timestamp() WHERE id=$1",
          [session.latestRunId],
        );
        assert.equal(
          (await app.request("/v1/context", { headers: asRun })).status,
          401,
        );
        await app.request(`${projectPath}/api-keys/${publisherKey.id}`, {
          method: "DELETE",
          headers: { "idempotency-key": "oao-tools-publisher-revoke-1" },
        });
      },
    );

    await t.test("audit export writes a tenant-scoped artifact", async () => {
      const exported = await app.request(
        `${projectPath}/audit/export`,
        jsonRequest({}, "audit-export-1"),
      );
      assert.equal(exported.status, 201);
      const body = (await exported.json()) as {
        artifactRef: string;
        contentType: string;
      };
      assert.match(body.artifactRef, /^artifact:\/\//u);
      assert.equal(body.contentType, "application/x-ndjson");
    });

    await t.test(
      "only project admins can authorize a destination, testing an API 5xx without a real Sentry account",
      async () => {
        const path = projectPath + "/integrations/sentry";
        const token = "test-access-token-only";
        const cipher = new ProviderCredentialCipher(Buffer.alloc(32, 5));
        const makeApp = (principal: Principal) =>
          createApiApp({
            store,
            auth: new DevelopmentAuthAdapter({ principal }),
            artifacts,
            runtimeCommands,
            credentialCipher: cipher,
            sentryOAuth: new SentryOAuth({
              clientId: "example",
              clientSecret: "not-real",
              redirectUri: "http://localhost/sentry/callback",
              fetch: async (url) => {
                if (String(url).includes("token/"))
                  return Response.json({ access_token: token });
                if (String(url).includes("/keys/"))
                  return Response.json([
                    {
                      isActive: true,
                      dsn: {
                        public:
                          "https://syntheticpublickey@ingest.example.org/1",
                      },
                    },
                  ]);
                return Response.json([
                  { slug: String(url).includes("projects") ? "dev" : "acme" },
                ]);
              },
            }),
          });
        const restricted = makeApp({
          ...integrationPrincipal,
          scopes: new Set(),
        });
        assert.equal((await restricted.request(path)).status, 403);
        const connected = makeApp(integrationPrincipal);
        connected.get("/v1/projects/:projectId/synthetic-error", () => {
          throw new Error("sensitive exception");
        });
        const start = await connected.request(path + "/oauth/start", {
          method: "POST",
        });
        const { state } = (await start.json()) as { state: string };
        const cookie = start.headers.get("set-cookie")!.split(";")[0]!;
        const exchange = path + "/oauth/exchange";
        assert.equal(
          (
            await connected.request(
              exchange,
              jsonRequest({ state: "wrong", code: "code" }, "invalid", {
                cookie,
              }),
            )
          ).status,
          400,
        );
        const response = await connected.request(
          exchange,
          jsonRequest({ state, code: "code" }, "valid", { cookie }),
        );
        assert.deepEqual(await response.json(), { choices: ["acme"] });
        const auth = response.headers.get("set-cookie")!.split(";")[0]!;
        assert.ok(!auth.includes(token));
        const projects = await connected.request(
          path + "/oauth/projects?organization=acme",
          { headers: { cookie: auth } },
        );
        assert.deepEqual(await projects.json(), { choices: ["dev"] });
        const saved = await connected.request(
          path,
          jsonRequest(
            {
              minimumLevel: "error",
              environment: "uat",
              eventTypes: null,
              destination: { organization: "acme", project: "dev" },
            },
            "oauth-save",
            { cookie: auth },
          ),
        );
        const settings = await saved.text();
        assert.equal(saved.status, 200, settings);
        assert.doesNotMatch(settings, /syntheticpublickey|test-access-token/u);
        const replay = await connected.request(
          path,
          jsonRequest(
            {
              minimumLevel: "error",
              environment: "uat",
              eventTypes: null,
              destination: { organization: "acme", project: "dev" },
            },
            "oauth-save",
          ),
        );
        assert.equal(replay.headers.get("idempotency-replayed"), "true");
        assert.deepEqual(await replay.json(), JSON.parse(settings));
        const requestId = randomUUID();
        const error = await connected.request(
          projectPath + "/synthetic-error",
          { headers: { "x-request-id": requestId } },
        );
        assert.equal(error.status, 500);
        const sent: string[] = [];
        const options = {
          pool,
          cipher,
          transport: async (req: { body: string }) => {
            sent.push(req.body);
            return { status: 503 };
          },
        };
        for (let i = 0; i < 30 && !sent.length; i++) {
          await deliverObservations(options);
          if (!sent.length)
            await new Promise((resolve) => setTimeout(resolve, 10));
        }
        assert.equal(sent.length, 1);
        assert.match(sent[0]!, /api.internal_error/u);
        assert.match(sent[0]!, /:projectId\/synthetic-error/u);
        assert.ok(sent[0]!.includes(requestId));
        assert.doesNotMatch(sent[0]!, /sensitive exception/u);
        assert.match(await (await connected.request(path)).text(), /http_503/u);
        await store.transaction(
          integrationPrincipal,
          "project:admin",
          async (tx) => {
            await tx.query(
              "UPDATE oao.observations SET due_at=clock_timestamp() WHERE organization_id=$1 AND project_id=$2",
              [
                integrationPrincipal.organizationId,
                integrationPrincipal.projectId,
              ],
            );
          },
        );
        await deliverObservations(options);
        assert.equal(sent.length, 2);
        assert.equal(sent[0], sent[1]);
        const removed = await connected.request(path, {
          method: "DELETE",
          headers: { "idempotency-key": "oauth-delete" },
        });
        assert.equal(removed.status, 200);
        assert.equal(
          (
            await pool.query(
              "SELECT * FROM oao.observations WHERE project_id=$1",
              [integrationPrincipal.projectId],
            )
          ).rowCount,
          0,
        );
      },
    );
    await t.test(
      "Sentry isolates credentials and delivers committed failures once",
      async () => {
        const path = projectPath + "/integrations/sentry";
        const settings = {
          environment: "test",
          minimumLevel: "error",
          eventTypes: ["run.*", "sandbox.*"],
        };
        const dsn = "https://fakepublickey123@ingest.example.org/123";
        const invalid = await app.request(
          path,
          jsonRequest(
            { ...settings, dsn: "https://fakepublickey123@127.0.0.1/1" },
            "sentry-bad",
          ),
        );
        assert.equal(invalid.status, 400);
        const saved = await app.request(
          path,
          jsonRequest({ ...settings, dsn }, "sentry-create"),
        );
        const body = await saved.text();
        assert.equal(saved.status, 200, body);
        assert.doesNotMatch(body, /fakepublickey|ingest.example/u);
        const other = await withTenantTransaction(
          pool,
          {
            organizationId: integrationPrincipal.organizationId,
            projectId: randomUUID() as ProjectId,
          },
          (tx) =>
            tx.query(
              "SELECT * FROM oao.sentry_connections WHERE project_id=$1",
              [integrationPrincipal.projectId],
            ),
        );
        assert.equal(other.rowCount, 0);
        const sent: string[] = [];
        const options = {
          pool,
          cipher: new ProviderCredentialCipher(Buffer.alloc(32, 5)),
          transport: async (request: { body: string }) => {
            sent.push(request.body);
            return { status: 200 };
          },
        };
        const test = await app.request(
          path + "/test",
          jsonRequest({}, "sentry-test"),
        );
        assert.equal(test.status, 202);
        await deliverObservations(options);
        assert.equal(sent.length, 1);
        assert.match(sent[0]!, /integration.test/u);
        const { organizationId, projectId } = integrationPrincipal;
        const runs = await store.transaction(
          integrationPrincipal,
          "project:admin",
          async (tx) => {
            const rows = await tx.query<{ id: string }>(
              `INSERT INTO oao.runs (organization_id,project_id,id,thread_id,session_id,agent_version_id,created_by_principal_id,idempotency_key)
        SELECT organization_id,project_id,gen_random_uuid(),thread_id,session_id,agent_version_id,created_by_principal_id,gen_random_uuid()::text
        FROM (SELECT * FROM oao.runs WHERE organization_id=$1 AND project_id=$2 LIMIT 1) r CROSS JOIN generate_series(1,4) RETURNING id`,
              [organizationId, projectId],
            );
            return rows.rows.map((r) => r.id);
          },
        );
        assert.equal(runs.length, 4);
        await recordStartup(
          pool,
          integrationPrincipal,
          runs[0]!,
          {
            stage: "sandbox",
            operation: "start",
            provider: "daytona",
            cause: "http_503",
            status: 503,
          },
          false,
        );
        await recordStartup(
          pool,
          integrationPrincipal,
          runs[1]!,
          {
            stage: "sandbox",
            operation: "lookup",
            cause: "ETIMEDOUT",
          },
          false,
        );
        await store.transaction(
          integrationPrincipal,
          "project:admin",
          async (tx) => {
            await tx.query(
              "SELECT oao.append_product_event($1,$2,$3,'run',$4,'sandbox.started',$5,clock_timestamp())",
              [
                organizationId,
                projectId,
                randomUUID(),
                runs[1],
                { sandboxId: randomUUID() },
              ],
            );
            // The first turn began but timed out before it returned an invocation.
            await tx.query(
              "SELECT oao.append_product_event($1,$2,$3,'run',$4,'model.invocation_started',$5,clock_timestamp())",
              [
                organizationId,
                projectId,
                randomUUID(),
                runs[2],
                { turnId: randomUUID() },
              ],
            );
            for (const [index, state] of [
              "failed",
              "failed",
              "timed_out",
              "cancelled",
            ].entries())
              await tx.query(
                "UPDATE oao.runs SET state=$4 WHERE organization_id=$1 AND project_id=$2 AND id=$3",
                [organizationId, projectId, runs[index], state],
              );
          },
        );
        // A provider diagnostic can arrive after settlement but before the
        // worker claims the terminal observation. It must not add another issue.
        await recordStartup(
          pool,
          integrationPrincipal,
          runs[0]!,
          {
            stage: "sandbox",
            operation: "start",
            provider: "daytona",
            cause: "http_429",
            status: 429,
          },
          false,
        );
        await Promise.all([
          deliverObservations(options),
          deliverObservations(options),
        ]);
        assert.equal(sent.length, 4);
        assert.equal(sent.filter((s) => s.includes(runs[0]!)).length, 1);
        assert.ok(
          sent.some(
            (s) =>
              s.includes("sandbox.failed") &&
              s.includes("http_429") &&
              s.includes('"model_started":false') &&
              s.includes(runs[0]!),
          ),
        );
        assert.ok(
          sent.some((s) => s.includes("run.failed") && s.includes(runs[1]!)),
        );
        assert.ok(
          sent.some(
            (s) =>
              s.includes("run.timed_out") &&
              s.includes(runs[2]!) &&
              s.includes('"model_started":true'),
          ),
        );
        assert.ok(!sent.some((s) => s.includes("ETIMEDOUT")));
        const status = await app.request(path);
        assert.match(await status.text(), /"lastDeliveredAt":"[0-9]/u);
        const updated = await app.request(
          path,
          jsonRequest(
            {
              environment: "test",
              minimumLevel: "info",
              eventTypes: ["run.created"],
            },
            "sentry-info",
          ),
        );
        assert.equal(updated.status, 200);
        const correlation = randomUUID();
        await store.transaction(
          integrationPrincipal,
          "project:admin",
          async (tx) => {
            for (const type of ["run.created", "message.created"]) {
              await tx.query(
                "SELECT oao.append_product_event($1,$2,$3,'run',$4,$5,$6,clock_timestamp())",
                [
                  organizationId,
                  projectId,
                  randomUUID(),
                  runs[1],
                  type,
                  { text: "private-message" },
                ],
              );
            }
          },
          { requestId: correlation },
        );
        await deliverObservations(options);
        assert.equal(sent.length, 5);
        assert.match(sent[4]!, /run.created/u);
        assert.ok(sent[4]!.includes(correlation));
        assert.doesNotMatch(sent[4]!, /private-message/u);
        const removed = await app.request(path, {
          method: "DELETE",
          headers: { "idempotency-key": "sentry-remove" },
        });
        assert.equal(removed.status, 200);
        assert.equal(
          ((await (await app.request(path)).json()) as { connection: unknown })
            .connection,
          null,
        );
      },
    );
    await t.test(
      "event webhooks keep signing secrets write-only and reset delivery when reconfigured",
      async () => {
        const secret = `whsec_${Buffer.alloc(32, 9).toString("base64")}`;
        const rotated = `whsec_${Buffer.alloc(32, 10).toString("base64")}`;
        const webhooksPath = `${projectPath}/event-webhooks`;
        const valid = {
          displayName: "Convex receiver",
          endpointUrl: "https://hooks.example.com/oao?source=oao",
          signingSecret: secret,
        };
        for (const [index, invalid] of [
          { ...valid, endpointUrl: "http://hooks.example.com/oao" },
          { ...valid, endpointUrl: "https://127.0.0.1/oao" },
          { ...valid, endpointUrl: "https://user:pass@hooks.example.com/" },
          {
            ...valid,
            signingSecret: `whsec_${Buffer.alloc(5).toString("base64")}`,
          },
          { ...valid, signingSecret: "not-a-webhook-secret" },
          { ...valid, eventKinds: ["run.unknown"] },
          { ...valid, eventKinds: [] },
          { ...valid, unexpected: true },
        ].entries()) {
          const response = await app.request(
            webhooksPath,
            jsonRequest(invalid, `event-webhook-invalid-${index}`),
          );
          assert.equal(response.status, 400, JSON.stringify(invalid));
        }

        const created = await app.request(
          webhooksPath,
          jsonRequest(
            {
              ...valid,
              eventKinds: ["run.*", "message.created"],
              includeMessageContent: true,
            },
            "event-webhook-create-1",
          ),
        );
        assert.equal(created.status, 201);
        const webhook = (await created.json()) as Record<string, unknown>;
        const serialized = JSON.stringify(webhook);
        assert.doesNotMatch(serialized, /whsec_/u);
        assert.equal(webhook.status, "active");
        assert.equal(webhook.enabled, true);
        assert.equal(webhook.credentialConfigured, true);
        assert.match(String(webhook.credentialFingerprint), /^[a-f0-9]{12}$/u);
        assert.equal(webhook.credentialVersion, 1);
        assert.equal(webhook.previousCredentialExpiresAt, null);
        assert.deepEqual(webhook.eventKinds, ["run.*", "message.created"]);
        assert.equal(webhook.includeMessageContent, true);
        assert.equal(webhook.pendingEvents, 0, "deliverFrom defaults to now");
        assert.ok(BigInt(String(webhook.deliveredPosition)) > 0n);
        assert.equal(
          decodeEventCursor(String(webhook.cursor)),
          BigInt(String(webhook.deliveredPosition)),
        );
        const webhookId = String(webhook.id);

        const replayed = await app.request(
          webhooksPath,
          jsonRequest(
            {
              ...valid,
              eventKinds: ["run.*", "message.created"],
              includeMessageContent: true,
            },
            "event-webhook-create-1",
          ),
        );
        assert.equal(replayed.headers.get("idempotency-replayed"), "true");
        assert.equal(((await replayed.json()) as { id: string }).id, webhookId);

        const history = await app.request(
          webhooksPath,
          jsonRequest(
            { ...valid, displayName: "Backfill", deliverFrom: "beginning" },
            "event-webhook-create-2",
          ),
        );
        assert.equal(history.status, 201);
        const backfill = (await history.json()) as Record<string, unknown>;
        assert.equal(backfill.deliveredPosition, "0");
        assert.ok(Number(backfill.pendingEvents) > 0);

        const listed = await app.request(webhooksPath);
        assert.equal(listed.status, 200);
        const page = (await listed.json()) as {
          data: { id: string }[];
          credentialEncryptionConfigured: boolean;
          privateNetworkEndpointsAllowed: boolean;
        };
        assert.equal(page.credentialEncryptionConfigured, true);
        assert.equal(page.privateNetworkEndpointsAllowed, false);
        assert.deepEqual(
          page.data.map((item) => item.id).sort(),
          [webhookId, String(backfill.id)].sort(),
        );
        assert.doesNotMatch(JSON.stringify(page), /whsec_/u);

        const patch = (body: Record<string, unknown>, key: string) =>
          app.request(`${webhooksPath}/${webhookId}`, {
            ...jsonRequest(body, key),
            method: "PATCH",
          });
        const disabled = await patch(
          { enabled: false },
          "event-webhook-disable",
        );
        assert.equal(disabled.status, 200);
        const disabledView = (await disabled.json()) as Record<string, unknown>;
        assert.equal(disabledView.status, "disabled");
        assert.equal(disabledView.disabledReason, "user");
        assert.equal((await patch({}, "event-webhook-empty")).status, 400);

        // A stale batch and failure streak must not survive a new filter.
        await pool.query(
          `UPDATE oao.event_webhooks
              SET batch_id=gen_random_uuid(),batch_through_position=delivered_position+1,
                  consecutive_failures=3
            WHERE id=$1`,
          [webhookId],
        );
        const reenabled = await patch(
          { enabled: true, eventKinds: ["message.created"] },
          "event-webhook-reenable",
        );
        assert.equal(reenabled.status, 200);
        const reenabledView = (await reenabled.json()) as Record<
          string,
          unknown
        >;
        assert.equal(reenabledView.status, "active");
        assert.equal(reenabledView.disabledReason, null);
        assert.equal(reenabledView.consecutiveFailures, 0);
        assert.deepEqual(reenabledView.eventKinds, ["message.created"]);
        const reset = await pool.query<{ batch_id: string | null }>(
          "SELECT batch_id FROM oao.event_webhooks WHERE id=$1",
          [webhookId],
        );
        assert.equal(reset.rows[0]?.batch_id, null);

        const rotate = (body: Record<string, unknown>, key: string) =>
          app.request(`${webhooksPath}/${webhookId}/credential`, {
            ...jsonRequest(body, key),
            method: "PUT",
          });
        const rotation = await rotate(
          { signingSecret: rotated },
          "event-webhook-rotate-1",
        );
        assert.equal(rotation.status, 200);
        const rotatedView = (await rotation.json()) as Record<string, unknown>;
        assert.equal(rotatedView.credentialVersion, 2);
        assert.notEqual(
          rotatedView.credentialFingerprint,
          webhook.credentialFingerprint,
        );
        const overlapHours =
          (Date.parse(String(rotatedView.previousCredentialExpiresAt)) -
            Date.now()) /
          3_600_000;
        assert.ok(
          overlapHours > 23 && overlapHours <= 24,
          String(overlapHours),
        );
        const immediate = await rotate(
          { signingSecret: secret, previousCredentialTtlSeconds: 0 },
          "event-webhook-rotate-2",
        );
        const immediateView = (await immediate.json()) as Record<
          string,
          unknown
        >;
        assert.equal(immediateView.credentialVersion, 3);
        assert.equal(immediateView.previousCredentialExpiresAt, null);

        const stored = await pool.query<{ encrypted_signing_key: Buffer }>(
          "SELECT encrypted_signing_key FROM oao.event_webhooks WHERE id=$1",
          [webhookId],
        );
        assert.ok(
          !stored.rows[0]?.encrypted_signing_key.includes(
            Buffer.from(secret.slice(6)),
          ),
        );
        const audit = await pool.query<{
          action: string;
          safe_detail: unknown;
        }>(
          `SELECT action,safe_detail FROM oao.audit_entries
            WHERE organization_id=$1 AND project_id=$2 AND resource_id=$3
            ORDER BY occurred_at`,
          [
            integrationPrincipal.organizationId,
            integrationPrincipal.projectId,
            webhookId,
          ],
        );
        assert.deepEqual(
          audit.rows.map((row) => row.action),
          [
            "event_webhook.created",
            "event_webhook.updated",
            "event_webhook.updated",
            "event_webhook.credential_rotated",
            "event_webhook.credential_rotated",
          ],
        );
        const auditText = JSON.stringify(audit.rows);
        assert.doesNotMatch(auditText, /whsec_|source=oao/u);
        assert.match(auditText, /https:\/\/hooks\.example\.com/u);

        const remove = (key: string) =>
          app.request(`${webhooksPath}/${webhookId}`, {
            method: "DELETE",
            headers: { "idempotency-key": key },
          });
        const deleted = await remove("event-webhook-delete-1");
        assert.equal(deleted.status, 200);
        assert.deepEqual(await deleted.json(), {
          id: webhookId,
          deleted: true,
        });
        assert.equal(
          (await app.request(`${webhooksPath}/${webhookId}`)).status,
          404,
        );
        assert.equal((await remove("event-webhook-delete-2")).status, 404);
        assert.equal(
          (await app.request(`${webhooksPath}/not-a-uuid`)).status,
          404,
        );
      },
    );

    await t.test(
      "a webhook configuration change invalidates in-flight delivery",
      async () => {
        const webhooksPath = `${projectPath}/event-webhooks`;
        const created = await app.request(
          webhooksPath,
          jsonRequest(
            {
              displayName: "Lease holder",
              endpointUrl: "https://hooks.example.com/old",
              signingSecret: `whsec_${Buffer.alloc(32, 11).toString("base64")}`,
            },
            "event-webhook-lease-create",
          ),
        );
        assert.equal(created.status, 201);
        const webhookId = ((await created.json()) as { id: string }).id;
        await pool.query(
          "SELECT oao.append_product_event($1,$2,gen_random_uuid(),'run',gen_random_uuid(),'run.state_changed','{\"state\":\"running\"}'::jsonb,now())",
          [integrationPrincipal.organizationId, integrationPrincipal.projectId],
        );
        const store = new PostgresEventWebhookStore(pool);
        const claimFor = async () =>
          (
            await store.claim({
              workerId: "lease-test",
              limit: 50,
              leaseMs: 60_000,
            })
          ).find((entry) => entry.webhookId === webhookId);
        const claim = await claimFor();
        assert.ok(claim);
        // The worker has loaded the old endpoint and formed its batch range.
        const work = await store.load(claim, "lease-test", 100);
        assert.ok(work && work.events.length > 0);
        assert.equal(work.endpointUrl, "https://hooks.example.com/old");
        const through = BigInt(work.events.at(-1)?.projectPosition ?? "0");

        const patch = (body: Record<string, unknown>, key: string) =>
          app.request(`${webhooksPath}/${webhookId}`, {
            ...jsonRequest(body, key),
            method: "PATCH",
          });
        const changed = await patch(
          { endpointUrl: "https://hooks.example.com/new" },
          "event-webhook-lease-patch",
        );
        assert.equal(changed.status, 200);

        // Nothing formed or answered under the old configuration can land,
        // including a 410 from the old endpoint.
        assert.equal(
          await store.startBatch(
            claim,
            "lease-test",
            { id: randomUUID(), throughPosition: through },
            work.deliveredPosition,
          ),
          false,
        );
        assert.equal(
          await store.skip(
            claim,
            "lease-test",
            through,
            work.deliveredPosition,
          ),
          false,
        );
        assert.equal(
          await store.finish(claim, "lease-test", {
            kind: "failed",
            errorCode: "endpoint_gone",
            responseStatus: 410,
            retryAfterMs: 0,
            disable: true,
          }),
          false,
        );
        const row = async () =>
          (
            await pool.query<{
              enabled: boolean;
              lease_owner: string | null;
              lease_fence: string;
              delivered_position: string;
              drain_seconds: number | null;
            }>(
              `SELECT enabled,lease_owner,lease_fence::text,delivered_position::text,
                      extract(epoch FROM lease_expires_at-clock_timestamp())::float8 AS drain_seconds
                 FROM oao.event_webhooks WHERE id=$1`,
              [webhookId],
            )
          ).rows[0];
        const invalidated = await row();
        assert.equal(invalidated?.enabled, true);
        assert.equal(
          BigInt(invalidated?.lease_fence ?? "0"),
          claim.leaseFence + 1n,
        );
        assert.equal(
          invalidated?.delivered_position,
          work.deliveredPosition.toString(),
        );
        // The old holder may still have a request in flight, so the lease is
        // kept and only shortened to a drain longer than the request timeout.
        assert.equal(invalidated?.lease_owner, "lease-test");
        assert.ok(
          (invalidated?.drain_seconds ?? 0) > 15 &&
            (invalidated?.drain_seconds ?? 99) <= 20,
          `drain ${invalidated?.drain_seconds}s`,
        );
        assert.equal(
          await claimFor(),
          undefined,
          "no second worker may send while the old request can still be in flight",
        );

        // Once the drain ends, the webhook is claimable under the new endpoint.
        await pool.query(
          "UPDATE oao.event_webhooks SET lease_expires_at=clock_timestamp() WHERE id=$1",
          [webhookId],
        );
        const reclaimed = await claimFor();
        assert.ok(reclaimed && reclaimed.leaseFence > claim.leaseFence + 1n);
        assert.equal(
          (await store.load(reclaimed, "lease-test", 100))?.endpointUrl,
          "https://hooks.example.com/new",
        );
        // A rename does not change delivery, so it leaves the lease alone.
        assert.equal(
          (
            await patch(
              { displayName: "Renamed" },
              "event-webhook-lease-rename",
            )
          ).status,
          200,
        );
        const renamed = await row();
        assert.equal(renamed?.lease_owner, "lease-test");
        assert.equal(BigInt(renamed?.lease_fence ?? "0"), reclaimed.leaseFence);
        assert.ok(
          (renamed?.drain_seconds ?? 0) > 50,
          "a rename keeps the full lease",
        );
        assert.equal(
          (
            await app.request(`${webhooksPath}/${webhookId}`, {
              method: "DELETE",
              headers: { "idempotency-key": "event-webhook-lease-delete" },
            })
          ).status,
          200,
        );
      },
    );

    await t.test(
      "concurrent webhook creates cannot exceed the project limit",
      async () => {
        const webhooksPath = `${projectPath}/event-webhooks`;
        const create = (key: string) =>
          app.request(
            webhooksPath,
            jsonRequest(
              {
                displayName: `Limit ${key}`,
                endpointUrl: `https://hooks.example.com/${key}`,
                signingSecret: `whsec_${Buffer.alloc(32, 12).toString("base64")}`,
              },
              `event-webhook-limit-${key}`,
            ),
          );
        const count = async () =>
          (
            await pool.query<{ count: number }>(
              "SELECT count(*)::int AS count FROM oao.event_webhooks WHERE organization_id=$1 AND project_id=$2",
              [
                integrationPrincipal.organizationId,
                integrationPrincipal.projectId,
              ],
            )
          ).rows[0]?.count ?? 0;
        const existing = await count();
        for (let index = existing; index < 19; index += 1)
          assert.equal((await create(`fill-${index}`)).status, 201);
        const statuses = (
          await Promise.all([create("race-a"), create("race-b")])
        )
          .map((response) => response.status)
          .sort();
        assert.deepEqual(statuses, [201, 409]);
        assert.equal(await count(), 20);
        await pool.query(
          "DELETE FROM oao.event_webhooks WHERE organization_id=$1 AND project_id=$2 AND display_name LIKE 'Limit %'",
          [integrationPrincipal.organizationId, integrationPrincipal.projectId],
        );
      },
    );

    await t.test(
      "a durable model preset becomes publishable and never returns a credential",
      async () => {
        const hosted = createApiApp({
          store: new PostgresApiStore(pool, "integration-api-key-pepper"),
          auth: new DevelopmentAuthAdapter({ principal: integrationPrincipal }),
          artifacts,
          runtimeCommands,
          credentialCipher: new ProviderCredentialCipher(Buffer.alloc(32, 6)),
          modelCatalog: {
            deploymentPresets: [],
            listCatalog: (input) =>
              listApprovedModelCatalog(input?.providerType),
            isApprovedModel: isApprovedCatalogModel,
          },
          sandboxSnapshotCatalog: {
            listSnapshots: ({ apiKey, target, providerType }) => {
              if (providerType === "boxd") {
                assert.equal(apiKey, "boxd-rotated-secret");
                assert.equal(target, "nyc");
                return Promise.resolve(BOXD_MACHINE_PRESETS);
              }
              assert.equal(apiKey, "daytona-integration-rotated");
              assert.equal(target, "us");
              return Promise.resolve([
                {
                  id: "77777777-7777-4777-8777-777777777777",
                  providerType: "daytona" as const,
                  name: "daytona-small",
                  state: "active",
                  available: true,
                  imageName: "daytonaio/sandbox:0.9.0",
                  general: true,
                  cpu: 1,
                  gpu: 0,
                  memoryGiB: 1,
                  diskGiB: 3,
                  regionIds: ["eu", "us"],
                  sandboxClass: "container",
                  createdAt: "2026-07-28T14:58:11.540Z",
                  updatedAt: "2026-08-20T15:26:23.838Z",
                  lastUsedAt: "2026-08-20T15:26:23.827Z",
                },
              ]);
            },
          },
        });
        const model = listApprovedModelCatalog("openrouter")[0]?.model;
        assert.ok(model);

        const unapproved = await hosted.request(
          `${projectPath}/agents`,
          jsonRequest(
            {
              key: "preset-agent-rejected",
              name: "Preset agent",
              config: {
                systemPrompt: "Answer questions.",
                modelPreset: "integration-preset-v1",
                tools: [],
                sandbox: disabledSandbox,
                limits: { maxTurns: 32, timeoutMs: 60_000 },
              },
            },
            "preset-agent-rejected-1",
          ),
        );
        assert.equal(unapproved.status, 400);

        const providerCreated = await hosted.request(
          `${projectPath}/model-providers`,
          jsonRequest(
            {
              key: "integration-openrouter",
              displayName: "Integration OpenRouter",
              providerType: "openrouter",
              apiKey: "sk-integration-provider-secret",
            },
            "model-provider-1",
          ),
        );
        assert.equal(providerCreated.status, 201);
        const provider = (await providerCreated.json()) as {
          id: string;
          credentialFingerprint: string;
        };
        assert.match(provider.credentialFingerprint, /^[a-f0-9]{12}$/u);
        assert.doesNotMatch(JSON.stringify(provider), /provider-secret/u);
        const storedCredential = await pool.query<{
          encrypted_api_key: Buffer;
          encryption_nonce: Buffer;
          encryption_tag: Buffer;
          encryption_key_version: number;
        }>(
          `SELECT encrypted_api_key,encryption_nonce,encryption_tag,encryption_key_version
           FROM oao.project_model_providers
           WHERE organization_id=$1 AND id=$2`,
          [integrationPrincipal.organizationId, provider.id],
        );
        assert.equal(storedCredential.rows[0]?.encryption_nonce.length, 12);
        assert.equal(storedCredential.rows[0]?.encryption_tag.length, 16);
        assert.equal(storedCredential.rows[0]?.encryption_key_version, 1);
        assert.doesNotMatch(
          storedCredential.rows[0]?.encrypted_api_key.toString() ?? "",
          /provider-secret/u,
        );

        const rotatedProvider = await hosted.request(
          `${projectPath}/model-providers/${provider.id}/credential`,
          {
            ...jsonRequest(
              { apiKey: "sk-integration-provider-rotated" },
              "model-provider-rotation-2",
            ),
            method: "PUT",
          },
        );
        assert.equal(rotatedProvider.status, 200);
        assert.equal(
          ((await rotatedProvider.json()) as { credentialVersion: number })
            .credentialVersion,
          2,
        );

        const sandboxCreated = await hosted.request(
          `${projectPath}/sandbox-providers`,
          jsonRequest(
            {
              key: "integration-daytona",
              displayName: "Integration Daytona",
              providerType: "daytona",
              apiKey: "daytona-integration-secret",
              target: null,
              restrictedEgress: {
                allowedDomains: ["api.example.com"],
                allowedCidrs: ["203.0.113.0/24"],
              },
            },
            "sandbox-provider-1",
          ),
        );
        assert.equal(sandboxCreated.status, 201);
        const sandboxProvider = (await sandboxCreated.json()) as {
          id: string;
          key: string;
          credentialFingerprint: string;
          credentialVersion: number;
        };
        assert.equal(sandboxProvider.key, "integration-daytona");
        assert.match(sandboxProvider.credentialFingerprint, /^[a-f0-9]{12}$/u);
        assert.doesNotMatch(
          JSON.stringify(sandboxProvider),
          /daytona-integration-secret/u,
        );

        const sandboxRotated = await hosted.request(
          `${projectPath}/sandbox-providers/${sandboxProvider.id}/credential`,
          {
            ...jsonRequest(
              { apiKey: "daytona-integration-rotated" },
              "sandbox-provider-rotate-1",
            ),
            method: "PUT",
          },
        );
        assert.equal(sandboxRotated.status, 200);
        assert.equal(
          ((await sandboxRotated.json()) as { credentialVersion: number })
            .credentialVersion,
          2,
        );

        const sandboxConfigured = await hosted.request(
          `${projectPath}/sandbox-providers/${sandboxProvider.id}/configuration`,
          {
            ...jsonRequest(
              {
                target: "us",
                restrictedEgress: {
                  allowedDomains: ["*.example.com"],
                  allowedCidrs: [],
                },
              },
              "sandbox-provider-config-1",
            ),
            method: "PUT",
          },
        );
        assert.equal(sandboxConfigured.status, 200);
        assert.deepEqual(
          (
            (await sandboxConfigured.json()) as {
              restrictedEgress: { allowedDomains: string[] };
            }
          ).restrictedEgress.allowedDomains,
          ["*.example.com"],
        );

        const sandboxListed = await hosted.request(
          `${projectPath}/sandbox-providers`,
        );
        const sandboxList = (await sandboxListed.json()) as {
          data: { key: string }[];
          credentialEncryptionConfigured: boolean;
        };
        assert.equal(sandboxList.credentialEncryptionConfigured, true);
        assert.deepEqual(
          sandboxList.data.map((entry) => entry.key),
          ["integration-daytona", "integration-file-daytona"],
        );

        const snapshotsResponse = await hosted.request(
          `${projectPath}/sandbox-providers/${sandboxProvider.id}/snapshots`,
        );
        assert.equal(snapshotsResponse.status, 200);
        const snapshotList = (await snapshotsResponse.json()) as {
          data: { id: string; name: string; available: boolean }[];
          providerId: string;
        };
        assert.equal(snapshotList.providerId, sandboxProvider.id);
        assert.deepEqual(snapshotList.data, [
          {
            id: "77777777-7777-4777-8777-777777777777",
            name: "daytona-small",
            available: true,
            providerType: "daytona",
            state: "active",
            imageName: "daytonaio/sandbox:0.9.0",
            general: true,
            cpu: 1,
            gpu: 0,
            memoryGiB: 1,
            diskGiB: 3,
            regionIds: ["eu", "us"],
            sandboxClass: "container",
            createdAt: "2026-07-28T14:58:11.540Z",
            updatedAt: "2026-08-20T15:26:23.838Z",
            lastUsedAt: "2026-08-20T15:26:23.827Z",
          },
        ]);

        const storageCreated = await hosted.request(
          `${projectPath}/storage-providers`,
          jsonRequest(
            {
              key: "integration-workspaces",
              displayName: "Integration workspaces",
              providerType: "s3",
              endpoint: "https://objects.example.test",
              region: "eu-test-1",
              bucket: "oao-integration-workspaces",
              prefix: "sessions",
              forcePathStyle: true,
              accessKeyId: "integration-access-key",
              secretAccessKey: "integration-secret-access-key",
            },
            "storage-provider-1",
          ),
        );
        assert.equal(
          storageCreated.status,
          201,
          await storageCreated.clone().text(),
        );
        const storageProvider = (await storageCreated.json()) as {
          id: string;
          key: string;
          default: boolean;
          credentialFingerprint: string;
          credentialVersion: number;
        };
        assert.equal(storageProvider.key, "integration-workspaces");
        assert.equal(storageProvider.default, true);
        assert.match(storageProvider.credentialFingerprint, /^[a-f0-9]{12}$/u);
        assert.doesNotMatch(
          JSON.stringify(storageProvider),
          /integration-(?:access|secret)/u,
        );
        const storedStorageCredential = await pool.query<{
          encrypted_credential: Buffer;
          encryption_nonce: Buffer;
          encryption_tag: Buffer;
        }>(
          `SELECT encrypted_credential,encryption_nonce,encryption_tag
             FROM oao.project_storage_providers
            WHERE organization_id=$1 AND id=$2`,
          [integrationPrincipal.organizationId, storageProvider.id],
        );
        assert.equal(
          storedStorageCredential.rows[0]?.encryption_nonce.length,
          12,
        );
        assert.equal(
          storedStorageCredential.rows[0]?.encryption_tag.length,
          16,
        );
        assert.doesNotMatch(
          storedStorageCredential.rows[0]?.encrypted_credential.toString() ??
            "",
          /integration-secret/u,
        );

        const storageRotated = await hosted.request(
          `${projectPath}/storage-providers/${storageProvider.id}/credential`,
          {
            ...jsonRequest(
              {
                accessKeyId: "integration-access-key-rotated",
                secretAccessKey: "integration-secret-access-key-rotated",
              },
              "storage-provider-rotate-1",
            ),
            method: "PUT",
          },
        );
        assert.equal(storageRotated.status, 200);
        assert.equal(
          ((await storageRotated.json()) as { credentialVersion: number })
            .credentialVersion,
          2,
        );
        const storageListed = await hosted.request(
          `${projectPath}/storage-providers`,
        );
        const storageList = (await storageListed.json()) as {
          data: { key: string; bucket: string }[];
          credentialEncryptionConfigured: boolean;
        };
        assert.equal(storageList.credentialEncryptionConfigured, true);
        assert.equal(storageList.data.length, 1);
        assert.equal(storageList.data[0]?.key, "integration-workspaces");
        assert.equal(storageList.data[0]?.bucket, "oao-integration-workspaces");
        assert.doesNotMatch(
          JSON.stringify(storageList),
          /integration-secret-access-key/u,
        );

        const created = await hosted.request(
          `${projectPath}/model-presets`,
          jsonRequest(
            {
              key: "integration-preset-v1",
              displayName: "Integration preset",
              providerId: provider.id,
              model,
              routing: {
                zeroDataRetention: true,
                dataCollection: "deny",
                providerAllowlist: ["anthropic"],
              },
            },
            "model-preset-1",
          ),
        );
        assert.equal(created.status, 201);
        const preset = (await created.json()) as Record<string, unknown>;
        assert.equal(preset.origin, "project");
        assert.equal(preset.model, model);
        assert.equal(preset.available, true);

        const replay = await hosted.request(
          `${projectPath}/model-presets`,
          jsonRequest(
            {
              key: "integration-preset-v1",
              displayName: "Integration preset",
              providerId: provider.id,
              model,
              routing: {
                zeroDataRetention: true,
                dataCollection: "deny",
                providerAllowlist: ["anthropic"],
              },
            },
            "model-preset-1",
          ),
        );
        assert.equal(replay.headers.get("idempotency-replayed"), "true");

        const duplicate = await hosted.request(
          `${projectPath}/model-presets`,
          jsonRequest(
            {
              key: "integration-preset-v1",
              displayName: "Duplicate key",
              providerId: provider.id,
              model,
            },
            "model-preset-duplicate",
          ),
        );
        assert.equal(duplicate.status, 409);

        const listed = await hosted.request(`${projectPath}/model-presets`);
        const listedBody = (await listed.json()) as {
          data: { key: string; origin: string }[];
          credentialEncryptionConfigured: boolean;
        };
        assert.equal(listedBody.credentialEncryptionConfigured, true);
        assert.deepEqual(
          listedBody.data.map((entry) => `${entry.origin}:${entry.key}`),
          ["project:integration-preset-v1", `project:${baseModelPresetKey}`],
        );
        const context = await hosted.request("/v1/context");
        assert.deepEqual(
          ((await context.json()) as { activeModelPresets: string[] })
            .activeModelPresets,
          [baseModelPresetKey, "integration-preset-v1"],
        );

        const published = await hosted.request(
          `${projectPath}/agents`,
          jsonRequest(
            {
              key: "preset-agent",
              name: "Preset agent",
              config: {
                systemPrompt: "Answer questions.",
                modelPreset: "integration-preset-v1",
                tools: [],
                sandbox: disabledSandbox,
                limits: { maxTurns: 32, timeoutMs: 60_000 },
              },
            },
            "preset-agent-1",
          ),
        );
        assert.equal(published.status, 201);
        assert.equal(
          ((await published.json()) as { model: string }).model,
          "integration-preset-v1",
        );

        const sandboxAgent = await hosted.request(
          `${projectPath}/agents`,
          jsonRequest(
            {
              key: "sandbox-agent",
              name: "Sandbox agent",
              config: {
                systemPrompt: "Use only the enabled sandbox capabilities.",
                modelPreset: baseModelPresetKey,
                tools: [],
                sandbox: {
                  enabled: true,
                  provider: "integration-daytona",
                  snapshotId: "77777777-7777-4777-8777-777777777777",
                  retentionMinutes: 0,
                  network: "restricted",
                  capabilities: ["filesystem_read", "shell", "browser"],
                },
                limits: { maxTurns: 32, timeoutMs: 60_000 },
              },
            },
            "sandbox-agent-1",
          ),
        );
        assert.equal(
          sandboxAgent.status,
          201,
          await sandboxAgent.clone().text(),
        );
        const agent = (await sandboxAgent.json()) as {
          id: string;
          sandbox: { retentionMinutes: number };
        };
        assert.equal(agent.sandbox.retentionMinutes, 0);
        const versions = await hosted.request(
          `${projectPath}/agents/${agent.id}/versions`,
        );
        const first = (
          (await versions.json()) as { data: { config: { sandbox: object } }[] }
        ).data[0]!.config;
        const republished = await hosted.request(
          `${projectPath}/agents/${agent.id}/versions`,
          jsonRequest(
            { ...first, sandbox: { ...first.sandbox, retentionMinutes: 45 } },
            "retention-version-2",
          ),
        );
        assert.equal(republished.status, 201, await republished.clone().text());
        assert.equal(
          (
            (await republished.json()) as {
              config: { sandbox: { retentionMinutes: number } };
            }
          ).config.sandbox.retentionMinutes,
          45,
        );

        const incompatible = await hosted.request(
          `${projectPath}/agents`,
          jsonRequest(
            {
              name: "Retention coordinator",
              initialConfig: {
                ...first,
                delegates: [
                  {
                    agentId: agent.id,
                    key: "extract",
                    description: "Extract the input.",
                    maxParallel: 1,
                  },
                ],
              },
            },
            "retention-mismatch",
          ),
        );
        assert.equal(incompatible.status, 400);
        assert.match(await incompatible.text(), /retention must also match/u);

        const boxdCreated = await hosted.request(
          `${projectPath}/sandbox-providers`,
          jsonRequest(
            {
              key: "integration-boxd",
              displayName: "boxd",
              apiKey: "boxd-test-secret",
              providerType: "boxd",
            },
            "boxd-create",
          ),
        );
        assert.equal(boxdCreated.status, 201);
        const boxdProvider = (await boxdCreated.json()) as {
          id: string;
          providerType: string;
          target: string;
        };
        assert.equal(boxdProvider.target, "fra");
        assert.equal(boxdProvider.providerType, "boxd");
        assert.doesNotMatch(JSON.stringify(boxdProvider), /boxd-test-secret/u);
        const url = `${projectPath}/sandbox-providers/${boxdProvider.id}`;
        const rotated = await hosted.request(url + "/credential", {
          ...jsonRequest({ apiKey: "boxd-rotated-secret" }, "boxd-rotate"),
          method: "PUT",
        });
        assert.equal(rotated.status, 200);
        const invalid = await hosted.request(url + "/configuration", {
          ...jsonRequest(
            { target: "all", restrictedEgress: {} },
            "boxd-bad-target",
          ),
          method: "PUT",
        });
        assert.equal(invalid.status, 400);
        const resetTarget = await hosted.request(url + "/configuration", {
          ...jsonRequest(
            { target: null, restrictedEgress: {} },
            "boxd-default-target",
          ),
          method: "PUT",
        });
        assert.equal(resetTarget.status, 200);
        assert.equal(
          ((await resetTarget.json()) as { target: string }).target,
          "fra",
        );
        const newYork = await hosted.request(url + "/configuration", {
          ...jsonRequest(
            { target: "nyc", restrictedEgress: {} },
            "boxd-new-york",
          ),
          method: "PUT",
        });
        assert.equal(newYork.status, 200);
        assert.equal(
          ((await newYork.json()) as { target: string }).target,
          "nyc",
        );
        const catalog = await hosted.request(url + "/snapshots");
        assert.deepEqual(await catalog.json(), {
          providerType: "boxd",
          providerId: boxdProvider.id,
          data: BOXD_MACHINE_PRESETS,
        });
        for (const capability of ["browser", "shell"] as const) {
          const response = await hosted.request(
            `${projectPath}/agents`,
            jsonRequest(
              {
                key: "boxd-" + capability,
                name: "boxd " + capability,
                config: {
                  systemPrompt: "Work in a sandbox.",
                  modelPreset: baseModelPresetKey,
                  tools: [],
                  sandbox: {
                    enabled: true,
                    provider: "integration-boxd",
                    retentionMinutes: 15,
                    snapshotId: BOXD_MACHINE_PRESETS[0]!.id,
                    network: "none",
                    capabilities: [capability],
                  },
                  limits: { maxTurns: 32, timeoutMs: 60000 },
                },
              },
              "boxd-agent-" + capability,
            ),
          );
          assert.equal(response.status, 201, await response.text());
        }
        const unavailableSnapshotAgent = await hosted.request(
          `${projectPath}/agents`,
          jsonRequest(
            {
              key: "sandbox-agent-unavailable-snapshot",
              name: "Sandbox agent unavailable snapshot",
              config: {
                systemPrompt: "Use only an active Daytona snapshot.",
                modelPreset: baseModelPresetKey,
                tools: [],
                sandbox: {
                  enabled: true,
                  provider: "integration-daytona",
                  snapshotId: "78787878-7878-4787-8787-787878787878",
                  network: "none",
                  capabilities: ["filesystem_read", "shell"],
                },
                limits: { maxTurns: 32, timeoutMs: 60_000 },
              },
            },
            "sandbox-agent-unavailable-snapshot-1",
          ),
        );
        assert.equal(unavailableSnapshotAgent.status, 400);
        assert.match(
          await unavailableSnapshotAgent.text(),
          /not an active snapshot for this Daytona connection/u,
        );

        // Approval is audited and no response body carries a credential.
        const audit = await hosted.request(`${projectPath}/audit?limit=100`);
        const auditText = await audit.text();
        assert.match(auditText, /model_preset\.created/u);
        assert.doesNotMatch(
          auditText,
          /OPENROUTER_API_KEY|daytona-integration|boxd-rotated-secret|boxd-test-secret|apiKey|authorization/iu,
        );

        // A dedicated connection and preset, so removal cannot disturb the
        // agents and sessions later tests run on integration-preset-v1.
        const removablePresetKey = "removable-v1";
        const removableProviderCreated = await hosted.request(
          `${projectPath}/model-providers`,
          jsonRequest(
            {
              key: "integration-removable",
              displayName: "Integration removable",
              providerType: "openrouter",
              apiKey: "sk-integration-removable-secret",
            },
            "model-provider-removable-1",
          ),
        );
        assert.equal(removableProviderCreated.status, 201);
        const removable = (await removableProviderCreated.json()) as {
          id: string;
        };
        const removablePresetCreated = await hosted.request(
          `${projectPath}/model-presets`,
          jsonRequest(
            {
              key: removablePresetKey,
              displayName: "Integration removable preset",
              providerId: removable.id,
              model,
            },
            "model-preset-removable-1",
          ),
        );
        assert.equal(removablePresetCreated.status, 201);
        const removablePreset = (await removablePresetCreated.json()) as {
          id: string;
        };
        // Removing the connection is refused while a live preset routes through it.
        const removeInit = (key: string): RequestInit => ({
          method: "DELETE",
          headers: { "idempotency-key": key },
        });
        const removeBlocked = await hosted.request(
          `${projectPath}/model-providers/${removable.id}`,
          removeInit("model-provider-remove-1"),
        );
        assert.equal(
          removeBlocked.status,
          409,
          await removeBlocked.clone().text(),
        );
        assert.match(
          await removeBlocked.text(),
          /1 model preset still routes/u,
        );

        // Archiving the preset hides it from lists and from agent publication.
        const archived = await hosted.request(
          `${projectPath}/model-presets/${removablePreset.id}`,
          removeInit("model-preset-archive-1"),
        );
        assert.equal(archived.status, 200, await archived.clone().text());
        assert.deepEqual(await archived.json(), {
          id: removablePreset.id,
          key: removablePresetKey,
          archived: true,
        });
        const archivedReplay = await hosted.request(
          `${projectPath}/model-presets/${removablePreset.id}`,
          removeInit("model-preset-archive-1"),
        );
        assert.equal(
          archivedReplay.headers.get("idempotency-replayed"),
          "true",
        );
        assert.equal(
          (
            await hosted.request(
              `${projectPath}/model-presets/${removablePreset.id}`,
              removeInit("model-preset-archive-2"),
            )
          ).status,
          404,
        );
        const afterArchive = (await (
          await hosted.request(`${projectPath}/model-presets`)
        ).json()) as { data: { key: string }[] };
        assert.ok(
          !afterArchive.data.some((entry) => entry.key === removablePresetKey),
        );
        const publishArchived = await hosted.request(
          `${projectPath}/agents`,
          jsonRequest(
            {
              key: "archived-preset-agent",
              name: "Archived preset agent",
              config: {
                systemPrompt: "Answer questions.",
                modelPreset: removablePresetKey,
                tools: [],
                sandbox: disabledSandbox,
                limits: { maxTurns: 32, timeoutMs: 60_000 },
              },
            },
            "archived-preset-agent-1",
          ),
        );
        assert.equal(publishArchived.status, 400);
        // The key stays reserved: agent versions pin it by name.
        const reuseKey = await hosted.request(
          `${projectPath}/model-presets`,
          jsonRequest(
            {
              key: removablePresetKey,
              displayName: "Reused key",
              providerId: removable.id,
              model,
            },
            "model-preset-reuse-key",
          ),
        );
        assert.equal(reuseKey.status, 409);

        // With no live presets left, the connection can be removed.
        const removed = await hosted.request(
          `${projectPath}/model-providers/${removable.id}`,
          removeInit("model-provider-remove-2"),
        );
        assert.equal(removed.status, 200, await removed.clone().text());
        assert.deepEqual(await removed.json(), {
          id: removable.id,
          removed: true,
        });
        assert.equal(
          (
            await hosted.request(
              `${projectPath}/model-providers/${removable.id}`,
              removeInit("model-provider-remove-3"),
            )
          ).status,
          404,
        );
        const providersAfter = (await (
          await hosted.request(`${projectPath}/model-providers`)
        ).json()) as { data: { id: string }[] };
        assert.ok(
          !providersAfter.data.some((entry) => entry.id === removable.id),
        );
        const rotateRemoved = await hosted.request(
          `${projectPath}/model-providers/${removable.id}/credential`,
          {
            ...jsonRequest({ apiKey: "sk-after-removal" }, "rotate-removed-1"),
            method: "PUT",
          },
        );
        assert.equal(rotateRemoved.status, 404);
        const presetOnRemoved = await hosted.request(
          `${projectPath}/model-presets`,
          jsonRequest(
            {
              key: "on-removed-provider-v1",
              displayName: "On removed provider",
              providerId: removable.id,
              model,
            },
            "model-preset-on-removed-1",
          ),
        );
        assert.equal(presetOnRemoved.status, 404);
        // The credential is wiped, not merely hidden.
        const wiped = await pool.query<{
          fingerprint: string;
          archived: boolean;
        }>(
          `SELECT credential_fingerprint AS fingerprint,(archived_at IS NOT NULL) AS archived
           FROM oao.project_model_providers WHERE id=$1`,
          [removable.id],
        );
        assert.equal(wiped.rows[0]?.archived, true);
        assert.equal(wiped.rows[0]?.fingerprint, "0".repeat(64));
        // The provider key is free again.
        const recreated = await hosted.request(
          `${projectPath}/model-providers`,
          jsonRequest(
            {
              key: "integration-removable",
              displayName: "Integration removable again",
              providerType: "openrouter",
              apiKey: "sk-integration-provider-secret-2",
            },
            "model-provider-recreate-1",
          ),
        );
        assert.equal(recreated.status, 201, await recreated.clone().text());
      },
    );

    // Runs last: it adds a project that earlier subtests would list.
    await t.test(
      "an MCP connection is removed only once no agent uses it",
      async () => {
        const post = async <T>(
          path: string,
          body: Readonly<Record<string, unknown>>,
          key: string,
        ): Promise<T> => {
          const response = await app.request(
            `${projectPath}${path}`,
            jsonRequest(body, key),
          );
          assert.equal(response.status, path.endsWith("/discover") ? 200 : 201);
          return (await response.json()) as T;
        };
        const connection = async (
          name: string,
          origin: string,
          path: string,
          attempt = "",
        ) => {
          const server = await post<{ id: string }>(
            "/mcp-servers",
            {
              key: name,
              displayName: name,
              endpointUrl: `${origin}${path}`,
              transport: "streamable_http",
            },
            `${name}-server${attempt}`,
          );
          return server.id;
        };
        const credential = async (
          name: string,
          origin: string,
          prefix: string,
          attempt = "",
        ) => {
          const created = await post<{ id: string }>(
            "/mcp-credentials",
            {
              key: name,
              displayName: name,
              kind: "static_bearer",
              destination: { origin, pathPrefix: prefix },
              secret: `${name}-secret-value`,
            },
            `${name}-credential${attempt}`,
          );
          const policy = await post<{ id: string; latestVersionId: string }>(
            "/mcp-credential-policies",
            {
              key: `${name}-egress`,
              displayName: `${name} egress`,
              credentialId: created.id,
              exactOrigin: origin,
              pathPrefix: prefix,
            },
            `${name}-policy${attempt}`,
          );
          return { credentialId: created.id, policy };
        };

        // A dedicated connection, bound to an agent.
        const own = await credential(
          "removal-token",
          "https://removal.example.test",
          "/mcp",
        );
        const serverId = await connection(
          "removal-mcp",
          "https://removal.example.test",
          "/mcp",
        );
        const discovered = await post<{ latestVersionId: string }>(
          `/mcp-servers/${serverId}/discover`,
          { credentialPolicyVersionId: own.policy.latestVersionId },
          "unused",
        );
        const toolset = await post<{ id: string; latestVersionId: string }>(
          "/mcp-toolsets",
          {
            key: "removal-tools",
            displayName: "Removal tools",
            serverVersionId: discovered.latestVersionId,
            tools: [{ remoteToolName: "lookup_trace", approval: "always" }],
          },
          "removal-toolset",
        );
        const agent = await post<{ id: string }>(
          "/agents",
          {
            key: "removal-agent",
            name: "Removal agent",
            config: {
              systemPrompt: "Use the removal tools.",
              modelPreset: baseModelPresetKey,
              tools: [],
              mcpBindings: [
                {
                  toolsetVersionId: toolset.latestVersionId,
                  credentialPolicyVersionId: own.policy.latestVersionId,
                  namespace: "removal",
                },
              ],
              sandbox: disabledSandbox,
              limits: { maxTurns: 4, timeoutMs: 60_000 },
            },
          },
          "removal-agent",
        );

        const usage = (await (
          await app.request(`${projectPath}/mcp-servers/${serverId}/usage`)
        ).json()) as {
          agents: readonly { id: string }[];
          otherProjects: readonly unknown[];
          toolsets: readonly { id: string }[];
          credentialPolicies: readonly { id: string }[];
          credentials: readonly { id: string }[];
        };
        assert.deepEqual(
          usage.agents.map((entry) => entry.id),
          [agent.id],
        );
        assert.deepEqual(usage.otherProjects, []);
        assert.deepEqual(
          usage.toolsets.map((entry) => entry.id),
          [toolset.id],
        );
        assert.deepEqual(
          usage.credentialPolicies.map((entry) => entry.id),
          [own.policy.id],
        );
        assert.deepEqual(
          usage.credentials.map((entry) => entry.id),
          [own.credentialId],
        );

        const remove = (id: string, key: string, query = "") =>
          app.request(`${projectPath}/mcp-servers/${id}${query}`, {
            method: "DELETE",
            headers: { "idempotency-key": key },
          });
        const refused = await remove(serverId, "removal-refused-1");
        assert.equal(refused.status, 409);
        assert.match(
          ((await refused.json()) as { error: { message: string } }).error
            .message,
          /1 agent still uses this MCP server \(Removal agent\)/u,
        );

        // Archive the agent; an agent in another project still uses it.
        const archived = await app.request(
          `${projectPath}/agents/${agent.id}`,
          {
            method: "DELETE",
            headers: { "idempotency-key": "removal-archive" },
          },
        );
        assert.equal(archived.status, 200);
        const organizationId = integrationPrincipal.organizationId;
        const otherProject = randomUUID();
        const otherPrincipal = randomUUID();
        const otherAgent = randomUUID();
        const otherAgentVersion = randomUUID();
        const otherToolset = randomUUID();
        const otherToolsetVersion = randomUUID();
        await pool.query(
          "INSERT INTO oao.projects (organization_id,id,slug,name) VALUES ($1,$2,'removal-other','Removal other')",
          [organizationId, otherProject],
        );
        await pool.query(
          `INSERT INTO oao.principals (organization_id,project_id,id,kind,subject,scopes)
           VALUES ($1,$2,$3,'service','removal-other',ARRAY['*'])`,
          [organizationId, otherProject, otherPrincipal],
        );
        await pool.query(
          `INSERT INTO oao.mcp_toolsets (organization_id,project_id,id,toolset_key,display_name,created_by_principal_id)
           VALUES ($1,$2,$3,'removal-other-tools','Other tools',$4)`,
          [organizationId, otherProject, otherToolset, otherPrincipal],
        );
        await pool.query(
          `INSERT INTO oao.mcp_toolset_versions (
             organization_id,project_id,id,toolset_id,version,server_version_id,
             content_hash,created_by_principal_id
           ) VALUES ($1,$2,$3,$4,1,$5,$6,$7)`,
          [
            organizationId,
            otherProject,
            otherToolsetVersion,
            otherToolset,
            discovered.latestVersionId,
            createHash("sha256").update(otherToolsetVersion).digest(),
            otherPrincipal,
          ],
        );
        await pool.query(
          `INSERT INTO oao.mcp_toolset_version_tools (
             organization_id,project_id,toolset_version_id,server_version_id,
             remote_tool_name,approval
           ) VALUES ($1,$2,$3,$4,'lookup_trace','always')`,
          [
            organizationId,
            otherProject,
            otherToolsetVersion,
            discovered.latestVersionId,
          ],
        );
        await pool.query(
          `INSERT INTO oao.mcp_toolset_version_lifecycle (
             organization_id,project_id,toolset_version_id,updated_by_principal_id
           ) VALUES ($1,$2,$3,$4)`,
          [organizationId, otherProject, otherToolsetVersion, otherPrincipal],
        );
        await pool.query(
          `INSERT INTO oao.agent_definitions (organization_id,project_id,id,agent_key,name)
           VALUES ($1,$2,$3,'removal-other-agent','Other agent')`,
          [organizationId, otherProject, otherAgent],
        );
        await pool.query(
          `INSERT INTO oao.agent_versions (
             organization_id,project_id,id,agent_definition_id,version,config,
             content_hash,created_by_principal_id
           ) VALUES ($1,$2,$3,$4,1,'{}',$5,$6)`,
          [
            organizationId,
            otherProject,
            otherAgentVersion,
            otherAgent,
            createHash("sha256").update(otherAgentVersion).digest(),
            otherPrincipal,
          ],
        );
        await pool.query(
          `INSERT INTO oao.agent_version_mcp_bindings (
             organization_id,project_id,agent_version_id,toolset_version_id,
             credential_policy_version_id,namespace
           ) VALUES ($1,$2,$3,$4,$5,'removal')`,
          [
            organizationId,
            otherProject,
            otherAgentVersion,
            otherToolsetVersion,
            own.policy.latestVersionId,
          ],
        );
        await pool.query(
          "UPDATE oao.agent_definitions SET latest_version_id=$3 WHERE organization_id=$1 AND id=$2",
          [organizationId, otherAgent, otherAgentVersion],
        );
        const usedElsewhere = await remove(serverId, "removal-refused-2");
        assert.equal(usedElsewhere.status, 409);
        assert.match(
          ((await usedElsewhere.json()) as { error: { message: string } }).error
            .message,
          /in removal-other/u,
        );
        // The usage names the other project, except to a project key.
        const usageFor = async (headers: Record<string, string> = {}) =>
          (
            (await (
              await app.request(
                `${projectPath}/mcp-servers/${serverId}/usage`,
                {
                  headers,
                },
              )
            ).json()) as { otherProjects: readonly { slug: string }[] }
          ).otherProjects.map((project) => project.slug);
        assert.deepEqual(await usageFor(), ["removal-other"]);
        const usageKey = (await (
          await app.request(
            `${projectPath}/api-keys`,
            jsonRequest(
              { name: "Usage reader", scopes: ["mcp:read"], access: "project" },
              "removal-usage-key",
            ),
          )
        ).json()) as { id: string; secret: string };
        assert.deepEqual(
          await usageFor({ authorization: `Bearer ${usageKey.secret}` }),
          [],
        );
        await pool.query(
          "UPDATE oao.agent_definitions SET archived_at=clock_timestamp() WHERE organization_id=$1 AND id=$2",
          [organizationId, otherAgent],
        );

        const removed = await remove(serverId, "removal-1");
        assert.equal(removed.status, 200);
        const result = (await removed.json()) as {
          server: { status: string };
          revokedToolsetIds: readonly string[];
          revokedCredentialPolicyIds: readonly string[];
          revokedCredentialIds: readonly string[];
        };
        assert.equal(result.server.status, "revoked");
        assert.deepEqual(result.revokedToolsetIds, [toolset.id]);
        assert.deepEqual(result.revokedCredentialPolicyIds, [own.policy.id]);
        assert.deepEqual(result.revokedCredentialIds, [own.credentialId]);
        // A removed connection leaves every list.
        for (const [path, id] of [
          ["/mcp-servers", serverId],
          ["/mcp-credentials", own.credentialId],
          ["/mcp-credential-policies", own.policy.id],
          ["/mcp-toolsets", toolset.id],
        ] as const)
          assert.equal(
            (
              (await (await app.request(`${projectPath}${path}`)).json()) as {
                data: readonly { id: string }[];
              }
            ).data.some((entry) => entry.id === id),
            false,
            path,
          );
        const statuses = await pool.query<{ kind: string; status: string }>(
          `SELECT 'toolset' AS kind,status FROM oao.mcp_toolset_version_lifecycle
            WHERE organization_id=$1 AND toolset_version_id=$2
           UNION ALL
           SELECT 'other_toolset',status FROM oao.mcp_toolset_version_lifecycle
            WHERE organization_id=$1 AND toolset_version_id=$3
           UNION ALL
           SELECT 'policy',status FROM oao.mcp_credential_policy_version_lifecycle
            WHERE organization_id=$1 AND policy_version_id=$4
           ORDER BY 1`,
          [
            organizationId,
            toolset.latestVersionId,
            otherToolsetVersion,
            own.policy.latestVersionId,
          ],
        );
        assert.deepEqual(statuses.rows, [
          // Another project's toolset is left to that project; it is inert
          // because its server is revoked.
          { kind: "other_toolset", status: "active" },
          { kind: "policy", status: "revoked" },
          { kind: "toolset", status: "revoked" },
        ]);
        const credentialStatus = await pool.query<{ status: string }>(
          `SELECT lifecycle.status FROM oao.mcp_credentials credential
             JOIN oao.mcp_credential_version_lifecycle lifecycle
               ON lifecycle.organization_id=credential.organization_id
              AND lifecycle.credential_version_id=credential.active_version_id
            WHERE credential.organization_id=$1 AND credential.id=$2`,
          [organizationId, own.credentialId],
        );
        assert.equal(credentialStatus.rows[0]?.status, "revoked");
        assert.equal(
          (await app.request(`${projectPath}/mcp-servers/${serverId}/usage`))
            .status,
          404,
        );
        assert.equal(
          (
            await app.request(
              `${projectPath}/mcp-servers/${serverId}/discover`,
              jsonRequest({}, "unused"),
            )
          ).status,
          404,
        );
        // The same request replays; a new one finds nothing left to remove.
        assert.equal((await remove(serverId, "removal-1")).status, 200);
        assert.equal((await remove(serverId, "removal-2")).status, 404);

        // Its keys are free again: the connection can be added back.
        const again = await credential(
          "removal-token",
          "https://removal.example.test",
          "/mcp",
          "-again",
        );
        const againServer = await connection(
          "removal-mcp",
          "https://removal.example.test",
          "/mcp",
          "-again",
        );
        const againVersion = await post<{ latestVersionId: string }>(
          `/mcp-servers/${againServer}/discover`,
          { credentialPolicyVersionId: again.policy.latestVersionId },
          "unused",
        );
        await post(
          "/mcp-toolsets",
          {
            key: "removal-tools",
            displayName: "Removal tools",
            serverVersionId: againVersion.latestVersionId,
            tools: [{ remoteToolName: "lookup_trace", approval: "always" }],
          },
          "removal-toolset-again",
        );
        const toolsets = (
          (await (await app.request(`${projectPath}/mcp-toolsets`)).json()) as {
            data: readonly { key: string; serverId: string }[];
          }
        ).data.filter((entry) => entry.key === "removal-tools");
        assert.deepEqual(
          toolsets.map((entry) => entry.serverId),
          [againServer],
        );

        // A credential another live server still uses is kept.
        const shared = await credential(
          "removal-shared-token",
          "https://shared.example.test",
          "/",
        );
        const first = await connection(
          "removal-shared-a",
          "https://shared.example.test",
          "/a",
        );
        const second = await connection(
          "removal-shared-b",
          "https://shared.example.test",
          "/b",
        );
        const firstRemoved = (await (
          await remove(first, "removal-shared-a")
        ).json()) as {
          revokedCredentialPolicyIds: readonly string[];
          revokedCredentialIds: readonly string[];
        };
        assert.deepEqual(firstRemoved.revokedCredentialPolicyIds, []);
        assert.deepEqual(firstRemoved.revokedCredentialIds, []);
        // Removing the last server can keep the credential on request.
        const secondRemoved = (await (
          await remove(second, "removal-shared-b", "?keepCredentials=true")
        ).json()) as {
          revokedCredentialPolicyIds: readonly string[];
          revokedCredentialIds: readonly string[];
        };
        assert.deepEqual(secondRemoved.revokedCredentialPolicyIds, []);
        assert.deepEqual(secondRemoved.revokedCredentialIds, []);
        const sharedStatus = (
          (await (
            await app.request(`${projectPath}/mcp-credentials`)
          ).json()) as { data: readonly { id: string; status: string }[] }
        ).data.find((entry) => entry.id === shared.credentialId)?.status;
        assert.equal(sharedStatus, "active");

        // A discovery in flight while the server is removed cannot bring it
        // back, even when the tools changed.
        const raced = await credential(
          "removal-race-token",
          "https://race.example.test",
          "/mcp",
        );
        const racedServer = await connection(
          "removal-race",
          "https://race.example.test",
          "/mcp",
        );
        await post(
          `/mcp-servers/${racedServer}/discover`,
          { credentialPolicyVersionId: raced.policy.latestVersionId },
          "unused",
        );
        fakeDiscoveryHook = async () => {
          fakeDiscoveryHook = undefined;
          fakeMcpDiscoveryRevision += 1;
          assert.equal(
            (await remove(racedServer, "removal-race-1")).status,
            200,
          );
        };
        const resurrected = await app.request(
          `${projectPath}/mcp-servers/${racedServer}/discover`,
          jsonRequest(
            { credentialPolicyVersionId: raced.policy.latestVersionId },
            "unused",
          ),
        );
        assert.equal(resurrected.status, 409);
        const racedState = await pool.query<{
          versions: number;
          live: number;
        }>(
          `SELECT count(*)::int AS versions,
                  count(*) FILTER (WHERE lifecycle.status<>'revoked')::int AS live
             FROM oao.mcp_server_versions version
             JOIN oao.mcp_server_version_lifecycle lifecycle
               ON lifecycle.organization_id=version.organization_id
              AND lifecycle.server_version_id=version.id
            WHERE version.organization_id=$1 AND version.server_id=$2`,
          [organizationId, racedServer],
        );
        assert.deepEqual(racedState.rows[0], { versions: 1, live: 0 });

        // Publishing an agent with MCP bindings waits for a removal in the
        // same organization, so their checks cannot interleave.
        const locked = await credential(
          "removal-lock-token",
          "https://lock.example.test",
          "/mcp",
        );
        const lockedServer = await connection(
          "removal-lock",
          "https://lock.example.test",
          "/mcp",
        );
        const lockedVersion = await post<{ latestVersionId: string }>(
          `/mcp-servers/${lockedServer}/discover`,
          { credentialPolicyVersionId: locked.policy.latestVersionId },
          "unused",
        );
        const lockedToolset = await post<{ latestVersionId: string }>(
          "/mcp-toolsets",
          {
            key: "removal-lock-tools",
            displayName: "Lock tools",
            serverVersionId: lockedVersion.latestVersionId,
            tools: [{ remoteToolName: "lookup_trace", approval: "always" }],
          },
          "removal-lock-toolset",
        );
        const holder = await pool.connect();
        try {
          await holder.query("BEGIN");
          await holder.query(
            "SELECT pg_advisory_xact_lock(hashtextextended($1,0))",
            [`oao:mcp-bindings:${organizationId}`],
          );
          let settled = false;
          const publication = Promise.resolve(
            app.request(
              `${projectPath}/agents`,
              jsonRequest(
                {
                  key: "removal-lock-agent",
                  name: "Lock agent",
                  config: {
                    systemPrompt: "Use the lock tools.",
                    modelPreset: baseModelPresetKey,
                    tools: [],
                    mcpBindings: [
                      {
                        toolsetVersionId: lockedToolset.latestVersionId,
                        credentialPolicyVersionId:
                          locked.policy.latestVersionId,
                        namespace: "lock",
                      },
                    ],
                    sandbox: disabledSandbox,
                    limits: { maxTurns: 4, timeoutMs: 60_000 },
                  },
                },
                "removal-lock-agent",
              ),
            ),
          ).finally(() => {
            settled = true;
          });
          await new Promise((resolve) => setTimeout(resolve, 300));
          assert.equal(settled, false);
          await holder.query("COMMIT");
          assert.equal((await publication).status, 201);
        } finally {
          await holder.query("ROLLBACK").catch(() => undefined);
          holder.release();
        }
      },
    );

    await t.test(
      "session and run writes reject NUL characters and map Postgres encoding errors to 400",
      async () => {
        for (const [label, path, body, expectedMessage] of [
          [
            "session-nul-message",
            `${projectPath}/sessions`,
            { agentId, initialMessage: "Invoice\u0000PDF text" },
            "initialMessage must not contain NUL characters",
          ],
          [
            "session-nul-prompt-cache",
            `${projectPath}/sessions`,
            {
              agentId,
              initialMessage: "Shared\u0000prefix and rest",
              promptCache: { key: "nul-cache-key", prefixChars: 6 },
            },
            "initialMessage must not contain NUL characters",
          ],
          [
            "session-nul-title",
            `${projectPath}/sessions`,
            { agentId, title: "Title\u0000NUL", initialMessage: "Valid text" },
            "title must not contain NUL characters",
          ],
          [
            "run-nul-message",
            `${projectPath}/sessions/${sessionId}/runs`,
            { message: "Follow-up\u0000NUL" },
            "message must not contain NUL characters",
          ],
        ] as const) {
          const response = await app.request(path, jsonRequest(body, label));
          assert.equal(response.status, 400, label);
          const payload = (await response.json()) as {
            error: { code: string; message: string };
          };
          assert.equal(payload.error.code, "bad_request", label);
          assert.equal(payload.error.message, expectedMessage, label);
        }

        // Defense-in-depth: real PostgreSQL 22021 (text NUL) and 22P05 (jsonb
        // \u0000) errors inside a store transaction map to 400 bad_request.
        for (const [label, sql, params] of [
          ["pg-22021-text", "SELECT $1::text", ["raw\u0000nul"]],
          [
            "pg-22P05-jsonb",
            "SELECT $1::jsonb",
            [JSON.stringify({ message: "raw\u0000nul" })],
          ],
        ] as const) {
          await assert.rejects(
            () =>
              store.transaction(integrationPrincipal, undefined, async (tx) => {
                await tx.query(sql, [...params]);
              }),
            (error: unknown) => {
              assert.ok(error instanceof HttpApiError, label);
              assert.equal(error.code, "bad_request", label);
              assert.equal(error.status, 400, label);
              assert.equal(
                error.message,
                "Request contains unsupported characters",
                label,
              );
              return true;
            },
          );
        }
      },
    );
  },
);
