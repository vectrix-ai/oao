import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import {
  ProjectWorkspaceBackupResolver,
  type S3ListObjectsInput,
  type S3ObjectBody,
  type S3ObjectClient,
  type S3ObjectMetadata,
  type S3PutObjectInput,
} from "@oao/artifact-s3";
import { createReadTool } from "@flue/runtime";
import { BOXD_MACHINE_PRESETS } from "@oao/contracts";
import { createPool, withTenantTransaction } from "@oao/db-postgres";
import {
  OMITTED_IMAGE_DATA,
  type OrganizationId,
  type ProjectId,
  type PublicValue,
  type RunId,
  type SessionId,
  type ThreadId,
} from "@oao/domain";
import { ProviderCredentialCipher } from "@oao/provider-credentials";
import { createTestPng, retainedArchive } from "@oao/testkit";
import {
  FakeSandboxProvider,
  ManagedSandboxLifecycle,
  releaseDueSandboxes,
  toolSnapshotStore,
  PostgresSandboxRepository,
  createManagedDaytonaFlueSandbox,
  createProjectFlueSandbox,
  SandboxPolicyError,
  type SandboxHandle,
  type SandboxProviderResolver,
} from "../../src/index.js";

const databaseUrl = process.env.DATABASE_URL;
const tenant = {
  organizationId: "00000000-0000-4000-8000-000000000001" as OrganizationId,
  projectId: "00000000-0000-4000-8000-000000000002" as ProjectId,
};
const runId = "00000000-0000-4000-8000-000000000302" as RunId;
const threadId = "00000000-0000-4000-8000-000000000006" as ThreadId;
const sessionId = "00000000-0000-4000-8000-000000000007" as SessionId;

async function seedTenantFixture(
  pool: ReturnType<typeof createPool>,
): Promise<void> {
  const principalId = "00000000-0000-4000-8000-000000000003";
  const agentId = "00000000-0000-4000-8000-000000000004";
  const agentVersionId = "00000000-0000-4000-8000-000000000005";
  const config = {
    systemPrompt: "Run the sandbox integration fixture.",
    modelPreset: "integration-model",
    tools: [],
    sandbox: {
      enabled: false,
      provider: "test-daytona",
      network: "none",
      capabilities: [],
    },
    limits: { maxTurns: 32, timeoutMs: 60_000 },
  };
  await pool.query(
    `INSERT INTO oao.organizations (id,slug,name)
     VALUES ($1,'sandbox-integration','Sandbox integration')
     ON CONFLICT DO NOTHING`,
    [tenant.organizationId],
  );
  await pool.query(
    `INSERT INTO oao.projects (organization_id,id,slug,name)
     VALUES ($1,$2,'sandbox-integration','Sandbox integration')
     ON CONFLICT DO NOTHING`,
    [tenant.organizationId, tenant.projectId],
  );
  await pool.query(
    `INSERT INTO oao.principals (
       organization_id,project_id,id,kind,subject,scopes
     ) VALUES ($1,$2,$3,'human','sandbox-integration',ARRAY['*'])
     ON CONFLICT DO NOTHING`,
    [tenant.organizationId, tenant.projectId, principalId],
  );
  await pool.query(
    `INSERT INTO oao.agent_definitions (
       organization_id,project_id,id,agent_key,name
     ) VALUES ($1,$2,$3,'sandbox-integration','Sandbox integration')
     ON CONFLICT DO NOTHING`,
    [tenant.organizationId, tenant.projectId, agentId],
  );
  await pool.query(
    `INSERT INTO oao.agent_versions (
       organization_id,project_id,id,agent_definition_id,version,config,
       content_hash,created_by_principal_id
     ) VALUES ($1,$2,$3,$4,1,$5,$6,$7)
     ON CONFLICT DO NOTHING`,
    [
      tenant.organizationId,
      tenant.projectId,
      agentVersionId,
      agentId,
      config,
      createHash("sha256").update(JSON.stringify(config)).digest(),
      principalId,
    ],
  );
}

class FailOnceSandboxProvider extends FakeSandboxProvider {
  #shouldFail = true;

  override async create(input: Parameters<FakeSandboxProvider["create"]>[0]) {
    if (this.#shouldFail) {
      this.#shouldFail = false;
      throw new Error("Synthetic provider failure");
    }
    return super.create(input);
  }
}

class MemoryS3Client implements S3ObjectClient {
  readonly objects = new Map<
    string,
    {
      readonly body: Uint8Array;
      readonly contentType: string;
      readonly metadata: Readonly<Record<string, string>>;
    }
  >();

  async putObject(input: S3PutObjectInput) {
    this.objects.set(`${input.bucket}/${input.key}`, {
      body: new Uint8Array(input.body),
      contentType: input.contentType,
      metadata: { ...input.metadata },
    });
    return { etag: "memory-etag" };
  }

  async getObject(input: {
    readonly bucket: string;
    readonly key: string;
  }): Promise<S3ObjectBody | undefined> {
    const object = this.objects.get(`${input.bucket}/${input.key}`);
    return object
      ? {
          body: new Uint8Array(object.body),
          contentType: object.contentType,
          metadata: object.metadata,
        }
      : undefined;
  }

