import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { createPool, type PgPool } from "@oao/db-postgres";
import type {
  OrganizationId,
  PrincipalId,
  ProjectArtifactStoreResolverPort,
  ProjectId,
  RunId,
  ThreadId,
} from "@oao/domain";
import {
  fauxAssistantMessage,
  fauxToolCall,
  type FauxResponseStep,
} from "@oao/models-openrouter";
import { createManagedRunDeliveredMessage } from "@oao/runtime-flue";
import { FakeSandboxProvider } from "@oao/sandbox-daytona";
import { ProviderCredentialCipher } from "@oao/provider-credentials";
import { createTestPdf, createTestPng, pngDimensions } from "@oao/testkit";
import { startRuntimeWorker, type RuntimeWorkerHandle } from "../src/main.js";

const databaseUrl = process.env.DATABASE_URL;
const testAdminDatabaseUrl =
  process.env.OAO_TEST_ADMIN_DATABASE_URL ?? databaseUrl;

function uuid(label: string): string {
  const bytes = createHash("sha256").update(label).digest().subarray(0, 16);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const tenant = {
  organizationId: uuid("run-file-images-e2e-org") as OrganizationId,
  projectId: uuid("run-file-images-e2e-project") as ProjectId,
};
const human = uuid("run-file-images-e2e-human") as PrincipalId;
const service = uuid("run-file-images-e2e-service") as PrincipalId;
const storageProviderId = uuid("run-file-images-e2e-storage");
// A macOS Retina screenshot is larger than the 2000 px model bound.
const screenshot = createTestPng(2880, 1800);
const notes = Buffer.from("Compare the screenshot with the release notes.");
const PNG_BASE64_PREFIX = "iVBORw0KGgo";
const IMAGE_RUN_MESSAGE = "What does the screenshot show?";

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  return `{${Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, nested]) => `${JSON.stringify(key)}:${stableJson(nested)}`)
    .join(",")}}`;
}

function runFiles(
  runId: RunId,
  files = [
    { name: "screen.png", contentType: "image/png", bytes: screenshot },
    { name: "notes.txt", contentType: "text/plain", bytes: notes },
  ],
) {
  return files.map((file) => {
    const id = uuid(`${runId}:${file.name}`);
    return {
      manifest: {
        id,
        name: file.name,
        contentType: file.contentType,
        sizeBytes: file.bytes.byteLength,
        sha256: createHash("sha256").update(file.bytes).digest("hex"),
        storageProviderId,
        objectKey: `run-files/runs/${runId}/${id}/${file.name}`,
      },
      bytes: file.bytes,
    };
  });
}

/** In-memory run attachment storage standing in for S3. */
function memoryRunFileStorage(
  objects: ReadonlyMap<
    string,
    { readonly bytes: Buffer; readonly contentType: string }
  >,
  failures: Map<string, number> = new Map(),
  reads: Map<string, number> = new Map(),
  /** Runs whose files never finish downloading. */
  hanging: ReadonlySet<string> = new Set(),
): ProjectArtifactStoreResolverPort {
  return {
    async resolve() {
      return {
        providerId: storageProviderId,
        store: {
          async put() {
            throw new Error("Run file storage is read-only in this test");
          },
          async get(request: {
            readonly tenant: unknown;
            readonly key: string;
          }) {
            for (const [runId, remaining] of failures)
              if (remaining > 0 && request.key.includes(runId)) {
                failures.set(runId, remaining - 1);
                throw new Error("Object storage is temporarily unavailable");
              }
            for (const runId of hanging)
              if (request.key.includes(runId))
                return await new Promise<never>(() => {});
            reads.set(request.key, (reads.get(request.key) ?? 0) + 1);
            const object = objects.get(request.key);
            return object
              ? {
                  tenant: request.tenant,
                  key: request.key,
                  bytes: object.bytes,
                  contentType: object.contentType,
                }
              : undefined;
          },
          async head() {
            return undefined;
          },
          async list() {
            return { prefix: "", folders: [], objects: [], truncated: false };
          },
          async delete() {},
        },
      };
    },
  } as unknown as ProjectArtifactStoreResolverPort;
}

