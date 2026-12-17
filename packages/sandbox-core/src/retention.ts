import {
  verifyWorkspaceArchive,
  type WorkspaceBackupIdentity,
  type WorkspaceBackupStore,
} from "@oao/artifact-s3";
import type { SandboxProviderType } from "@oao/contracts";
import {
  withTenantTransaction,
  type PgClient,
  type PgPool,
  type TenantContext,
} from "@oao/db-postgres";
import type { ProviderCredentialCipher } from "@oao/provider-credentials";
import { toolSnapshotStore } from "./tool-snapshots.js";
import type {
  SandboxProviderResolver,
  FlueSandboxProviderPort,
  SandboxEgressPolicy,
  SandboxHandle,
  InstanceRecord,
} from "./index.js";

export interface BackupResolver {
  resolve(
    identity: WorkspaceBackupIdentity,
    transaction?: PgClient,
  ): Promise<WorkspaceBackupStore | undefined>;
}

export function providerCreationKey(
  key: string,
  fence: string,
  managed: boolean,
) {
  return managed ? `${key}:generation:${fence}` : key;
}

interface ReleaseRow {
  id: string;
  creation_key: string;
  creation_fence: string;
  provider_ref: string;
  provider: SandboxProviderType;
  provider_id: string;
  provider_target: string;
  target_preference: string;
  snapshot_id: string;
  egress_policy: SandboxEgressPolicy;
  run_id: WorkspaceBackupIdentity["runId"];
  session_id: WorkspaceBackupIdentity["sessionId"];
  thread_id: WorkspaceBackupIdentity["threadId"];
  state: "creating" | "recovering" | "running" | "stopping";
  backup_generation: string | null;
}

function instanceKey(row: ReleaseRow) {
  return providerCreationKey(row.creation_key, row.creation_fence, true);
}

// The sandbox row lock serializes reservations, finish hooks and the final
// retirement decision. No provider lookup by label can authorize a delete.
async function workspaceBusy(
  tx: PgClient,
  owner: WorkspaceBackupIdentity,
  exceptRun?: string,
) {
  // Dispatch settlement is durable even if a worker dies between a tool
  // call and its final audit write. Allow a winding-down command five
  // minutes after settlement, then treat the abandoned log as stale.
  const result = await tx.query(
    `SELECT 1 FROM oao.agent_workspaces w
       JOIN oao.thread_workspace_bindings b ON b.organization_id=w.organization_id
         AND b.project_id=w.project_id AND b.workspace_id=w.id
       JOIN oao.runs r ON r.organization_id=b.organization_id
         AND r.project_id=b.project_id AND r.thread_id=b.thread_id
      WHERE w.organization_id=$1 AND w.project_id=$2 AND w.owner_thread_id=$3
        AND (
          (r.id IS DISTINCT FROM $4::uuid AND (
          r.settled_at IS NULL OR EXISTS (
            SELECT 1 FROM oao.approvals a WHERE a.organization_id=r.organization_id
             AND a.project_id=r.project_id AND a.run_id=r.id AND a.status='pending'
          ) OR EXISTS (
            SELECT 1 FROM oao.runtime_dispatches d WHERE d.organization_id=r.organization_id
             AND d.project_id=r.project_id AND d.run_id=r.id AND d.state<>'settled'
          ))) OR (
            (r.settled_at IS NULL OR r.settled_at > clock_timestamp()-interval '5 minutes') AND EXISTS (
            SELECT 1 FROM oao.sandbox_commands c WHERE c.organization_id=r.organization_id
             AND c.project_id=r.project_id AND c.run_id=r.id AND c.state IN ('reserved','running')
          ))
        ) LIMIT 1`,
    [owner.organizationId, owner.projectId, owner.threadId, exceptRun ?? null],
  );
  return Boolean(result.rowCount);
}

export async function captureBackup(
  provider: FlueSandboxProviderPort,
  handle: SandboxHandle,
  store: WorkspaceBackupStore,
  tx?: PgClient,
) {
  if (!provider.captureWorkspace)
    throw new Error("Sandbox provider cannot capture workspace backups");
  const archive = await provider.captureWorkspace(handle);
  const files = provider.listWorkspaceFiles
    ? await provider.listWorkspaceFiles(handle)
    : [];
  await store.save(archive, files, tx);
}