  async headObject(input: {
    readonly bucket: string;
    readonly key: string;
  }): Promise<S3ObjectMetadata | undefined> {
    const object = this.objects.get(`${input.bucket}/${input.key}`);
    return object
      ? {
          contentLength: object.body.byteLength,
          contentType: object.contentType,
          metadata: object.metadata,
        }
      : undefined;
  }

  async deleteObject(input: {
    readonly bucket: string;
    readonly key: string;
  }): Promise<void> {
    this.objects.delete(`${input.bucket}/${input.key}`);
  }

  async listObjects(input: S3ListObjectsInput) {
    const bucketPrefix = `${input.bucket}/`;
    const prefix = input.prefix;
    const maxKeys = input.maxKeys ?? 1_000;
    const objects = [...this.objects.entries()].flatMap(
      ([storedKey, value]) => {
        if (!storedKey.startsWith(bucketPrefix)) return [];
        const key = storedKey.slice(bucketPrefix.length);
        if (!key.startsWith(prefix)) return [];
        return [{ key, sizeBytes: value.body.byteLength }];
      },
    );
    return {
      objects: objects.slice(0, maxKeys),
      commonPrefixes: [],
      truncated: objects.length > maxKeys,
    };
  }
}

class WorkspaceSandboxProvider extends FakeSandboxProvider {
  restoredArchive: Uint8Array | undefined;

  async captureWorkspace(): Promise<Uint8Array> {
    return new Uint8Array([31, 139, 8, 0, 1, 2, 3]);
  }

  async listWorkspaceFiles() {
    return [
      {
        name: "result.csv",
        path: "output/result.csv",
        sizeBytes: 42,
      },
    ];
  }

  async restoreWorkspace(
    _sandbox: SandboxHandle,
    archive: Uint8Array,
  ): Promise<void> {
    this.restoredArchive = new Uint8Array(archive);
  }
}

async function seedSandboxRun(
  pool: ReturnType<typeof createPool>,
  runId: RunId,
  threadId: ThreadId,
  sessionId: SessionId,
) {
  await seedTenantFixture(pool);
  await withTenantTransaction(pool, tenant, (transaction) =>
    transaction.query(
      `WITH thread AS (
             INSERT INTO oao.threads (organization_id,project_id,id,title)
             VALUES ($1,$2,$4,'Sandbox integration')
             ON CONFLICT DO NOTHING
           ), session AS (
             INSERT INTO oao.sessions (
               organization_id,project_id,id,thread_id,agent_version_id
             ) VALUES ($1,$2,$5,$4,$6)
             ON CONFLICT DO NOTHING
           )
           INSERT INTO oao.runs (
             organization_id,project_id,id,thread_id,session_id,agent_version_id,
             created_by_principal_id,idempotency_key
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
           ON CONFLICT DO NOTHING`,
      [
        tenant.organizationId,
        tenant.projectId,
        runId,
        threadId,
        sessionId,
        "00000000-0000-4000-8000-000000000005",
        "00000000-0000-4000-8000-000000000003",
        runId,
      ],
    ),
  );
}