async function seedTenant(pool: PgPool): Promise<void> {
  await pool.query(
    "INSERT INTO oao.organizations (id,slug,name) VALUES ($1,'run-file-images','Run file images')",
    [tenant.organizationId],
  );
  await pool.query(
    "INSERT INTO oao.projects (organization_id,id,slug,name) VALUES ($1,$2,'run-file-images','Run file images')",
    [tenant.organizationId, tenant.projectId],
  );
  await pool.query(
    `INSERT INTO oao.principals (organization_id,project_id,id,kind,subject,scopes)
     VALUES ($1,$2,$3,'human','run-file-images-human',ARRAY['*']),
            ($1,$2,$4,'service','run-file-images-service',ARRAY['*'])`,
    [tenant.organizationId, tenant.projectId, human, service],
  );
}

async function seedFileAgent(
  pool: PgPool,
  label: string,
  modelPreset: string,
  delegateVersionId?: string,
): Promise<string> {
  const agentId = uuid(`${label}-agent`);
  const versionId = uuid(`${label}-version`);
  const config = {
    systemPrompt: "Inspect the requested files.",
    modelPreset,
    tools: [],
    ...(delegateVersionId
      ? {
          delegates: [
            {
              key: "reader",
              description: "Read a document",
              agentVersionId: delegateVersionId,
              maxParallel: 1,
            },
          ],
        }
      : {}),
    sandbox: {
      enabled: true,
      provider: "test-daytona",
      snapshotId: uuid("run-file-images-e2e-snapshot"),
      network: "none",
      capabilities: ["filesystem_read", "shell"],
    },
    limits: { maxTurns: 8, timeoutMs: 20_000 },
  };
  await pool.query(
    `INSERT INTO oao.agent_definitions (organization_id,project_id,id,agent_key,name)
     VALUES ($1,$2,$3,$4,$4)`,
    [tenant.organizationId, tenant.projectId, agentId, label],
  );
  await pool.query(
    `INSERT INTO oao.agent_versions (
       organization_id,project_id,id,agent_definition_id,version,config,content_hash,
       created_by_principal_id
     ) VALUES ($1,$2,$3,$4,1,$5,$6,$7)`,
    [
      tenant.organizationId,
      tenant.projectId,
      versionId,
      agentId,
      config,
      createHash("sha256").update(stableJson(config)).digest(),
      human,
    ],
  );
  return versionId;
}

async function seedFileRun(
  pool: PgPool,
  label: string,
  modelPreset: string,
  objects: Map<string, { bytes: Buffer; contentType: string }>,
  delegateVersionId?: string,
  files?: Parameters<typeof runFiles>[1],
): Promise<RunId> {
  const threadId = uuid(`${label}-thread`) as ThreadId;
  const sessionId = uuid(`${label}-session`);
  const versionId = await seedFileAgent(
    pool,
    label,
    modelPreset,
    delegateVersionId,
  );
  await pool.query(
    "INSERT INTO oao.threads (organization_id,project_id,id,title) VALUES ($1,$2,$3,$4)",
    [tenant.organizationId, tenant.projectId, threadId, label],
  );
  await pool.query(
    `INSERT INTO oao.sessions (organization_id,project_id,id,thread_id,agent_version_id)
     VALUES ($1,$2,$3,$4,$5)`,
    [tenant.organizationId, tenant.projectId, sessionId, threadId, versionId],
  );
  return seedRunOnThread(pool, label, label, objects, files);
}

