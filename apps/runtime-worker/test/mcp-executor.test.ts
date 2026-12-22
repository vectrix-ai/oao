import { FakeSandboxProvider } from "@oao/sandbox-daytona";
import {
  fauxAssistantMessage,
  fauxToolCall,
  type FauxResponseStep,
} from "@oao/models-openrouter";
import { startRuntimeWorker } from "../src/main.js";
import { exec } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { serve } from "@hono/node-server";
import {
  createApiApp,
  PostgresApiStore,
  PostgresRuntimeCommandPort,
} from "@oao/api";
import { DevelopmentAuthAdapter } from "@oao/auth-core";
import { downloadFileReference } from "@oao/sdk-js";
import { McpRemoteClient } from "@oao/mcp-remote";
import {
  registerFile,
  expireFileReferences,
  withTenantTransaction,
  grantFileDelivery,
} from "@oao/db-postgres";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { createPool, type PgPool } from "@oao/db-postgres";
import type {
  OrganizationId,
  ProjectId,
  PrincipalId,
  RunId,
} from "@oao/domain";
import {
  McpRemoteError,
  type McpConnectionDefinition,
  type McpCredentialMaterial,
  type McpRemotePort,
} from "@oao/mcp-remote";
import { ProviderCredentialCipher } from "@oao/provider-credentials";
import {
  createPostgresMcpToolExecutor,
  runtimeTesting,
} from "@oao/runtime-flue";

const databaseUrl = process.env.DATABASE_URL;
const testAdminDatabaseUrl =
  process.env.OAO_TEST_ADMIN_DATABASE_URL ?? databaseUrl;
const cipher = new ProviderCredentialCipher(Buffer.alloc(32, 9));

function uuid(label: string): string {
  return runtimeTesting.eventUuid(`mcp-executor-test:${label}`);
}

function hash(label: string): Buffer {
  return createHash("sha256").update(label).digest();
}

const inputSchema = {
  type: "object" as const,
  properties: { traceId: { type: "string" }, fileId: { type: "string" } },
  required: ["traceId"],
  additionalProperties: false,
};

interface Fixture {
  readonly tenant: {
    readonly organizationId: OrganizationId;
    readonly projectId: ProjectId;
    readonly sessionId: string;
    readonly runId: RunId;
    readonly flueToolCallId: string;
  };
  readonly tool: Parameters<
    ReturnType<typeof createPostgresMcpToolExecutor>["execute"]
  >[1];
  readonly credentialVersionId: string;
  readonly toolCallId: string;
}

interface FixtureOptions {
  readonly agent?: boolean;
  readonly endpointUrl?: string;
  readonly policyOrigin?: string;
  readonly policyPathPrefix?: string;
  /** Null stores a credential the destination migration could not pin. */
  readonly destination?: {
    readonly origin: string;
    readonly pathPrefix: string;
  } | null;
  /** Stores an OAuth client-credentials credential for the endpoint. */
  readonly oauth?: boolean;
  readonly forwardCallContext?: boolean;
}