test(
  "a stored boxd connection opens a managed Frankfurt workspace",
  { skip: databaseUrl ? false : "DATABASE_URL is required" },
  async () => {
    assert.ok(databaseUrl);
    const pool = createPool(databaseUrl);
    const runId = "00000000-0000-4000-8000-000000000313" as RunId;
    const threadId = "00000000-0000-4000-8000-000000000314" as ThreadId;
    const sessionId = "00000000-0000-4000-8000-000000000315" as SessionId;
    try {
      await seedSandboxRun(pool, runId, threadId, sessionId);
      const providerId = "00000000-0000-4000-8000-000000000316";
      const credentialCipher = new ProviderCredentialCipher(
        Buffer.alloc(32, 3),
      );
      const encrypted = credentialCipher.encrypt("synthetic-boxd-key", {
        organizationId: tenant.organizationId,
        providerId,
        providerType: "boxd",
        keyVersion: 1,
      });
      await withTenantTransaction(pool, tenant, (tx) =>
        tx.query(
          `INSERT INTO oao.project_sandbox_providers (
          organization_id,id,provider_key,display_name,provider_type,target,
          encrypted_api_key,encryption_nonce,encryption_tag,encryption_key_version,
          credential_fingerprint,created_by_principal_id
        ) VALUES ($1,$2,'test-boxd','Test boxd','boxd','fra',$3,$4,$5,$6,$7,$8)`,
          [
            tenant.organizationId,
            providerId,
            encrypted.ciphertext,
            encrypted.nonce,
            encrypted.tag,
            encrypted.keyVersion,
            encrypted.fingerprint,
            "00000000-0000-4000-8000-000000000003",
          ],
        ),
      );
      const store = toolSnapshotStore(pool, tenant, providerId);
      const preset = BOXD_MACHINE_PRESETS[0]!.id;
      const digest = "a".repeat(64);
      let builds = 0;
      const build = async () => ({
        id: randomUUID(),
        name: "oao-tools-" + ++builds,
        version: 1,
      });
      const cold = () =>
        store.resolve("fra", preset, digest, async () => true, build);
      const [pin, concurrent] = await Promise.all([cold(), cold()]);
      assert.deepEqual(pin, concurrent);
      assert.equal(builds, 1);
      assert.equal(await store.trusted("fra", preset, pin), true);
      assert.equal(await store.trusted("nyc", preset, pin), false);
      const other = toolSnapshotStore(
        pool,
        { ...tenant, organizationId: randomUUID() as OrganizationId },
        providerId,
      );
      assert.equal(await other.trusted("fra", preset, pin), false);
      assert.equal(
        await toolSnapshotStore(pool, tenant, randomUUID()).trusted(
          "fra",
          preset,
          pin,
        ),
        false,
      );
      assert.equal(
        await store.trusted("fra", preset, { ...pin, version: 2 }),
        false,
      );
      assert.equal(
        await store.trusted("fra", BOXD_MACHINE_PRESETS[1]!.id, pin),
        false,
      );
      const rebuilt = await store.resolve(
        "fra",
        preset,
        digest,
        async () => false,
        build,
      );
      assert.notEqual(rebuilt.id, pin.id);
      assert.equal(await store.trusted("fra", preset, pin), true);
      const rotated = await store.resolve(
        "fra",
        preset,
        "b".repeat(64),
        async () => true,
        build,
      );
      assert.notEqual(rotated.id, rebuilt.id);
      await assert.rejects(
        withTenantTransaction(pool, tenant, async (tx) => {
          const retained = toolSnapshotStore(pool, tenant, providerId, tx);
          assert.deepEqual(
            await retained.resolve(
              "fra",
              preset,
              digest,
              async () => true,
              build,
            ),
            rebuilt,
          );
          await assert.rejects(
            retained.resolve("fra", preset, digest, async () => false, build),
            /Prepared tool snapshot unavailable/u,
          );
          throw new Error("restore failed");
        }),
        /restore failed/u,
      );
      assert.equal(await store.trusted("fra", preset, rotated), true);
      assert.equal(builds, 3);

      const small = createPool(databaseUrl, {
        max: 1,
        connectionTimeoutMillis: 1500,
      });
      try {
        const batch = () =>
          toolSnapshotStore(small, tenant, providerId).resolve(
            "fra",
            preset,
            "c".repeat(64),
            async () => true,
            async () => {
              // A lease renewal still gets a connection during the cold build.
              await small.query("SELECT 1");
              return build();
            },
          );
        await Promise.all(Array.from({ length: 8 }, batch));
        assert.equal(builds, 4);
        const acrossWorkers = (worker: typeof store) =>
          worker.resolve(
            "fra",
            preset,
            "e".repeat(64),
            async () => true,
            build,
          );
        const [left, right] = await Promise.all([
          acrossWorkers(store),
          acrossWorkers(toolSnapshotStore(small, tenant, providerId)),
        ]);
        assert.deepEqual(left, right);
        assert.equal(builds, 5);
        const recover = (builder: typeof build) =>
          store.resolve(
            "fra",
            preset,
            "d".repeat(64),
            async () => true,
            builder,
          );
        await assert.rejects(
          recover(async () => {
            throw new Error("failed capture");
          }),
          /failed capture/u,
        );
        await recover(build);
        assert.equal(builds, 6);
        // A killed worker never releases its lease. A live worker takes
        // over once it expires without needing a separate cleanup task.
        const abandoned = "f".repeat(64);
        await withTenantTransaction(pool, tenant, (tx) =>
          tx.query(
            `INSERT INTO oao.sandbox_tool_snapshot_builds
           (organization_id,provider_id,region,preset_id,archive_sha256,owner_id,expires_at)
           VALUES ($1,$2,'fra',$3,$4,$5,clock_timestamp()+interval '100 milliseconds')`,
            [
              tenant.organizationId,
              providerId,
              preset,
              abandoned,
              randomUUID(),
            ],
          ),
        );
        const replacement = await store.resolve(
          "fra",
          preset,
          abandoned,
          async () => true,
          build,
        );
        assert.ok(await store.trusted("fra", preset, replacement));
        assert.equal(builds, 7);
      } finally {
        await small.end();
      }
      class TestBoxdProvider extends FakeSandboxProvider {
        readonly providerType = "boxd" as const;
        frankfurtEnabled = false;
        override async create(
          input: Parameters<FakeSandboxProvider["create"]>[0],
        ) {
          if (!this.frankfurtEnabled) {
            throw new SandboxPolicyError("Frankfurt must be enabled");
          }
          return super.create(input);
        }
      }
      const provider = new TestBoxdProvider();
      let expectedRegion = "fra";
      const factory = createProjectFlueSandbox({
        ...tenant,
        pool,
        runId,
        threadId,
        sessionId,
        credentialCipher,
        providerKey: "test-boxd",
        snapshotId: BOXD_MACHINE_PRESETS[0]!.id,
        network: "none",
        capabilities: ["filesystem_read", "filesystem_write"],
        resolveProvider(type, options) {
          assert.equal(type, "boxd");
          assert.equal(options.apiKey, "synthetic-boxd-key");
          assert.equal(options.target, expectedRegion);
          return provider;
        },
      });
      await assert.rejects(
        factory.createSandbox({ id: "boxd" }),
        /Frankfurt must be enabled/u,
      );
      provider.frankfurtEnabled = true;
      const sandbox = await factory.createSandbox({ id: "boxd" });
      await sandbox.writeFile("check.txt", "ok");
      assert.equal(await sandbox.readFile("check.txt"), "ok");
      const instances = await withTenantTransaction(pool, tenant, (tx) =>
        tx.query(
          `SELECT provider, provider_target, state FROM oao.sandbox_instances
          WHERE organization_id=$1 AND project_id=$2 AND run_id=$3`,
          [tenant.organizationId, tenant.projectId, runId],
        ),
      );
      assert.deepEqual(instances.rows, [
        { provider: "boxd", provider_target: "fra", state: "running" },
      ]);
      await withTenantTransaction(pool, tenant, (tx) =>
        tx.query(
          "UPDATE oao.project_sandbox_providers SET target='nyc' WHERE organization_id=$1 AND id=$2",
          [tenant.organizationId, providerId],
        ),
      );
      expectedRegion = "nyc";
      const before = [...provider.calls];
      await assert.rejects(
        factory.createSandbox({ id: "boxd" }),
        /different region/u,
      );
      assert.deepEqual(provider.calls, before);
    } finally {
      await pool.end();
    }
  },
);