export async function persistRetainedWorkspace(
  pool: PgPool,
  record: InstanceRecord,
  provider: FlueSandboxProviderPort,
  handle: SandboxHandle,
  store: WorkspaceBackupStore,
) {
  await withTenantTransaction(pool, record, async (tx) => {
    const params = [
      record.organizationId,
      record.projectId,
      record.id,
      record.fence.toString(),
      handle.providerRef,
    ];
    const current = await tx.query(
      `SELECT 1 FROM oao.sandbox_instances WHERE organization_id=$1 AND project_id=$2 AND id=$3
        AND creation_fence=$4 AND provider_ref=$5 AND state='running' FOR UPDATE`,
      params,
    );
    if (!current.rowCount) throw new Error("Stale sandbox backup");
    // A concurrent delegate could still change files while this archive is
    // being written. Only a capture begun after the other users finish counts.
    const shared = await workspaceBusy(tx, record, record.runId);
    await captureBackup(provider, handle, store, tx);
    await tx.query(
      `UPDATE oao.sandbox_instances s SET backup_generation=CASE WHEN $4 THEN NULL ELSE b.generation END
         FROM oao.thread_workspace_backups b WHERE s.organization_id=$1 AND s.project_id=$2 AND s.id=$3
          AND b.organization_id=s.organization_id AND b.project_id=s.project_id AND b.thread_id=s.thread_id`,
      [record.organizationId, record.projectId, record.id, shared],
    );
  });
}

// Intent is committed before the provider call. A crash or ambiguous delete
// retries the same immutable provider ID. A racing follow-up can finish it too.
async function finishRetirement(
  tx: PgClient,
  tenant: TenantContext,
  row: ReleaseRow,
  provider: FlueSandboxProviderPort,
) {
  if (!provider.destroy) throw new Error("Provider cannot delete sandboxes");
  const current = await tx.query(
    `SELECT 1 FROM oao.sandbox_instances WHERE organization_id=$1 AND project_id=$2
      AND id=$3 AND creation_fence=$4 AND provider_ref=$5 AND state='stopping' FOR UPDATE`,
    [
      tenant.organizationId,
      tenant.projectId,
      row.id,
      row.creation_fence,
      row.provider_ref,
    ],
  );
  if (!current.rowCount) return;
  await provider.destroy(row.provider_ref, instanceKey(row));
  await tx.query(
    `UPDATE oao.sandbox_instances SET state=CASE WHEN backup_generation IS NULL THEN 'failed' ELSE 'stopped' END,
        provider_ref=NULL,release_at=NULL,
        stopped_at=CASE WHEN backup_generation IS NOT NULL THEN clock_timestamp() END,updated_at=clock_timestamp(),safe_error=NULL
      WHERE organization_id=$1 AND project_id=$2 AND id=$3 AND creation_fence=$4
        AND provider_ref=$5 AND state='stopping'`,
    [
      tenant.organizationId,
      tenant.projectId,
      row.id,
      row.creation_fence,
      row.provider_ref,
    ],
  );
}

export async function lockRetainedWorkspace(
  tx: PgClient,
  owner: WorkspaceBackupIdentity,
  runId: string,
  provider: FlueSandboxProviderPort,
  providerId: string,
  target: string | null,
  phase: "reserve" | "initialize",
) {
  const result = await tx.query<ReleaseRow>(
    `SELECT * FROM oao.sandbox_instances WHERE organization_id=$1 AND project_id=$2
      AND thread_id=$3 FOR UPDATE`,
    [owner.organizationId, owner.projectId, owner.threadId],
  );
  const active = await tx.query(
    "SELECT 1 FROM oao.runs WHERE organization_id=$1 AND project_id=$2 AND id=$3 AND settled_at IS NULL",
    [owner.organizationId, owner.projectId, runId],
  );
  if (!active.rowCount) throw new Error("Cannot reopen a settled sandbox run");
  const row = result.rows[0];
  if (
    row?.state === "stopping" ||
    (row?.state === "running" && phase === "reserve")
  ) {
    if (
      row.provider_id !== providerId ||
      (row.provider === "boxd" && row.provider_target !== target)
    )
      throw new Error("Workspace provider mismatch");
    if (row.state === "stopping") {
      await finishRetirement(tx, owner, row, provider);
    } else if (await provider.isMissing?.(row.provider_ref)) {
      // The exact machine vanished outside OAO. Enter the same recovery
      // path as a normal deletion before any replacement is provisioned.
      if (row.backup_generation === null)
        throw new Error("Missing sandbox has no current workspace backup");
      await tx.query(
        `UPDATE oao.sandbox_instances SET state='stopped',provider_ref=NULL,
          stopped_at=clock_timestamp(),release_at=NULL
          WHERE organization_id=$1 AND project_id=$2 AND id=$3`,
        [owner.organizationId, owner.projectId, row.id],
      );
    }
  }
}