/** Seeds one bound MCP tool and one run the executor may call it for. */
async function seedMcpCall(
  admin: PgPool,
  label: string,
  options: FixtureOptions = {},
): Promise<Fixture> {
  const organizationId = uuid(`${label}:org`) as OrganizationId;
  const projectId = uuid(`${label}:project`) as ProjectId;
  const principalId = uuid(`${label}:principal`) as PrincipalId;
  const ids = {
    server: uuid(`${label}:server`),
    serverVersion: uuid(`${label}:server-version`),
    credential: uuid(`${label}:credential`),
    credentialVersion: uuid(`${label}:credential-version`),
    policy: uuid(`${label}:policy`),
    policyVersion: uuid(`${label}:policy-version`),
    toolset: uuid(`${label}:toolset`),
    toolsetVersion: uuid(`${label}:toolset-version`),
    agent: uuid(`${label}:agent`),
    agentVersion: uuid(`${label}:agent-version`),
    thread: uuid(`${label}:thread`),
    session: uuid(`${label}:session`),
    run: uuid(`${label}:run`) as RunId,
  };
  const endpointUrl = options.endpointUrl ?? "https://mcp.example.test/mcp";
  const destination =
    options.destination === undefined
      ? { origin: "https://mcp.example.test", pathPrefix: "/mcp" }
      : options.destination;
  const flueToolCallId = `flue-${label}`;
  const toolCallId = runtimeTesting.eventUuid(
    `tool:${ids.run}:${flueToolCallId}`,
  );
  const encrypted = cipher.encrypt(`secret-for-${label}`, {
    organizationId,
    providerId: ids.credential,
    providerType: "mcp",
    keyVersion: 1,
  });
  const query = (sql: string, values: readonly unknown[]) =>
    admin.query(sql, [...values]);

  await query(
    "INSERT INTO oao.organizations (id,slug,name) VALUES ($1,$2,$3)",
    [organizationId, `mcp-exec-${label}`, `MCP executor ${label}`],
  );
  await query(
    "INSERT INTO oao.projects (organization_id,id,slug,name) VALUES ($1,$2,$3,$4)",
    [organizationId, projectId, `mcp-exec-${label}`, `MCP executor ${label}`],
  );
  await query(
    `INSERT INTO oao.principals (organization_id,project_id,id,kind,subject,scopes)
     VALUES ($1,$2,$3,'service',$4,ARRAY['*'])`,
    [organizationId, projectId, principalId, `mcp-exec-${label}`],
  );
  await query(
    `INSERT INTO oao.mcp_servers (organization_id,id,server_key,display_name,created_by_principal_id)
     VALUES ($1,$2,'trace-server','Trace server',$3)`,
    [organizationId, ids.server, principalId],
  );
  await query(
    `INSERT INTO oao.mcp_server_versions (
       organization_id,id,server_id,version,endpoint_url,transport,content_hash,
       created_by_principal_id
     ) VALUES ($1,$2,$3,1,$4,'streamable_http',$5,$6)`,
    [
      organizationId,
      ids.serverVersion,
      ids.server,
      endpointUrl,
      hash(`${label}:server`),
      principalId,
    ],
  );
  await query(
    `INSERT INTO oao.mcp_server_version_lifecycle (organization_id,server_version_id,updated_by_principal_id)
     VALUES ($1,$2,$3)`,
    [organizationId, ids.serverVersion, principalId],
  );
  await query(
    `INSERT INTO oao.mcp_server_version_tools (
       organization_id,server_version_id,remote_tool_name,description,input_schema,schema_hash
     ) VALUES ($1,$2,'lookup_trace','Look up a trace.',$3,$4)`,
    [organizationId, ids.serverVersion, inputSchema, hash(`${label}:schema`)],
  );
  await query(
    "UPDATE oao.mcp_servers SET latest_version_id=$3 WHERE organization_id=$1 AND id=$2",
    [organizationId, ids.server, ids.serverVersion],
  );
  const kind = options.oauth ? "oauth_client_credentials" : "static_bearer";
  await query(
    `INSERT INTO oao.mcp_credentials (
       organization_id,id,credential_key,display_name,credential_kind,header_name,
       created_by_principal_id
     ) VALUES ($1,$2,'trace-token','Trace token',$3,NULL,$4)`,
    [organizationId, ids.credential, kind, principalId],
  );
  await query(
    `INSERT INTO oao.mcp_credential_versions (
       organization_id,id,credential_id,version,credential_kind,encrypted_secret,
       encryption_nonce,encryption_tag,encryption_key_version,credential_fingerprint,
       destination_origin,destination_path_prefix,oauth_issuer,oauth_token_endpoint,
       oauth_client_id,oauth_token_endpoint_auth_method,oauth_scope,oauth_resource,
       oauth_resource_metadata_url,oauth_send_resource,created_by_principal_id
     ) VALUES ($1,$2,$3,1,$4,$5,$6,$7,1,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)`,
    [
      organizationId,
      ids.credentialVersion,
      ids.credential,
      kind,
      encrypted.ciphertext,
      encrypted.nonce,
      encrypted.tag,
      encrypted.fingerprint,
      destination?.origin ?? null,
      destination?.pathPrefix ?? null,
      ...(options.oauth
        ? [
            "https://auth.example.test",
            "https://auth.example.test/oauth2/token",
            "client_trace",
            "client_secret_post",
            "traces:read",
            endpointUrl,
            "https://mcp.example.test/.well-known/oauth-protected-resource/mcp",
            true,
          ]
        : [null, null, null, null, null, null, null, null]),
      principalId,
    ],
  );
  await query(
    `INSERT INTO oao.mcp_credential_version_lifecycle (organization_id,credential_version_id,updated_by_principal_id)
     VALUES ($1,$2,$3)`,
    [organizationId, ids.credentialVersion, principalId],
  );
  await query(
    "UPDATE oao.mcp_credentials SET active_version_id=$3 WHERE organization_id=$1 AND id=$2",
    [organizationId, ids.credential, ids.credentialVersion],
  );
  // Policies are written directly so a policy outside the destination can
  // exist, as one could have before destinations were pinned.
  await query(
    `INSERT INTO oao.mcp_credential_policies (organization_id,id,policy_key,display_name,created_by_principal_id)
     VALUES ($1,$2,'trace-egress','Trace egress',$3)`,
    [organizationId, ids.policy, principalId],
  );
  await query(
    `INSERT INTO oao.mcp_credential_policy_versions (
       organization_id,id,policy_id,version,credential_id,exact_origin,path_prefix,
       timeout_ms,maximum_response_bytes,forward_call_context,content_hash,
       created_by_principal_id
     ) VALUES ($1,$2,$3,1,$4,$5,$6,10000,65536,$7,$8,$9)`,
    [
      organizationId,
      ids.policyVersion,
      ids.policy,
      ids.credential,
      options.policyOrigin ?? "https://mcp.example.test",
      options.policyPathPrefix ?? "/mcp",
      options.forwardCallContext ?? false,
      hash(`${label}:policy`),
      principalId,
    ],
  );
  await query(
    `INSERT INTO oao.mcp_credential_policy_version_lifecycle (organization_id,policy_version_id,updated_by_principal_id)
     VALUES ($1,$2,$3)`,
    [organizationId, ids.policyVersion, principalId],
  );
  await query(
    "UPDATE oao.mcp_credential_policies SET latest_version_id=$3 WHERE organization_id=$1 AND id=$2",
    [organizationId, ids.policy, ids.policyVersion],
  );
  await query(
    `INSERT INTO oao.mcp_toolsets (organization_id,project_id,id,toolset_key,display_name,created_by_principal_id)
     VALUES ($1,$2,$3,'trace-tools','Trace tools',$4)`,
    [organizationId, projectId, ids.toolset, principalId],
  );
  await query(
    `INSERT INTO oao.mcp_toolset_versions (
       organization_id,project_id,id,toolset_id,version,server_version_id,content_hash,
       created_by_principal_id
     ) VALUES ($1,$2,$3,$4,1,$5,$6,$7)`,
    [
      organizationId,
      projectId,
      ids.toolsetVersion,
      ids.toolset,
      ids.serverVersion,
      hash(`${label}:toolset`),
      principalId,
    ],
  );
  await query(
    `INSERT INTO oao.mcp_toolset_version_tools (
       organization_id,project_id,toolset_version_id,server_version_id,remote_tool_name,approval
     ) VALUES ($1,$2,$3,$4,'lookup_trace',$5)`,
    [
      organizationId,
      projectId,
      ids.toolsetVersion,
      ids.serverVersion,
      options.agent ? "always" : "never",
    ],
  );
  await query(
    `INSERT INTO oao.mcp_toolset_version_lifecycle (
       organization_id,project_id,toolset_version_id,updated_by_principal_id
     ) VALUES ($1,$2,$3,$4)`,
    [organizationId, projectId, ids.toolsetVersion, principalId],
  );
  const binding = {
    toolsetVersionId: ids.toolsetVersion,
    credentialPolicyVersionId: ids.policyVersion,
    namespace: "traces",
  };
  const config = {
    systemPrompt: "Use the trace tool.",
    modelPreset: "local-default",
    tools: [],
    mcpBindings: [binding],
    sandbox: options.agent
      ? {
          enabled: true,
          provider: "test-daytona",
          snapshotId: uuid(label + "-sandbox"),
          network: "none",
          capabilities: ["filesystem_read"],
        }
      : { enabled: false },
    limits: { maxTurns: 4, timeoutMs: 10_000 },
  };
  await query(
    `INSERT INTO oao.agent_definitions (organization_id,project_id,id,agent_key,name)
     VALUES ($1,$2,$3,'trace-agent','Trace agent')`,
    [organizationId, projectId, ids.agent],
  );
  await query(
    `INSERT INTO oao.agent_versions (
       organization_id,project_id,id,agent_definition_id,version,config,content_hash,
       created_by_principal_id
     ) VALUES ($1,$2,$3,$4,1,$5,$6,$7)`,
    [
      organizationId,
      projectId,
      ids.agentVersion,
      ids.agent,
      config,
      hash(`${label}:agent`),
      principalId,
    ],
  );
  await query(
    `INSERT INTO oao.agent_version_mcp_bindings (
       organization_id,project_id,agent_version_id,toolset_version_id,
       credential_policy_version_id,namespace
     ) VALUES ($1,$2,$3,$4,$5,'traces')`,
    [
      organizationId,
      projectId,
      ids.agentVersion,
      ids.toolsetVersion,
      ids.policyVersion,
    ],
  );
  await query(
    "INSERT INTO oao.threads (organization_id,project_id,id,title) VALUES ($1,$2,$3,'MCP executor')",
    [organizationId, projectId, ids.thread],
  );
  await query(
    `INSERT INTO oao.sessions (organization_id,project_id,id,thread_id,agent_version_id)
     VALUES ($1,$2,$3,$4,$5)`,
    [organizationId, projectId, ids.session, ids.thread, ids.agentVersion],
  );
  await query(
    `INSERT INTO oao.session_mcp_bindings (
       organization_id,project_id,session_id,agent_version_id,toolset_version_id,
       credential_policy_version_id,namespace
     ) VALUES ($1,$2,$3,$4,$5,$6,'traces')`,
    [
      organizationId,
      projectId,
      ids.session,
      ids.agentVersion,
      ids.toolsetVersion,
      ids.policyVersion,
    ],
  );
  await query(
    `INSERT INTO oao.runs (
       organization_id,project_id,id,thread_id,session_id,agent_version_id,
       created_by_principal_id,idempotency_key,input_public
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [
      organizationId,
      projectId,
      ids.run,
      ids.thread,
      ids.session,
      ids.agentVersion,
      principalId,
      `run-key-${label}`,
      { message: "Look up trace-1." },
    ],
  );
  if (!options.agent)
    await query(
      `INSERT INTO oao.tool_calls (organization_id,project_id,id,run_id,tool_name)
     VALUES ($1,$2,$3,$4,'mcp__traces__lookup_trace')`,
      [organizationId, projectId, toolCallId, ids.run],
    );
  return {
    tenant: {
      organizationId,
      projectId,
      sessionId: ids.session,
      runId: ids.run,
      flueToolCallId,
    },
    tool: {
      serverVersionId: ids.serverVersion,
      toolsetVersionId: ids.toolsetVersion,
      credentialPolicyVersionId: ids.policyVersion,
      namespace: "traces",
      remoteToolName: "lookup_trace",
      name: "mcp__traces__lookup_trace",
      description: "Look up a trace.",
      approval: "never",
      inputSchema,
      outputSchema: null,
      timeoutMs: 10_000,
      maximumResponseBytes: 65_536,
    },
    credentialVersionId: ids.credentialVersion,
    toolCallId,
  };
}

function recordingRemote(
  failures: {
    readonly prepare?: Error;
    readonly call?: Error;
  } = {},
): {
  readonly remote: McpRemotePort;
  readonly calls: McpConnectionDefinition[];
  readonly prepared: McpCredentialMaterial[];
  readonly preparedTimeouts: (number | undefined)[];
} {
  const calls: McpConnectionDefinition[] = [];
  const prepared: McpCredentialMaterial[] = [];
  const preparedTimeouts: (number | undefined)[] = [];
  return {
    calls,
    prepared,
    preparedTimeouts,
    remote: {
      discover: () => Promise.reject(new Error("discovery is not expected")),
      discoverAuthorization: () =>
        Promise.reject(new Error("discovery is not expected")),
      testCredential: () => Promise.reject(new Error("tests are not expected")),
      prepareCredential: (credential, _signal, timeoutMs) => {
        prepared.push(credential);
        preparedTimeouts.push(timeoutMs);
        return failures.prepare
          ? Promise.reject(failures.prepare)
          : Promise.resolve();
      },
      call: (connection) => {
        calls.push(connection);
        if (failures.call) return Promise.reject(failures.call);
        return Promise.resolve({
          content: '{"found":true}',
          isError: false,
          responseBytes: 14,
        });
      },
    },
  };
}

async function attempt(
  admin: PgPool,
  fixture: Fixture,
): Promise<{ state: string; safe_error_code: string | null } | undefined> {
  const result = await admin.query<{
    state: string;
    safe_error_code: string | null;
  }>(
    `SELECT state,safe_error_code FROM oao.mcp_call_attempts
      WHERE organization_id=$1 AND project_id=$2 AND tool_call_id=$3`,
    [
      fixture.tenant.organizationId,
      fixture.tenant.projectId,
      fixture.toolCallId,
    ],
  );
  return result.rows[0];
}

test(
  "the MCP executor sends a credential only inside its pinned destination",
  { skip: databaseUrl ? false : "DATABASE_URL is required" },
  async (t) => {
    assert.ok(databaseUrl);
    assert.ok(testAdminDatabaseUrl);
    const admin = createPool(testAdminDatabaseUrl);
    const pool = createPool(databaseUrl);
    t.after(async () => {
      await pool.end();
      await admin.end();
    });
    const run = suffix(t.name);

    await t.test("a policy inside the destination executes", async () => {
      const fixture = await seedMcpCall(admin, `${run}-inside`);
      const { remote, calls } = recordingRemote();
      const executor = createPostgresMcpToolExecutor({
        pool,
        credentialCipher: cipher,
        remote,
      });
      const result = await executor.execute(fixture.tenant, fixture.tool, {
        traceId: "trace-1",
      });
      assert.deepEqual(result, { content: '{"found":true}', isError: false });
      assert.equal(calls.length, 1);
      assert.deepEqual(calls[0]?.credentialDestination, {
        origin: "https://mcp.example.test",
        pathPrefix: "/mcp",
      });
      assert.deepEqual(calls[0]?.credential, {
        kind: "static_bearer",
        secret: `secret-for-${run}-inside`,
      });
      // Call context is opt-in per policy version.
      assert.equal(calls[0]?.context, undefined);
      const attempt = await admin.query<{
        state: string;
        credential_version_id: string;
      }>(
        `SELECT state,credential_version_id FROM oao.mcp_call_attempts
          WHERE organization_id=$1 AND project_id=$2 AND tool_call_id=$3`,
        [
          fixture.tenant.organizationId,
          fixture.tenant.projectId,
          fixture.toolCallId,
        ],
      );
      assert.deepEqual(attempt.rows, [
        {
          state: "completed",
          credential_version_id: fixture.credentialVersionId,
        },
      ]);
    });

    for (const [name, options] of [
      [
        "another origin",
        {
          endpointUrl: "https://attacker.example.test/mcp",
          policyOrigin: "https://attacker.example.test",
        },
      ],
      [
        "a broader path",
        {
          endpointUrl: "https://mcp.example.test/admin",
          policyPathPrefix: "/",
        },
      ],
      [
        "a sibling path sharing a string prefix",
        {
          endpointUrl: "https://mcp.example.test/mcpx",
          policyPathPrefix: "/mcpx",
        },
      ],
    ] as const)
      await t.test(`a policy for ${name} is refused`, async () => {
        const fixture = await seedMcpCall(
          admin,
          `${run}-${name.replaceAll(" ", "-")}`,
          options,
        );
        const { remote, calls } = recordingRemote();
        const executor = createPostgresMcpToolExecutor({
          pool,
          credentialCipher: cipher,
          remote,
        });
        await assert.rejects(
          executor.execute(fixture.tenant, fixture.tool, {
            traceId: "trace-1",
          }),
          /no longer active/u,
        );
        assert.equal(calls.length, 0);
      });

    await t.test(
      "a credential the migration could not pin keeps its existing policy",
      async () => {
        const fixture = await seedMcpCall(admin, `${run}-legacy`, {
          endpointUrl: "https://legacy.example.test/mcp",
          policyOrigin: "https://legacy.example.test",
          destination: null,
        });
        const { remote, calls } = recordingRemote();
        const executor = createPostgresMcpToolExecutor({
          pool,
          credentialCipher: cipher,
          remote,
        });
        await executor.execute(fixture.tenant, fixture.tool, {
          traceId: "trace-1",
        });
        assert.equal(calls.length, 1);
        assert.equal(calls[0]?.credentialDestination, undefined);
      },
    );
  },
);

/** A per-process label so reruns against one database never collide. */
function suffix(name: string): string {
  return createHash("sha256")
    .update(`${name}:${process.pid}:${Date.now()}`)
    .digest("hex")
    .slice(0, 10);
}

test(
  "the MCP executor obtains an OAuth token before it records the call attempt",
  { skip: databaseUrl ? false : "DATABASE_URL is required" },
  async (t) => {
    assert.ok(databaseUrl);
    assert.ok(testAdminDatabaseUrl);
    const admin = createPool(testAdminDatabaseUrl);
    const pool = createPool(databaseUrl);
    t.after(async () => {
      await pool.end();
      await admin.end();
    });
    const run = suffix(t.name);

    await t.test(
      "the pinned OAuth version reaches the remote client",
      async () => {
        const fixture = await seedMcpCall(admin, `${run}-oauth`, {
          oauth: true,
        });
        const { remote, calls, prepared, preparedTimeouts } = recordingRemote();
        const executor = createPostgresMcpToolExecutor({
          pool,
          credentialCipher: cipher,
          remote,
        });
        await executor.execute(fixture.tenant, fixture.tool, {
          traceId: "trace-1",
        });
        const expected = {
          kind: "oauth_client_credentials",
          organizationId: fixture.tenant.organizationId,
          credentialVersionId: fixture.credentialVersionId,
          issuer: "https://auth.example.test",
          tokenEndpoint: "https://auth.example.test/oauth2/token",
          clientId: "client_trace",
          clientSecret: `secret-for-${run}-oauth`,
          tokenEndpointAuthMethod: "client_secret_post",
          scope: "traces:read",
          resource: "https://mcp.example.test/mcp",
          resourceMetadataUrl:
            "https://mcp.example.test/.well-known/oauth-protected-resource/mcp",
          sendResource: true,
        };
        assert.deepEqual(prepared, [expected]);
        // The token request respects the policy timeout.
        assert.deepEqual(preparedTimeouts, [10_000]);
        assert.deepEqual(calls[0]?.credential, expected);
        assert.deepEqual(await attempt(admin, fixture), {
          state: "completed",
          safe_error_code: null,
        });
      },
    );

    await t.test(
      "a refused token is a failed attempt that never reached the MCP server",
      async () => {
        const fixture = await seedMcpCall(admin, `${run}-token-refused`, {
          oauth: true,
        });
        const { remote, calls } = recordingRemote({
          prepare: new McpRemoteError(
            "credential_token_failed",
            "The authorization server refused the token request (invalid_client)",
          ),
        });
        const executor = createPostgresMcpToolExecutor({
          pool,
          credentialCipher: cipher,
          remote,
        });
        await assert.rejects(
          executor.execute(fixture.tenant, fixture.tool, {
            traceId: "trace-1",
          }),
          /invalid_client/u,
        );
        assert.equal(calls.length, 0);
        assert.deepEqual(await attempt(admin, fixture), {
          state: "failed",
          safe_error_code: "credential_token_failed",
        });
        const event = await admin.query<{
          payload: { errorCode?: string };
        }>(
          `SELECT public_payload AS payload FROM oao.product_events
            WHERE organization_id=$1 AND project_id=$2
              AND event_kind='mcp.call_failed' AND aggregate_id=$3`,
          [
            fixture.tenant.organizationId,
            fixture.tenant.projectId,
            fixture.toolCallId,
          ],
        );
        assert.equal(
          event.rows[0]?.payload.errorCode,
          "credential_token_failed",
        );
        // The failed attempt is never replayed.
        await assert.rejects(
          createPostgresMcpToolExecutor({
            pool,
            credentialCipher: cipher,
            remote: recordingRemote().remote,
          }).execute(fixture.tenant, fixture.tool, { traceId: "trace-1" }),
          /already been executed/u,
        );
      },
    );

    await t.test(
      "a credential the MCP server rejects is recorded with its safe code",
      async () => {
        const fixture = await seedMcpCall(admin, `${run}-rejected`, {
          oauth: true,
        });
        const { remote } = recordingRemote({
          call: new McpRemoteError(
            "credential_rejected",
            "The MCP server rejected the credential",
          ),
        });
        const executor = createPostgresMcpToolExecutor({
          pool,
          credentialCipher: cipher,
          remote,
        });
        await assert.rejects(
          executor.execute(fixture.tenant, fixture.tool, {
            traceId: "trace-1",
          }),
          /rejected the credential/u,
        );
        assert.deepEqual(await attempt(admin, fixture), {
          state: "failed",
          safe_error_code: "credential_rejected",
        });
      },
    );
  },
);

test(
  "the MCP executor forwards call context only for a policy that opts in",
  { skip: databaseUrl ? false : "DATABASE_URL is required" },
  async (t) => {
    assert.ok(databaseUrl);
    assert.ok(testAdminDatabaseUrl);
    const admin = createPool(testAdminDatabaseUrl);
    const pool = createPool(databaseUrl);
    t.after(async () => {
      await pool.end();
      await admin.end();
    });
    const run = suffix(t.name);
    const contexts = [];
    for (const label of [`${run}-first`, `${run}-second`]) {
      const fixture = await seedMcpCall(admin, label, {
        forwardCallContext: true,
      });
      const { remote, calls } = recordingRemote();
      await createPostgresMcpToolExecutor({
        pool,
        credentialCipher: cipher,
        remote,
      }).execute(fixture.tenant, fixture.tool, { traceId: "trace-1" });
      assert.deepEqual(calls[0]?.context, {
        organizationId: fixture.tenant.organizationId,
        projectId: fixture.tenant.projectId,
        call: {
          sessionId: fixture.tenant.sessionId,
          runId: fixture.tenant.runId,
          // The derived OAO tool-call ID, never Flue's own.
          toolCallId: fixture.toolCallId,
          runKeySha256: createHash("sha256")
            .update(`run-key-${label}`)
            .digest("hex"),
        },
      });
      contexts.push(calls[0]!.context!);
    }
    // Runs created with different idempotency keys carry different hashes.
    assert.notEqual(
      contexts[0]!.call!.runKeySha256,
      contexts[1]!.call!.runKeySha256,
    );
  },
);

test(
  "live workspace files reach only the authorized MCP invocation before backup",
  { skip: !databaseUrl },
  async (t) => {
    assert.ok(databaseUrl && testAdminDatabaseUrl);
    const admin = createPool(testAdminDatabaseUrl);
    const pool = createPool(databaseUrl);
    const dir = await mkdtemp(join(tmpdir(), "oao-reference-"));
    const app = createApiApp({
      store: new PostgresApiStore(pool, "synthetic-api-key-pepper"),
      auth: new DevelopmentAuthAdapter(),
      runtimeCommands: new PostgresRuntimeCommandPort(),
    });
    const api = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
    await once(api, "listening");
    const addr = api.address();
    assert.ok(addr && typeof addr === "object");
    const apiOrigin = `http://127.0.0.1:${addr.port}`;
    t.after(async () => {
      api.close();
      await rm(dir, { recursive: true, force: true });
      await Promise.all([pool.end(), admin.end()]);
    });
    const sandbox = {
      exec: async (command: string) => {
        const output = await promisify(exec)(command, { cwd: dir });
        return { ...output, exitCode: 0 };
      },
    };
    const fixtures = [
      Buffer.from(
        Array.from(
          { length: 5000 },
          (_, i) => `item-${String(i).padStart(5, "0")}\n`,
        ).join(""),
      ),
      Buffer.from(Array.from({ length: 256 }, (_, i) => i)),
    ];
    assert.ok(fixtures[0]!.length >= 45242);
    for (const bytes of fixtures) {
      const label = suffix(t.name + bytes.length);
      const { tenant, tool, toolCallId } = await seedMcpCall(admin, label);
      await admin.query("UPDATE oao.runs SET state='running' WHERE id=$1", [
        tenant.runId,
      ]);
      const path = "report.dat";
      const original = { ...tenant, registrationId: uuid(label) };
      const read = () =>
        runtimeTesting.readWorkspaceFile(sandbox, path, 10485760);
      await writeFile(join(dir, path), bytes);
      const ref = await registerFile(pool, original, 1440, read);
      assert.ok(ref);
      assert.equal(
        ref.sha256,
        createHash("sha256").update(bytes).digest("hex"),
      );
      assert.equal(ref.sizeBytes, bytes.length);
      assert.ok(JSON.stringify(ref).length < 512);
      await writeFile(join(dir, path), "edited");
      const changed = await registerFile(
        pool,
        { ...tenant, registrationId: uuid(label + "-edit") },
        1440,
        read,
      );
      assert.ok(changed);
      assert.notEqual(changed.fileId, ref.fileId);
      await rm(join(dir, path));
      assert.deepEqual(await registerFile(pool, original, 1440, read), ref);
      const args = { traceId: "test", fileId: ref.fileId };
      let received = 0;
      let token = "";
      const receiver = createServer(async (req, res) => {
        if (req.method !== "POST") {
          res.writeHead(405).end();
          return;
        }
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const rpc = JSON.parse(Buffer.concat(chunks).toString()) as {
          id?: number;
          method: string;
          params: { protocolVersion: string; arguments: typeof args };
        };
        const grant = req.headers["x-oao-file-token"];
        if (rpc.method !== "tools/call") assert.equal(grant, undefined);
        if (rpc.id === undefined) {
          res.writeHead(202).end();
          return;
        }
        if (rpc.method === "tools/call") {
          assert.deepEqual(rpc.params.arguments, args);
          assert.equal(typeof grant, "string");
          token = String(grant);
          const fetchFile = (fileId: string) =>
            downloadFileReference({ apiOrigin, fileId, token });
          await assert.rejects(fetchFile(changed.fileId), /unavailable/);
          for (let i = 0; i < 2; i++) {
            const downloaded = await fetchFile(ref.fileId);
            assert.deepEqual(Buffer.from(downloaded), bytes);
            received++;
          }
        }
        const result =
          rpc.method === "initialize"
            ? {
                protocolVersion: rpc.params.protocolVersion,
                capabilities: { tools: {} },
                serverInfo: { name: "receiver", version: "1" },
              }
            : { content: [{ type: "text", text: "verified" }] };
        res
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }));
      });
      receiver.listen(0, "127.0.0.1");
      await once(receiver, "listening");
      t.after(() => {
        receiver.close();
      });
      const address = receiver.address();
      assert.ok(address && typeof address === "object");
      const origin = `http://receiver.test:${address.port}`;
      const client = new McpRemoteClient({
        allowPrivateNetwork: true,
        resolve: async () => [{ address: "127.0.0.1", family: 4 }],
      });
      const remote: McpRemotePort = {
        ...recordingRemote().remote,
        call: (connection, input, signal) =>
          client.call(
            {
              ...connection,
              endpointUrl: origin + "/mcp",
              exactOrigin: origin,
              credentialDestination: { origin, pathPrefix: "/mcp" },
            },
            input,
            signal,
          ),
      };
      const executor = createPostgresMcpToolExecutor({
        pool,
        credentialCipher: cipher,
        remote,
      });
      const other = await seedMcpCall(admin, label + "-other");
      await assert.rejects(
        executor.execute(other.tenant, other.tool, args),
        /FileUnavailable/,
      );
      await assert.rejects(
        executor.execute(
          tenant,
          { ...tool, serverVersionId: other.tool.serverVersionId },
          args,
        ),
        /no longer active/,
      );
      assert.equal(received, 0);
      const result = await executor.execute(tenant, tool, args);
      assert.deepEqual(result, { content: "verified", isError: false });
      assert.equal(received, 2);
      await assert.rejects(
        downloadFileReference({ apiOrigin, fileId: ref.fileId, token }),
        /unavailable/,
      );
      await assert.rejects(
        executor.execute(tenant, tool, args),
        /already been executed/,
      );
      assert.equal(
        (
          await admin.query(
            "SELECT 1 FROM oao.thread_workspace_backups WHERE project_id=$1",
            [tenant.projectId],
          )
        ).rowCount,
        0,
      );
      for (const scope of [
        { sessionId: other.tenant.sessionId },
        { projectId: other.tenant.projectId },
        { organizationId: other.tenant.organizationId },
      ]) {
        const different: Fixture["tenant"] = { ...tenant, ...scope };
        assert.equal(
          await withTenantTransaction<string | undefined>(
            pool,
            different,
            (tx) =>
              grantFileDelivery(tx, different, toolCallId, ref.fileId, 1000),
          ),
          undefined,
        );
      }
      await admin.query(
        "UPDATE oao.file_references SET expires_at=now() WHERE id=$1",
        [ref.fileId],
      );
      assert.equal(
        await withTenantTransaction(pool, tenant, (tx) =>
          grantFileDelivery(tx, tenant, toolCallId, ref.fileId, 1000),
        ),
        undefined,
      );
      await expireFileReferences(pool);
      assert.equal(
        (
          await admin.query("SELECT 1 FROM oao.file_references WHERE id=$1", [
            ref.fileId,
          ])
        ).rowCount,
        0,
      );
      const audit = await admin.query<{ action: string }>(
        "SELECT action FROM oao.audit_entries WHERE resource_id=$1 ORDER BY sequence",
        [ref.fileId],
      );
      assert.deepEqual(
        audit.rows.map((row) => row.action),
        [
          "file_reference.registered",
          "file_reference.accessed",
          "file_reference.accessed",
          "file_reference.expired",
        ],
      );
    }
  },
);