test(
  "sandbox lifecycle persists fenced commands, artifacts, and safe status events",
  { skip: databaseUrl ? false : "DATABASE_URL is required" },
  async () => {
    assert.ok(databaseUrl);
    const pool = createPool(databaseUrl);
    try {
      await seedSandboxRun(pool, runId, threadId, sessionId);
      const manager = new ManagedSandboxLifecycle(
        new PostgresSandboxRepository(pool),
        new FailOnceSandboxProvider(),
      );
      const sandboxInput = {
        ...tenant,
        sandboxId: "00000000-0000-4000-8000-000000000303",
        runId,
        threadId,
        sessionId,
        creationKey: `sandbox:${runId}`,
        snapshotId: "00000000-0000-4000-8000-000000000099",
        egress: { mode: "none" },
      } as const;
      await assert.rejects(
        manager.ensure(sandboxInput),
        /Sandbox creation failed/u,
      );
      const instance = await manager.ensure(sandboxInput);
      const command = {
        commandId: "00000000-0000-4000-8000-000000000304",
        commandKey: `command:${runId}:1`,
        command: "printf safe",
        timeoutMs: 1_000,
      };
      assert.equal((await manager.execute(instance, command)).exitCode, 0);
      assert.equal((await manager.execute(instance, command)).exitCode, 0);
      await manager.recordArtifact(instance, {
        artifactId: "00000000-0000-4000-8000-000000000305",
        commandId: command.commandId,
        artifactKey: `artifact:${runId}:1`,
        artifactRef: "s3://safe-bucket/result.txt",
        contentType: "text/plain",
        sizeBytes: 4,
        sha256: createHash("sha256").update("safe").digest(),
      });
      await manager.stop(instance);
      const events = await pool.query<{ event_kind: string }>(
        "SELECT event_kind FROM oao.product_events WHERE aggregate_id=$1 ORDER BY project_position",
        [runId],
      );
      assert.deepEqual(
        events.rows.map((row) => row.event_kind),
        [
          "sandbox.created",
          "sandbox.failed",
          "sandbox.started",
          "sandbox.command_started",
          "sandbox.command_completed",
          "sandbox.stopped",
        ],
      );
      const artifacts = await pool.query<{ count: string }>(
        "SELECT COUNT(*) AS count FROM oao.sandbox_artifacts WHERE run_id=$1",
        [runId],
      );
      assert.equal(artifacts.rows[0]?.count, "1");
      const correlation = await pool.query<{
        thread_id: string;
        session_id: string;
        target_preference: string;
        provider_target: string;
      }>(
        "SELECT thread_id,session_id,target_preference,provider_target FROM oao.sandbox_instances WHERE organization_id=$1 AND project_id=$2 AND id=$3",
        [tenant.organizationId, tenant.projectId, instance.record.id],
      );
      assert.equal(correlation.rows[0]?.thread_id, threadId);
      assert.equal(correlation.rows[0]?.session_id, sessionId);
      assert.equal(correlation.rows[0]?.target_preference, "provider-default");
      assert.equal(correlation.rows[0]?.provider_target, "provider-default");

      const cipher = await seedStorage(pool);
      const objectClient = new MemoryS3Client();
      const backupResolver = new ProjectWorkspaceBackupResolver(
        pool,
        cipher,
        () => objectClient,
      );
      const workspaceThreadId =
        "00000000-0000-4000-8000-000000000307" as ThreadId;
      const workspaceSessionId =
        "00000000-0000-4000-8000-000000000308" as SessionId;
      const workspaceRunId = "00000000-0000-4000-8000-000000000309" as RunId;
      await withTenantTransaction(pool, tenant, (transaction) =>
        transaction.query(
          `WITH thread AS (
             INSERT INTO oao.threads (organization_id,project_id,id,title)
             VALUES ($1,$2,$3,'Workspace backup integration')
           ), session AS (
             INSERT INTO oao.sessions (
               organization_id,project_id,id,thread_id,agent_version_id
             ) VALUES ($1,$2,$4,$3,$5)
           )
           INSERT INTO oao.runs (
             organization_id,project_id,id,thread_id,session_id,agent_version_id,
             created_by_principal_id,idempotency_key
           ) VALUES ($1,$2,$6,$3,$4,$5,$7,'workspace-backup-integration')`,
          [
            tenant.organizationId,
            tenant.projectId,
            workspaceThreadId,
            workspaceSessionId,
            "00000000-0000-4000-8000-000000000005",
            workspaceRunId,
            "00000000-0000-4000-8000-000000000003",
          ],
        ),
      );
      const identity = {
        ...tenant,
        runId: workspaceRunId,
        threadId: workspaceThreadId,
        sessionId: workspaceSessionId,
      };
      const firstStore = await backupResolver.resolve(identity);
      assert.ok(firstStore);
      const firstProvider = new WorkspaceSandboxProvider();
      const firstFactory = createManagedDaytonaFlueSandbox({
        pool,
        provider: firstProvider,
        ...identity,
        snapshotId: "00000000-0000-4000-8000-000000000099",
        egress: { mode: "none" },
        workspaceBackupStore: firstStore,
      });
      const firstSandbox = await firstFactory.createSandbox({
        id: "workspace-first",
      });
      const finishRenderFactory = createManagedDaytonaFlueSandbox({
        pool,
        provider: firstProvider,
        ...identity,
        snapshotId: "00000000-0000-4000-8000-000000000099",
        egress: { mode: "none" },
        workspaceBackupStore: firstStore,
      });
      await finishRenderFactory.persistWorkspace(firstSandbox);

      const replacementStore = await backupResolver.resolve(identity);
      assert.ok(replacementStore);
      const storedManifest = await replacementStore.loadManifest();
      assert.equal(storedManifest?.version, 1);
      assert.deepEqual(storedManifest?.files, [
        {
          name: "result.csv",
          path: "output/result.csv",
          sizeBytes: 42,
        },
      ]);
      const replacementProvider = new WorkspaceSandboxProvider();
      const replacementFactory = createManagedDaytonaFlueSandbox({
        pool,
        provider: replacementProvider,
        ...identity,
        snapshotId: "00000000-0000-4000-8000-000000000099",
        egress: { mode: "none" },
        workspaceBackupStore: replacementStore,
      });
      await replacementFactory.createSandbox({ id: "workspace-replacement" });
      assert.deepEqual(
        replacementProvider.restoredArchive,
        new Uint8Array([31, 139, 8, 0, 1, 2, 3]),
      );
      const backup = await pool.query<{
        generation: string;
        last_restored_at: Date | null;
      }>(
        `SELECT generation::text,last_restored_at
           FROM oao.thread_workspace_backups
          WHERE organization_id=$1 AND project_id=$2 AND thread_id=$3`,
        [tenant.organizationId, tenant.projectId, workspaceThreadId],
      );
      assert.equal(backup.rows[0]?.generation, "1");
      assert.ok(backup.rows[0]?.last_restored_at);
      const [objectKey, storedObject] =
        [...objectClient.objects.entries()][0] ?? [];
      assert.ok(objectKey && storedObject);
      objectClient.objects.set(objectKey, {
        ...storedObject,
        body: new Uint8Array([0]),
      });
      const corruptStore = await backupResolver.resolve(identity);
      assert.ok(corruptStore);
      await assert.rejects(
        corruptStore.load(),
        /length does not match|checksum does not match/u,
      );
    } finally {
      await pool.end();
    }
  },
);