interface RetentionOptions {
  onError?: (error: unknown, candidate?: Candidate) => void;
  pool: PgPool;
  credentialCipher: ProviderCredentialCipher;
  workspaceBackupResolver: BackupResolver;
  resolveProvider: SandboxProviderResolver;
}

async function releaseProvider(
  tx: PgClient,
  tenant: TenantContext,
  row: ReleaseRow,
  options: RetentionOptions,
) {
  const result = await tx.query<{
    encrypted_api_key: Buffer;
    encryption_nonce: Buffer;
    encryption_tag: Buffer;
    encryption_key_version: number;
  }>(
    `SELECT encrypted_api_key,encryption_nonce,encryption_tag,encryption_key_version
         FROM oao.project_sandbox_providers WHERE organization_id=$1 AND id=$2 AND provider_type=$3`,
    [tenant.organizationId, row.provider_id, row.provider],
  );
  const config = result.rows[0];
  if (!config) throw new Error("Sandbox provider unavailable");
  const apiKey = options.credentialCipher.decrypt(
    {
      ciphertext: config.encrypted_api_key,
      nonce: config.encryption_nonce,
      tag: config.encryption_tag,
      keyVersion: config.encryption_key_version,
    },
    {
      organizationId: tenant.organizationId,
      providerId: row.provider_id,
      providerType: row.provider,
    },
  );
  // A missed finish hook requires a fresh backup. Reopening its machine
  // needs the same snapshot verification as a normal workspace lookup.
  return options.resolveProvider(
    row.provider,
    {
      apiKey,
      ...(row.target_preference === "provider-default"
        ? {}
        : { target: row.target_preference }),
    },
    [],
    row.provider === "boxd"
      ? toolSnapshotStore(options.pool, tenant, row.provider_id, tx)
      : undefined,
  );
}

type Candidate = TenantContext & { id: string };

async function prepareRelease(options: RetentionOptions, tenant: Candidate) {
  return withTenantTransaction(options.pool, tenant, async (tx) => {
    const ids = [tenant.organizationId, tenant.projectId, tenant.id];
    const {
      rows: [row],
    } = await tx.query<ReleaseRow>(
      `SELECT * FROM oao.sandbox_instances WHERE organization_id=$1 AND project_id=$2 AND id=$3
         AND retention_minutes IS NOT NULL AND release_at<=clock_timestamp()
         AND state IN ('running','stopping','creating','recovering') FOR UPDATE SKIP LOCKED`,
      ids,
    );
    if (!row) return;
    const owner = {
      ...tenant,
      threadId: row.thread_id,
      sessionId: row.session_id,
      runId: row.run_id,
    };
    if (row.state !== "stopping" && (await workspaceBusy(tx, owner))) {
      await tx.query(
        `UPDATE oao.sandbox_instances SET release_at=clock_timestamp()+interval '5 seconds'
        WHERE organization_id=$1 AND project_id=$2 AND id=$3`,
        ids,
      );
      return;
    }
    const provider = await releaseProvider(tx, tenant, row, options);
    if (row.state === "creating" || row.state === "recovering") {
      // Initialization never committed: tools could not have used this
      // generation. Never overwrite the previous archive with a partial restore.
      const handle = await provider.findByCreationKey(
        instanceKey(row),
        row.egress_policy,
        row.snapshot_id,
        "retire",
      );
      if (!handle) {
        await tx.query(
          `UPDATE oao.sandbox_instances SET release_at=NULL
          WHERE organization_id=$1 AND project_id=$2 AND id=$3`,
          ids,
        );
        return;
      }
      row.provider_ref = handle.providerRef;
      row.provider_target = handle.target;
    }
    if (row.state === "running") {
      const resolve = async () => {
        const store = await options.workspaceBackupResolver.resolve(owner, tx);
        if (!store) throw new Error("Workspace backup storage unavailable");
        return store;
      };
      // A cancellation, failed finish hook, or overlapping writers require
      // a fresh snapshot after the entire workspace is quiescent.
      if (row.backup_generation === null) {
        const store = await resolve();
        const handle = await provider.findByCreationKey(
          instanceKey(row),
          row.egress_policy,
          row.snapshot_id,
        );
        if (!handle || handle.providerRef !== row.provider_ref)
          throw new Error("Workspace unavailable for backup");
        await captureBackup(provider, handle, store, tx);
      }
      const backup = await tx.query<{ generation: string }>(
        `SELECT generation FROM oao.thread_workspace_backups
        WHERE organization_id=$1 AND project_id=$2 AND thread_id=$3 AND session_id=$4 FOR UPDATE`,
        [
          tenant.organizationId,
          tenant.projectId,
          row.thread_id,
          row.session_id,
        ],
      );
      const generation = backup.rows[0]?.generation;
      if (
        !generation ||
        (row.backup_generation !== null && row.backup_generation !== generation)
      )
        throw new Error("Workspace backup generation mismatch");
      const store = await resolve();
      const archive = await store.load();
      if (!archive || !(await store.loadManifest()))
        throw new Error("Workspace backup missing");
      await verifyWorkspaceArchive(archive);
      row.backup_generation = generation;
    }
    if (row.state !== "stopping" && (await workspaceBusy(tx, owner))) return;
    await tx.query(
      `UPDATE oao.sandbox_instances SET state='stopping',provider_ref=$4,provider_target=$5,backup_generation=$6,
      release_at=clock_timestamp()+interval '2 minutes' WHERE organization_id=$1 AND project_id=$2 AND id=$3`,
      [...ids, row.provider_ref, row.provider_target, row.backup_generation],
    );
    return { row, provider };
  });
}