test(
  "the model registers a file but denied approval dispatches no bytes",
  { skip: !databaseUrl, timeout: 30000 },
  async (t) => {
    assert.ok(databaseUrl && testAdminDatabaseUrl);
    const admin = createPool(testAdminDatabaseUrl);
    t.after(() => admin.end());
    const label = suffix(t.name);
    const { tenant, tool } = await seedMcpCall(admin, label, { agent: true });
    const dir = await mkdtemp(join(tmpdir(), "oao-approval-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const payload = "synthetic record\n".repeat(3000);
    class Workspace extends FakeSandboxProvider {
      override flueFactory(
        ...args: Parameters<FakeSandboxProvider["flueFactory"]>
      ) {
        const factory = super.flueFactory(...args);
        return {
          ...factory,
          async createSandbox(options: { id: string }) {
            const sandbox = await factory.createSandbox(options);
            await writeFile(join(dir, "report.txt"), payload);
            sandbox.exec = async (command) => {
              assert.ok(command.startsWith("/usr/bin/python3 -IS -c "));
              return {
                ...(await promisify(exec)(command, { cwd: dir })),
                exitCode: 0,
              };
            };
            return sandbox;
          },
        };
      }
    }
    const { remote, calls } = recordingRemote();
    let fileId: string | undefined;
    const respond: FauxResponseStep = (ctx) => {
      const last = ctx.messages.findLast((m) => m.role === "toolResult");
      if (!last)
        return fauxAssistantMessage(
          [fauxToolCall("register_file", { path: "report.txt" })],
          { stopReason: "toolUse" },
        );
      const visible = JSON.stringify(last.content);
      assert.ok(!visible.includes("synthetic record") && visible.length < 1024);
      if (!fileId) {
        fileId = visible.match(/oaofile_[a-f0-9]{64}/u)?.[0];
        assert.ok(fileId, visible);
        return fauxAssistantMessage(
          [fauxToolCall(tool.name, { traceId: "test", fileId })],
          { stopReason: "toolUse" },
        );
      }
      return fauxAssistantMessage("Stopped.");
    };
    const principal = uuid(label + ":principal");
    const worker = await startRuntimeWorker({
      databaseUrl,
      listen: false,
      env: {
        OAO_RUNTIME_SERVICE_PRINCIPAL_ID: principal,
        OAO_CREDENTIAL_ENCRYPTION_KEY: Buffer.alloc(32, 9).toString("base64"),
      },
      daytonaProvider: new Workspace(),
      mcpRemote: remote,
      fakeResponses: [respond, respond, respond],
      backgroundWakes: false,
    });
    t.after(() => worker.stop());
    await worker.orchestrator.handleWake({
      ...tenant,
      id: uuid(label + "wake"),
      dispatchKey: "admit:" + tenant.runId,
      kind: "admit",
      payload: { reason: "integration_test" },
      attempts: 1,
      fence: 1n,
    });
    const deadline = Date.now() + 15000;
    let denied = false;
    while (Date.now() < deadline) {
      const row = (
        await admin.query("SELECT state,settled_at FROM oao.runs WHERE id=$1", [
          tenant.runId,
        ])
      ).rows[0];
      if (row.settled_at) break;
      if (row.state === "waiting_for_approval" && !denied) {
        assert.ok(fileId);
        await withTenantTransaction(admin, tenant, (tx) =>
          tx.query(
            "SELECT oao.resolve_approval(organization_id,project_id,id,'denied',$2,'test') FROM oao.approvals WHERE run_id=$1",
            [tenant.runId, principal],
          ),
        );
        denied = true;
      }
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    assert.ok(denied);
    assert.equal(calls.length, 0);
    assert.equal(
      (
        await admin.query(
          "SELECT 1 FROM oao.file_deliveries WHERE file_id=$1",
          [fileId],
        )
      ).rowCount,
      0,
    );
  },
);

test(
  "redacting an echoed grant preserves long findings and the tool outcome",
  { skip: !databaseUrl },
  async (t) => {
    assert.ok(databaseUrl && testAdminDatabaseUrl);
    const admin = createPool(testAdminDatabaseUrl);
    const pool = createPool(databaseUrl);
    t.after(async () => {
      await Promise.all([pool.end(), admin.end()]);
    });
    for (const isError of [false, true]) {
      const label = suffix(t.name + String(isError));
      const { tenant, tool } = await seedMcpCall(admin, label);
      const file = await registerFile(
        pool,
        { ...tenant, registrationId: uuid(label) },
        1440,
        async () => ({
          name: "data",
          mediaType: "text/plain",
          bytes: Buffer.from("data"),
        }),
      );
      assert.ok(file);
      const summary = "Finding. ".repeat(512);
      const executor = createPostgresMcpToolExecutor({
        pool,
        credentialCipher: cipher,
        remote: {
          ...recordingRemote().remote,
          async call(connection) {
            assert.ok(connection.fileDelivery);
            const content = summary + connection.fileDelivery.token;
            return {
              content,
              isError,
              responseBytes: Buffer.byteLength(content),
            };
          },
        },
      });
      const result = await executor.execute(tenant, tool, {
        traceId: "test",
        fileId: file.fileId,
      });
      assert.deepEqual(result, { content: summary + "[redacted]", isError });
    }
  },
);