test(
  "the sandbox tool log stores binary and image tool output",
  { skip: databaseUrl ? false : "DATABASE_URL is required" },
  async () => {
    assert.ok(databaseUrl);
    const pool = createPool(databaseUrl);
    const logThreadId = "00000000-0000-4000-8000-000000000310" as ThreadId;
    const logSessionId = "00000000-0000-4000-8000-000000000311" as SessionId;
    const logRunId = "00000000-0000-4000-8000-000000000312" as RunId;
    try {
      await seedTenantFixture(pool);
      await withTenantTransaction(pool, tenant, (transaction) =>
        transaction.query(
          `WITH thread AS (
             INSERT INTO oao.threads (organization_id,project_id,id,title)
             VALUES ($1,$2,$3,'Sandbox tool log integration')
           ), session AS (
             INSERT INTO oao.sessions (
               organization_id,project_id,id,thread_id,agent_version_id
             ) VALUES ($1,$2,$4,$3,$5)
           )
           INSERT INTO oao.runs (
             organization_id,project_id,id,thread_id,session_id,agent_version_id,
             created_by_principal_id,idempotency_key
           ) VALUES ($1,$2,$6,$3,$4,$5,$7,'sandbox-tool-log-integration')`,
          [
            tenant.organizationId,
            tenant.projectId,
            logThreadId,
            logSessionId,
            "00000000-0000-4000-8000-000000000005",
            logRunId,
            "00000000-0000-4000-8000-000000000003",
          ],
        ),
      );
      const factory = createManagedDaytonaFlueSandbox({
        pool,
        provider: new FakeSandboxProvider(),
        ...tenant,
        runId: logRunId,
        threadId: logThreadId,
        sessionId: logSessionId,
        snapshotId: "00000000-0000-4000-8000-000000000099",
        egress: { mode: "none" },
        capabilities: ["filesystem_read", "shell"],
      });
      const sandbox = await factory.createSandbox({ id: "tool-log" });
      const png = createTestPng(320, 200);
      await sandbox.writeFile("/tmp/screen0.png", png);

      // Root cause: Flue's text-only read decodes the PNG with its NUL bytes,
      // and PostgreSQL rejects that text in the jsonb tool log.
      const garbled = await createReadTool(sandbox).execute("garbled", {
        path: "/tmp/screen0.png",
      });
      const garbledText = garbled.content[0];
      assert.ok(
        garbledText?.type === "text" && garbledText.text.includes("\0"),
      );
      await assert.rejects(
        pool.query("SELECT $1::jsonb", [
          { output: garbled as unknown as PublicValue },
        ]),
        /unsupported Unicode escape sequence/u,
      );

      const tools = factory.tools?.(sandbox, { subagents: {} }) ?? [];
      const read = tools.find((tool) => tool.name === "read");
      const bash = tools.find((tool) => tool.name === "bash");
      assert.ok(read && bash);
      const image = await read.execute("read-image", {
        path: "/tmp/screen0.png",
      });
      assert.equal(
        image.content.find((entry) => entry.type === "image")?.type,
        "image",
      );
      // The fake sandbox echoes the command, so stdout carries the NUL too.
      const binary = await bash.execute("bash-binary", {
        command: "printf 'a\0b'",
      });
      assert.match(JSON.stringify(binary.content), /\\u0000/u);

      const commands = await pool.query<{
        command_key: string;
        state: string;
        safe_command: { readonly arguments: Record<string, string> };
        safe_result: {
          readonly output: {
            readonly content: readonly Record<string, string>[];
          };
        };
      }>(
        `SELECT command_key,state,safe_command,safe_result
           FROM oao.sandbox_commands
          WHERE organization_id=$1 AND project_id=$2 AND run_id=$3
          ORDER BY command_key`,
        [tenant.organizationId, tenant.projectId, logRunId],
      );
      assert.deepEqual(
        commands.rows.map((row) => [row.command_key, row.state]),
        [
          [`sandbox-tool:${logRunId}:bash-binary`, "completed"],
          [`sandbox-tool:${logRunId}:read-image`, "completed"],
        ],
      );
      const [bashRow, readRow] = commands.rows;
      assert.equal(
        bashRow?.safe_command.arguments.command,
        "printf 'a\uFFFDb'",
      );
      assert.match(
        JSON.stringify(bashRow?.safe_result.output.content),
        /a\uFFFDb/u,
      );
      assert.deepEqual(readRow?.safe_result.output.content[1], {
        type: "image",
        data: OMITTED_IMAGE_DATA,
        mimeType: "image/png",
      });
      assert.doesNotMatch(
        JSON.stringify(readRow?.safe_result),
        new RegExp(png.toString("base64").slice(0, 32), "u"),
      );
    } finally {
      await pool.end();
    }
  },
);