/** Adds an image run to the thread that {@link seedFileRun} seeded for `label`. */
async function seedRunOnThread(
  pool: PgPool,
  label: string,
  runLabel: string,
  objects: Map<string, { bytes: Buffer; contentType: string }>,
  inputs?: Parameters<typeof runFiles>[1],
): Promise<RunId> {
  const runId = uuid(`${runLabel}-run`) as RunId;
  const files = runFiles(runId, inputs);
  for (const file of files)
    objects.set(file.manifest.objectKey, {
      bytes: file.bytes,
      contentType: file.manifest.contentType,
    });
  await pool.query(
    `INSERT INTO oao.runs (
       organization_id,project_id,id,thread_id,session_id,agent_version_id,
       created_by_principal_id,idempotency_key,input_public
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [
      tenant.organizationId,
      tenant.projectId,
      runId,
      uuid(`${label}-thread`),
      uuid(`${label}-session`),
      uuid(`${label}-version`),
      human,
      `run-file-images:${runLabel}`,
      {
        message: inputs
          ? "Ask the reader about the second PDF."
          : IMAGE_RUN_MESSAGE,
        files: files.map((file) => file.manifest),
      },
    ],
  );
  return runId;
}

/**
 * Reserves an image run the way a worker before native image input did: with
 * the hash of its text-only signal and no Flue receipt.
 */
async function reserveTextOnlyAdmission(
  pool: PgPool,
  label: string,
  runId: RunId,
): Promise<void> {
  const threadId = uuid(`${label}-thread`);
  const instance = await pool.query<{
    snapshot_hash: Buffer;
    flue_instance_id: string;
  }>(
    `SELECT snapshot_hash,flue_instance_id FROM oao.runtime_thread_instances
      WHERE organization_id=$1 AND project_id=$2 AND thread_id=$3`,
    [tenant.organizationId, tenant.projectId, threadId],
  );
  const { snapshot_hash: snapshotHash, flue_instance_id: flueInstanceId } =
    instance.rows[0] ?? assert.fail("The thread has no runtime instance");
  const snapshotHex = snapshotHash.toString("hex");
  const deliveredMessage = createManagedRunDeliveredMessage({
    delivery: {
      version: "1",
      runId,
      sessionId: uuid(`${label}-session`),
      snapshotHash: snapshotHex,
    },
    message: IMAGE_RUN_MESSAGE,
    files: runFiles(runId).map((file) => file.manifest),
  });
  const requestHash = createHash("sha256")
    .update(
      JSON.stringify({ runId, snapshotHash: snapshotHex, deliveredMessage }),
    )
    .digest();
  const admissionKey = `run:${runId}`;
  const head = await pool.query<{ fence: string }>(
    "SELECT (oao.reserve_thread_admission($1,$2,$3,$4,$5,$6)).fence",
    [
      tenant.organizationId,
      tenant.projectId,
      threadId,
      runId,
      admissionKey,
      requestHash,
    ],
  );
  await pool.query(
    `INSERT INTO oao.runtime_dispatches (
       organization_id,project_id,run_id,thread_id,admission_key,request_hash,
       snapshot_hash,state,fence,flue_conversation_id,deadline_at
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,'reserved',$8,$9,
       clock_timestamp()+interval '20 seconds')`,
    [
      tenant.organizationId,
      tenant.projectId,
      runId,
      threadId,
      admissionKey,
      requestHash,
      snapshotHash,
      head.rows[0]?.fence,
      flueInstanceId,
    ],
  );
}

async function waitForSettled(
  pool: PgPool,
  runId: RunId,
  expected: "completed" | "failed",
): Promise<void> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const result = await pool.query<{ state: string }>(
      "SELECT state FROM oao.runs WHERE organization_id=$1 AND project_id=$2 AND id=$3",
      [tenant.organizationId, tenant.projectId, runId],
    );
    const state = result.rows[0]?.state;
    if (state === expected) return;
    if (
      state === "completed" ||
      state === "failed" ||
      state === "cancelled" ||
      state === "timed_out"
    )
      throw new Error(`File run ended in ${state}, expected ${expected}`);
    if (Date.now() >= deadline) throw new Error(`File run stayed in ${state}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

test.before(async () => {
  if (!databaseUrl || !testAdminDatabaseUrl) return;
  const pool = createPool(testAdminDatabaseUrl);
  try {
    await seedTenant(pool);
  } finally {
    await pool.end();
  }
});

const admitWake = (runId: RunId) => ({
  ...tenant,
  id: uuid(`run-file-images-wake:${runId}`),
  runId,
  dispatchKey: `admit:${runId}`,
  kind: "admit" as const,
  payload: { reason: "integration_test" },
  attempts: 1,
  fence: 1n,
});

// Attachment bytes stay in Flue's attachment store; OAO's own rows hold none.
async function assertNoLeaks(pool: PgPool, prefix: string) {
  const leaks = await pool.query<{ source: string }>(
    `SELECT 'product_events' AS source FROM oao.product_events
          WHERE organization_id=$1 AND public_payload::text LIKE $2
         UNION ALL
         SELECT 'sandbox_commands' FROM oao.sandbox_commands
          WHERE organization_id=$1
            AND (safe_command::text LIKE $2 OR safe_result::text LIKE $2)
         UNION ALL
         SELECT 'model_invocations' FROM oao.model_invocations
          WHERE organization_id=$1
            AND (safe_request::text LIKE $2 OR safe_response::text LIKE $2)
         UNION ALL
         SELECT 'messages' FROM oao.messages
          WHERE organization_id=$1 AND redacted_content LIKE $2
         UNION ALL
         SELECT 'runs' FROM oao.runs
          WHERE organization_id=$1 AND input_public::text LIKE $2`,
    [tenant.organizationId, `%${prefix}%`],
  );
  assert.deepEqual(leaks.rows, []);
}

interface ObservedInput {
  readonly text: string;
  readonly images: readonly {
    readonly mimeType: string;
    readonly width: number;
    readonly height: number;
  }[];
}

test(
  "image run files reach a vision model natively and a text-only model as a note",
  { skip: databaseUrl ? false : "DATABASE_URL is required", timeout: 60_000 },
  async () => {
    assert.ok(databaseUrl);
    assert.ok(testAdminDatabaseUrl);
    const pool = createPool(testAdminDatabaseUrl);
    const objects = new Map<string, { bytes: Buffer; contentType: string }>();
    const observed = new Map<string, ObservedInput>();
    const respond: FauxResponseStep = (context, _options, _state, model) => {
      const user = context.messages.findLast(
        (message) => message.role === "user",
      );
      assert.ok(user && user.role === "user");
      const content =
        typeof user.content === "string"
          ? [{ type: "text" as const, text: user.content }]
          : user.content;
      observed.set(model.id, {
        text: content
          .flatMap((block) => (block.type === "text" ? [block.text] : []))
          .join("\n"),
        images: content.flatMap((block) =>
          block.type === "image"
            ? [
                {
                  mimeType: block.mimeType,
                  ...pngDimensions(Buffer.from(block.data, "base64")),
                },
              ]
            : [],
        ),
      });
      return fauxAssistantMessage(`${model.id}:answered`);
    };
    const storageFailures = new Map<string, number>();
    const storageReads = new Map<string, number>();
    const hangingRuns = new Set<string>();
    const startWorker = () =>
      startRuntimeWorker({
        databaseUrl,
        listen: false,
        env: { ...process.env, OAO_RUNTIME_SERVICE_PRINCIPAL_ID: service },
        daytonaProvider: new FakeSandboxProvider(),
        fakeResponses: Array.from({ length: 4 }, () => respond),
        runFileStorage: memoryRunFileStorage(
          objects,
          storageFailures,
          storageReads,
          hangingRuns,
        ),
        runFileDownloadTimeoutMs: 500,
        backgroundWakes: false,
      });
    let worker: RuntimeWorkerHandle | undefined;
    try {
      worker = await startWorker();

      const visionRunId = await seedFileRun(
        pool,
        "run-file-images-vision",
        "local-vision",
        objects,
      );
      const textRunId = await seedFileRun(
        pool,
        "run-file-images-text",
        "local-default",
        objects,
      );
      const missingRunId = await seedFileRun(
        pool,
        "run-file-images-missing",
        "local-vision",
        objects,
      );
      const outageRunId = await seedFileRun(
        pool,
        "run-file-images-outage",
        "local-vision",
        objects,
      );
      const hungRunId = await seedFileRun(
        pool,
        "run-file-images-hung",
        "local-vision",
        objects,
      );
      for (const key of objects.keys())
        if (key.includes(missingRunId) && key.endsWith("/screen.png"))
          objects.delete(key);
      // One storage error is retried within the attempt; an outage that
      // outlasts the retries fails the run before anything is sent.
      storageFailures.set(visionRunId, 1);
      storageFailures.set(outageRunId, Number.POSITIVE_INFINITY);
      // A download that never finishes times out like an outage, so it
      // cannot hold the worker.
      hangingRuns.add(hungRunId);
      for (const [runId, expected] of [
        [visionRunId, "completed"],
        [textRunId, "completed"],
        // A missing object still fails the run when the sandbox copy is made,
        // instead of stalling admission.
        [missingRunId, "failed"],
        [outageRunId, "failed"],
        [hungRunId, "failed"],
      ] as const) {
        await worker.orchestrator.handleWake(admitWake(runId));
        await waitForSettled(pool, runId, expected);
      }
      for (const runId of [outageRunId, hungRunId]) {
        const outage = await pool.query<{
          code: string | null;
          reserved: boolean;
        }>(
          `SELECT
             (SELECT public_payload->>'code' FROM oao.product_events
               WHERE organization_id=$1 AND aggregate_id=$2
                 AND event_kind='run.state_changed'
                 AND public_payload->>'state'='failed') AS code,
             EXISTS (SELECT 1 FROM oao.runtime_dispatches
               WHERE organization_id=$1 AND run_id=$2) AS reserved`,
          [tenant.organizationId, runId],
        );
        assert.deepEqual(outage.rows[0], {
          code: "run_file_storage_unavailable",
          reserved: false,
        });
      }
      await worker.stop();
      worker = undefined;

      const vision = observed.get("deterministic-vision");
      assert.ok(vision);
      assert.deepEqual(vision.images, [
        { mimeType: "image/png", width: 2000, height: 1250 },
      ]);
      assert.match(
        vision.text,
        /image input: attached as image 1, converted to image\/png at 2000x1250 px/u,
      );
      assert.match(vision.text, /\.oao\/attachments\/.+\/notes\.txt/u);

      const textOnly = observed.get("deterministic");
      assert.ok(textOnly);
      assert.deepEqual(textOnly.images, []);
      assert.match(
        textOnly.text,
        /image input: not attached: the agent's model does not accept image input/u,
      );

      const replies = await pool.query<{ run_id: string; reply: string }>(
        `SELECT run_id,redacted_content AS reply FROM oao.messages
          WHERE organization_id=$1 AND project_id=$2 AND role='assistant'
          ORDER BY run_id`,
        [tenant.organizationId, tenant.projectId],
      );
      assert.deepEqual(
        new Map(replies.rows.map((row) => [row.run_id, row.reply])),
        new Map([
          [visionRunId, "deterministic-vision:answered"],
          [textRunId, "deterministic:answered"],
        ]),
      );
      await assertNoLeaks(pool, PNG_BASE64_PREFIX);
      // An image run reserved before native image input recovers with the
      // text-only signal it was admitted with. Only the sandbox copy reads
      // its files, so recovery does not wait for storage to load images.
      observed.clear();
      worker = await startWorker();
      const legacyRunId = await seedRunOnThread(
        pool,
        "run-file-images-vision",
        "run-file-images-legacy",
        objects,
      );
      await reserveTextOnlyAdmission(
        pool,
        "run-file-images-vision",
        legacyRunId,
      );
      await worker.orchestrator.handleWake(admitWake(legacyRunId));
      await waitForSettled(pool, legacyRunId, "completed");
      const legacy = observed.get("deterministic-vision");
      assert.ok(legacy);
      assert.deepEqual(legacy.images, []);
      const [imageReads, notesReads] = runFiles(legacyRunId).map((file) =>
        storageReads.get(file.manifest.objectKey),
      );
      assert.ok(notesReads && notesReads > 0);
      assert.equal(imageReads, notesReads);
    } finally {
      await worker?.stop();
      await pool.end();
    }
  },
);

async function seedPdfPreset(pool: PgPool) {
  const key = Buffer.alloc(32, 3);
  const providerId = uuid("pdf-provider");
  const encrypted = new ProviderCredentialCipher(key).encrypt("test-only", {
    organizationId: tenant.organizationId,
    providerId,
    providerType: "openrouter",
    keyVersion: 1,
  });
  await pool.query(
    `INSERT INTO oao.project_model_providers (
            organization_id,id,provider_key,display_name,provider_type,
            encrypted_api_key,encryption_nonce,encryption_tag,
            encryption_key_version,credential_fingerprint,created_by_principal_id
          ) VALUES ($1,$2,'documents','Documents','openrouter',$3,$4,$5,$6,$7,$8)`,
    [
      tenant.organizationId,
      providerId,
      encrypted.ciphertext,
      encrypted.nonce,
      encrypted.tag,
      encrypted.keyVersion,
      encrypted.fingerprint,
      human,
    ],
  );
  await pool.query(
    `INSERT INTO oao.project_model_presets (
            organization_id,project_id,id,preset_key,display_name,model,routing,provider_id,created_by_principal_id
          ) VALUES ($1,$2,$3,'pdf-reader-v1','Reader','openrouter/@preset/document-reader','{}',$4,$5)`,
    [
      tenant.organizationId,
      tenant.projectId,
      uuid("pdf-preset"),
      providerId,
      human,
    ],
  );

  return key.toString("base64");
}

test(
  "only the delegate that reads a shared PDF receives its bytes, once per attempt",
  { skip: databaseUrl ? false : "DATABASE_URL is required", timeout: 60_000 },
  async (t) => {
    assert.ok(databaseUrl);
    assert.ok(testAdminDatabaseUrl);
    const pool = createPool(testAdminDatabaseUrl);
    let worker: RuntimeWorkerHandle | undefined;
    const objects = new Map<string, { bytes: Buffer; contentType: string }>();
    try {
      const key = await seedPdfPreset(pool);
      const child = await seedFileAgent(pool, "reader", "pdf-reader-v1");
      const pdfs = ["first.pdf", "second.pdf"].map((name) => ({
        name,
        contentType: "application/pdf",
        bytes: createTestPdf(name),
      }));
      const root = await seedFileRun(
        pool,
        "pdf-parent",
        "local-default",
        objects,
        child,
        pdfs,
      );
      const path = `.oao/attachments/${root}/second.pdf`;
      const requests: string[] = [];
      t.mock.method(
        globalThis,
        "fetch",
        async (url: unknown, init: RequestInit) => {
          if (
            String(url) ===
            "https://openrouter.ai/api/v1/presets/document-reader"
          )
            return Response.json({
              data: {
                slug: "document-reader",
                status: "active",
                designated_version: { config: { model: "openai/gpt-4.1" } },
              },
            });
          if (
            String(url) ===
            "https://openrouter.ai/api/v1/models/openai/gpt-4.1/endpoints"
          )
            return Response.json({
              data: {
                id: "openai/gpt-4.1",
                architecture: { input_modalities: ["text", "image", "file"] },
                endpoints: [{ tag: "openai", status: 0 }],
              },
            });
          assert.equal(String(url), "https://openrouter.ai/api/v1/responses");
          requests.push(String(init.body));
          // Fail the first request with the PDF. Flue must retry the
          // original call and result without appending another document.
          if (requests.length === 2)
            return Response.json(
              { error: { message: "Service unavailable" } },
              { status: 503 },
            );
          const item =
            requests.length === 1
              ? {
                  type: "function_call",
                  id: "fc_read",
                  call_id: "call_read",
                  name: "read",
                  arguments: JSON.stringify({ path }),
                }
              : {
                  type: "message",
                  id: "msg_read",
                  role: "assistant",
                  content: [{ type: "output_text", text: "Inspected." }],
                };
          const events = [
            {
              type: "response.output_item.added",
              output_index: 0,
              item: { ...item, arguments: "", content: [] },
            },
            ...(item.type === "message"
              ? [
                  {
                    type: "response.output_text.delta",
                    output_index: 0,
                    delta: "Inspected.",
                  },
                ]
              : []),
            { type: "response.output_item.done", output_index: 0, item },
            {
              type: "response.completed",
              response: {
                id: "resp_read",
                status: "completed",
                output: [item],
              },
            },
          ];
          return new Response(
            events
              .map((event) => `data: ${JSON.stringify(event)}\n\n`)
              .join(""),
            { headers: { "Content-Type": "text/event-stream" } },
          );
        },
      );
      // The fake creates a new filesystem per connection by default.
      // Reconnect only when OAO resolved the same workspace handle.
      const fake = new FakeSandboxProvider();
      const connect = fake.flueFactory.bind(fake);
      const workspaces = new Map<
        string,
        ReturnType<ReturnType<typeof connect>["createSandbox"]>
      >();
      fake.flueFactory = (handle, options) => {
        const factory = connect(handle, options);
        return {
          ...factory,
          createSandbox(input) {
            const workspace =
              workspaces.get(handle.providerRef) ??
              factory.createSandbox(input);
            workspaces.set(handle.providerRef, workspace);
            return workspace;
          },
        };
      };
      const parent: string[] = [];
      const coordinate: FauxResponseStep = (context) => {
        parent.push(JSON.stringify(context.messages));
        if (parent.length === 2) {
          // A new delivery to the same child replays the persisted tool
          // attachment, even though no second read was requested.
          const result = context.messages.find((m) => m.role === "toolResult");
          const text = result?.content[0];
          assert.ok(text?.type === "text");
          const { delegationId } = JSON.parse(text.text).value;
          return fauxAssistantMessage(
            [
              fauxToolCall("message_agent", {
                delegationId,
                prompt: "Confirm your previous answer.",
              }),
            ],
            { stopReason: "toolUse" },
          );
        }
        return parent.length === 1
          ? fauxAssistantMessage(
              [
                fauxToolCall("delegate_agent", {
                  agent: "reader",
                  prompt: `Inspect ${path}`,
                }),
              ],
              { stopReason: "toolUse" },
            )
          : fauxAssistantMessage("Done.");
      };
      worker = await startRuntimeWorker({
        databaseUrl,
        listen: false,
        daytonaProvider: fake,
        env: {
          ...process.env,
          OAO_RUNTIME_SERVICE_PRINCIPAL_ID: service,
          OAO_CREDENTIAL_ENCRYPTION_KEY: key,
        },
        fakeResponses: [coordinate, coordinate, coordinate],
        runFileStorage: memoryRunFileStorage(objects),
      });
      await worker.orchestrator.handleWake(admitWake(root));
      await waitForSettled(pool, root, "completed");
      assert.equal(workspaces.size, 1);
      assert.equal(parent.length, 3);
      assert.match(parent[1]!, /Inspected/u);
      assert.equal(requests.length, 4);
      const prefix = "JVBERi0";
      assert.ok(!parent.join("").includes(prefix));
      assert.ok(!requests[0]!.includes(prefix));
      for (const request of requests.slice(1)) {
        const body = JSON.parse(request);
        const result = body.input.find(
          (item: { type: string }) => item.type === "function_call_output",
        );
        assert.equal(body.model, "@preset/document-reader");
        assert.deepEqual(body.plugins, [
          { id: "file-parser", pdf: { engine: "native" } },
        ]);
        assert.equal(result.call_id, "call_read");
        // The cache marker moves to the newest message on follow-up.
        const file = result.output.at(-1);
        assert.equal(file.type, "input_file");
        assert.equal(file.filename, "second.pdf");
        assert.equal(
          file.file_data,
          `data:application/pdf;base64,${pdfs[1]!.bytes.toString("base64")}`,
        );
        assert.equal(request.split(prefix).length, 2);
      }

      const reads = await pool.query(
        `SELECT command_key FROM oao.sandbox_commands
          WHERE organization_id=$1 AND safe_command->>'toolName'='read'`,
        [tenant.organizationId],
      );
      assert.equal(reads.rowCount, 1);
      await assertNoLeaks(pool, prefix);
    } finally {
      await worker?.stop();
      await pool.end();
    }
  },
);