export async function releaseDueSandboxes(
  options: RetentionOptions,
  stopped: () => boolean = () => false,
) {
  const { rows } = await options.pool.query<Candidate>(
    'SELECT organization_id AS "organizationId",project_id AS "projectId",id FROM oao.list_due_sandbox_releases()',
  );
  async function defer(candidate: Candidate, retired?: ReleaseRow) {
    const code = retired
      ? "sandbox_deletion_failed"
      : "sandbox_backup_unverified";
    await withTenantTransaction(options.pool, candidate, (tx) =>
      tx.query(
        `UPDATE oao.sandbox_instances SET release_at=clock_timestamp()+interval '30 seconds',safe_error=$4
         WHERE organization_id=$1 AND project_id=$2 AND id=$3 AND
          ((release_at<=clock_timestamp() AND $5::bigint IS NULL) OR
           (state='stopping' AND creation_fence=$5))`,
        [
          candidate.organizationId,
          candidate.projectId,
          candidate.id,
          { code, message: "Sandbox release deferred" },
          retired?.creation_fence ?? null,
        ],
      ),
    );
  }
  // Serialize archive downloads to bound memory, but let slow provider
  // deletions overlap. Keep connections available for ordinary run traffic.
  const limit = Math.max(
    1,
    Math.min(4, Math.floor(options.pool.options.max / 2)),
  );
  const pending = new Set<Promise<void>>();
  try {
    for (const candidate of rows) {
      if (stopped()) break;
      const job = await prepareRelease(options, candidate).catch(
        async (error) => {
          options.onError?.(error, candidate);
          await defer(candidate);
        },
      );
      if (!job) continue;
      const task = withTenantTransaction(options.pool, candidate, (tx) =>
        finishRetirement(tx, candidate, job.row, job.provider),
      )
        .catch((error) => {
          options.onError?.(error, candidate);
          return defer(candidate, job.row);
        })
        .catch(() =>
          console.warn("Sandbox deletion retry could not be scheduled"),
        )
        .finally(() => pending.delete(task));
      pending.add(task);
      if (pending.size >= limit) await Promise.race(pending);
    }
  } finally {
    await Promise.all(pending);
  }
  return rows.length;
}

export function startSandboxRetention(options: RetentionOptions) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let active: Promise<void>;
  async function poll() {
    let delay = 1000;
    try {
      if ((await releaseDueSandboxes(options, () => stopped)) === 32)
        delay = 100;
    } catch (error) {
      options.onError?.(error);
      console.warn("Sandbox retention scan failed");
    }
    if (!stopped)
      timer = setTimeout(() => {
        active = poll();
      }, delay);
  }
  active = poll();
  return {
    async stop() {
      stopped = true;
      clearTimeout(timer);
      await active;
    },
  };
}