async function seedStorage(pool: ReturnType<typeof createPool>) {
  const storageProviderId = "00000000-0000-4000-8000-000000000306";
  const cipher = new ProviderCredentialCipher(Buffer.alloc(32, 6));
  const encrypted = cipher.encrypt(
    JSON.stringify({
      accessKeyId: "test-access-key",
      secretAccessKey: "test-secret-access-key",
    }),
    {
      organizationId: tenant.organizationId,
      providerId: storageProviderId,
      providerType: "s3",
      keyVersion: 1,
    },
  );
  await withTenantTransaction(pool, tenant, (transaction) =>
    transaction.query(
      `INSERT INTO oao.project_storage_providers (
             organization_id,id,provider_key,display_name,provider_type,
             endpoint,region,bucket,object_prefix,force_path_style,is_default,
             encrypted_credential,encryption_nonce,encryption_tag,encryption_key_version,
             credential_fingerprint,created_by_principal_id
           ) VALUES ($1,$2,'workspace-test','Workspace test','s3',NULL,'test-1',
                     'workspace-bucket','integration',true,true,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING`,
      [
        tenant.organizationId,
        storageProviderId,
        encrypted.ciphertext,
        encrypted.nonce,
        encrypted.tag,
        encrypted.keyVersion,
        encrypted.fingerprint,
        "00000000-0000-4000-8000-000000000003",
      ],
    ),
  );
  return cipher;
}

for (const providerType of ["boxd", "daytona"] as const) {
  test(
    `${providerType} retirement requires quiescence, durable files and an exact generation`,
    { skip: !databaseUrl },
    async (t) => {
      const pool = createPool(databaseUrl!);
      t.after(() => pool.end());
      const runId = randomUUID() as RunId;
      const threadId = randomUUID() as ThreadId;
      const sessionId = randomUUID() as SessionId;
      const providerId = randomUUID();
      await seedSandboxRun(pool, runId, threadId, sessionId);
      const credentialCipher = await seedStorage(pool);
      const storage = new MemoryS3Client();
      const workspaceBackupResolver = new ProjectWorkspaceBackupResolver(
        pool,
        credentialCipher,
        () => storage,
      );
      const encrypted = credentialCipher.encrypt("synthetic", {
        organizationId: tenant.organizationId,
        providerId,
        providerType,
        keyVersion: 1,
      });
      await pool.query(
        `INSERT INTO oao.project_sandbox_providers (
          organization_id,id,provider_key,display_name,provider_type,target,
          encrypted_api_key,encryption_nonce,encryption_tag,encryption_key_version,
          credential_fingerprint,created_by_principal_id
        ) VALUES ($1,$2,$3,'Retention',$4,'fra',$5,$6,$7,$8,$9,$10)`,
        [
          tenant.organizationId,
          providerId,
          "retention-" + providerType,
          providerType,
          encrypted.ciphertext,
          encrypted.nonce,
          encrypted.tag,
          encrypted.keyVersion,
          encrypted.fingerprint,
          "00000000-0000-4000-8000-000000000003",
        ],
      );
      class Provider extends WorkspaceSandboxProvider {
        readonly providerType = providerType;
        override async restoreWorkspace(
          handle: SandboxHandle,
          archive: Uint8Array,
        ) {
          // A slow restore must not serialize unrelated project events.
          await pool.query(
            "SELECT 1 FROM oao.project_event_positions WHERE organization_id=$1 AND project_id=$2 FOR UPDATE NOWAIT",
            [tenant.organizationId, tenant.projectId],
          );
          await super.restoreWorkspace(handle, archive);
        }
        failCapture = false;
        failDestroy = false;
        lostRef?: string;
        async isMissing(id: string) {
          return id === this.lostRef;
        }
        override async findByCreationKey(key: string) {
          const handle = await super.findByCreationKey(key);
          return handle?.providerRef === this.lostRef ? undefined : handle;
        }
        deleted: string[] = [];
        override async captureWorkspace() {
          if (this.failCapture) throw new Error("failed backup");
          return retainedArchive;
        }
        async destroy(id: string, key: string) {
          assert.equal(id, "fake:" + key);
          if (this.failDestroy) throw new Error("ambiguous response");
          this.deleted.push(id);
        }
      }
      const provider = new Provider();
      const options = {
        pool,
        credentialCipher,
        workspaceBackupResolver,
        resolveProvider: ((_type, _options, _capabilities, snapshots) => {
          assert.equal(Boolean(snapshots), providerType === "boxd");
          return provider;
        }) satisfies SandboxProviderResolver,
      };
      const retentionMinutes = providerType === "daytona" ? 0 : 120;
      const factory = (id: RunId) =>
        createProjectFlueSandbox({
          ...tenant,
          ...options,
          runId: id,
          threadId,
          sessionId,
          retentionMinutes,
          providerKey: "retention-" + providerType,
          snapshotId: BOXD_MACHINE_PRESETS[0]!.id,
          network: "none",
          capabilities: ["shell"],
        });
      const settle = async (id: RunId) => {
        await pool.query("UPDATE oao.runs SET state='running' WHERE id=$1", [
          id,
        ]);
        await pool.query("UPDATE oao.runs SET state='completed' WHERE id=$1", [
          id,
        ]);
      };
      const expire = () =>
        pool.query(
          "UPDATE oao.sandbox_instances SET release_at=now() WHERE thread_id=$1",
          [threadId],
        );
      const read = async () =>
        (
          await pool.query<{
            state: string;
            provider_ref: string;
            code: string | null;
            remaining: number;
          }>(
            "SELECT state,provider_ref,safe_error->>'code' AS code,extract(epoch from release_at-now())::int AS remaining FROM oao.sandbox_instances WHERE thread_id=$1",
            [threadId],
          )
        ).rows[0]!;
      const first = factory(runId);
      const workspace = await first.createSandbox({ id: threadId });
      const shell = first
        .tools?.(workspace, { subagents: {} })
        .find((tool) => tool.name === "bash");
      assert.ok(shell);
      await shell.execute(randomUUID(), { command: "pwd" });
      await first.persistWorkspace(workspace);
      const original = await read();
      await releaseDueSandboxes(options);
      assert.deepEqual(provider.deleted, []);
      await settle(runId);
      await assert.rejects(
        shell.execute(randomUUID(), { command: "pwd" }),
        /Stale sandbox command/u,
      );
      if (retentionMinutes) {
        assert.ok((await read()).remaining > 7100);
        await releaseDueSandboxes(options);
        assert.deepEqual(provider.deleted, []);
        await expire();
      }
      // An admitted follow-up wins over a stale timer and cancels it on reuse.
      const resumed = randomUUID() as RunId;
      await seedSandboxRun(pool, resumed, threadId, sessionId);
      await releaseDueSandboxes(options);
      assert.deepEqual(provider.deleted, []);
      const next = factory(resumed);
      const second = await next.createSandbox({ id: threadId });
      assert.equal((await read()).remaining, null);
      assert.equal((await read()).provider_ref, original.provider_ref);
      provider.failCapture = true;
      await assert.rejects(next.persistWorkspace(second));
      await settle(resumed);
      await expire();
      await releaseDueSandboxes(options);
      assert.equal((await read()).code, "sandbox_backup_unverified");
      assert.deepEqual(provider.deleted, []);
      provider.failCapture = false;
      // A queued delegate and an unresolved approval both keep the shared machine.
      const childThread = randomUUID() as ThreadId;
      const child = randomUUID() as RunId;
      await pool.query(
        "INSERT INTO oao.threads (organization_id,project_id,id,title) VALUES ($1,$2,$3,'Child')",
        [tenant.organizationId, tenant.projectId, childThread],
      );
      await pool.query(
        `INSERT INTO oao.thread_workspace_bindings (organization_id,project_id,thread_id,workspace_id,role)
    VALUES ($1,$2,$3,$4,'child')`,
        [tenant.organizationId, tenant.projectId, childThread, threadId],
      );
      await seedSandboxRun(pool, child, childThread, randomUUID() as SessionId);
      await expire();
      await releaseDueSandboxes(options);
      assert.deepEqual(provider.deleted, []);
      await settle(child);
      await pool.query(
        "INSERT INTO oao.approvals (organization_id,project_id,id,run_id,summary) VALUES ($1,$2,$3,$4,'Pending')",
        [tenant.organizationId, tenant.projectId, randomUUID(), child],
      );
      await expire();
      await releaseDueSandboxes(options);
      assert.deepEqual(provider.deleted, []);
      await pool.query(
        "UPDATE oao.approvals SET status='expired',resolved_at=now() WHERE run_id=$1",
        [child],
      );
      // Simulate a process dying before its final command audit write.
      // Give a winding-down command time, then ignore the orphaned row.
      await pool.query(
        "UPDATE oao.sandbox_commands SET state='running',completed_at=NULL WHERE run_id=$1",
        [runId],
      );
      await expire();
      await releaseDueSandboxes(options);
      assert.equal((await read()).state, "running");
      assert.deepEqual(provider.deleted, []);
      await pool.query(
        "UPDATE oao.runs SET settled_at=now()-interval '6 minutes' WHERE id=$1",
        [runId],
      );
      provider.failDestroy = true;
      await expire();
      await releaseDueSandboxes(options);
      assert.equal((await read()).state, "stopping");
      assert.equal((await read()).code, "sandbox_deletion_failed");
      provider.failDestroy = false;
      await expire();
      await Promise.all([
        releaseDueSandboxes({ ...options }),
        releaseDueSandboxes({ ...options }),
      ]);
      assert.deepEqual(provider.deleted, [original.provider_ref]);
      assert.equal((await read()).state, "stopped");
      const followup = randomUUID() as RunId;
      await seedSandboxRun(pool, followup, threadId, sessionId);
      const key = [...storage.objects.keys()].find((key) =>
        key.endsWith("workspace.tar.gz"),
      )!;
      const object = storage.objects.get(key)!;
      storage.objects.delete(key);
      await assert.rejects(
        factory(followup).createSandbox({ id: threadId }),
        /restoration failed/u,
      );
      assert.equal((await read()).code, "sandbox_creation_failed");
      storage.objects.set(key, object);
      const replacement = factory(followup);
      const sandbox = await replacement.createSandbox({ id: threadId });
      assert.deepEqual(Buffer.from(provider.restoredArchive!), retainedArchive);
      assert.notEqual((await read()).provider_ref, original.provider_ref);
      await assert.rejects(
        first.persistWorkspace(workspace),
        /Stale sandbox backup/u,
      );
      await replacement.persistWorkspace(sandbox);
      await settle(followup);
      storage.objects.delete(key);
      await expire();
      await releaseDueSandboxes(options);
      assert.equal((await read()).state, "running");
      assert.equal((await read()).code, "sandbox_backup_unverified");
      storage.objects.set(key, object);
      await expire();
      await releaseDueSandboxes(options);
      assert.equal((await read()).state, "stopped");
      assert.equal(provider.deleted.length, 2);

      // An interrupted restore leaves a disposable, unexposed generation.
      // Retire that machine without replacing the required backup with an
      // empty archive, even after the failed run has settled.
      const interrupted = randomUUID() as RunId;
      await seedSandboxRun(pool, interrupted, threadId, sessionId);
      storage.objects.delete(key);
      await assert.rejects(
        factory(interrupted).createSandbox({ id: threadId }),
        /restoration failed/u,
      );
      await pool.query("UPDATE oao.runs SET state='failed' WHERE id=$1", [
        interrupted,
      ]);
      await expire();
      await releaseDueSandboxes(options);
      assert.equal((await read()).state, "stopped");
      assert.equal(provider.deleted.length, 3);
      assert.ok(!storage.objects.has(key));

      // The provider can also remove a live machine before its deadline.
      // If the replacement fails to restore, cleanup must find the new
      // machine even after the initializing transaction rolls back.
      storage.objects.set(key, object);
      const warm = randomUUID() as RunId;
      await seedSandboxRun(pool, warm, threadId, sessionId);
      const live = factory(warm);
      const machine = await live.createSandbox({ id: threadId });
      await live.persistWorkspace(machine);
      await settle(warm);
      provider.lostRef = (await read()).provider_ref;
      const lost = randomUUID() as RunId;
      await seedSandboxRun(pool, lost, threadId, sessionId);
      storage.objects.delete(key);
      await assert.rejects(
        factory(lost).createSandbox({ id: threadId }),
        /restoration failed/u,
      );
      const replacementKey = provider.calls
        .findLast((call) => call.startsWith("create:"))!
        .slice(7);
      assert.notEqual("fake:" + replacementKey, provider.lostRef);
      await pool.query("UPDATE oao.runs SET state='failed' WHERE id=$1", [
        lost,
      ]);
      await expire();
      await releaseDueSandboxes(options);
      assert.equal(provider.deleted.at(-1), "fake:" + replacementKey);
      assert.equal((await read()).state, "stopped");
      assert.ok(!storage.objects.has(key));
    },
  );
}
