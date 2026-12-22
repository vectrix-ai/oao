import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  withTenantTransaction,
  type PgClient,
  type PgPool,
  type TenantContext,
} from "./index.js";

type Registration = TenantContext & { runId: string; registrationId: string };
type Snapshot = { name: string; mediaType: string; bytes: Buffer };
type Metadata = {
  fileId: string;
  name: string;
  mediaType: string;
  sizeBytes: number;
  sha256: string;
  expiresAt: Date;
};

function digest(value: string | Buffer) {
  return createHash("sha256").update(value).digest();
}

async function audit(
  tx: PgClient,
  tenant: TenantContext,
  action: string,
  fileId: string,
  runId: string,
  detail: Record<string, unknown>,
) {
  await tx.query(
    `SELECT oao.append_audit_entry(organization_id,project_id,$4,created_by_principal_id,$5,'file_reference',$6,$7,clock_timestamp())
     FROM oao.runs WHERE organization_id=$1 AND project_id=$2 AND id=$3`,
    [
      tenant.organizationId,
      tenant.projectId,
      runId,
      randomUUID(),
      action,
      fileId,
      { runId, ...detail },
    ],
  );
}

const metadata = `id AS "fileId",name,media_type AS "mediaType",octet_length(content) AS "sizeBytes",sha256,expires_at AS "expiresAt"`;

export async function registerFile(
  pool: PgPool,
  input: Registration,
  ttlMinutes: number,
  read: () => Promise<Snapshot | undefined>,
) {
  const keys = [
    input.organizationId,
    input.projectId,
    input.runId,
    input.registrationId,
  ];
  const existing = async (tx: PgClient) =>
    (
      await tx.query<Metadata>(
        `SELECT ${metadata} FROM oao.file_references WHERE organization_id=$1 AND project_id=$2 AND run_id=$3 AND registration_id=$4`,
        keys,
      )
    ).rows[0];
  const prior = await withTenantTransaction(pool, input, existing);
  if (prior) return prior;
  const snapshot = await read();
  if (!snapshot) return undefined;
  return withTenantTransaction(pool, input, async (tx) => {
    const row = (
      await tx.query<Metadata>(
        `INSERT INTO oao.file_references(organization_id,project_id,run_id,registration_id,id,name,media_type,content,sha256,expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,clock_timestamp()+make_interval(mins=>$10))
       ON CONFLICT (organization_id,project_id,run_id,registration_id) DO NOTHING RETURNING ${metadata}`,
        [
          ...keys,
          "oaofile_" + randomBytes(32).toString("hex"),
          snapshot.name,
          snapshot.mediaType,
          snapshot.bytes,
          digest(snapshot.bytes).toString("hex"),
          ttlMinutes,
        ],
      )
    ).rows[0];
    if (!row) return existing(tx);
    await audit(
      tx,
      input,
      "file_reference.registered",
      row.fileId,
      input.runId,
      {
        sizeBytes: row.sizeBytes,
        sha256: row.sha256,
        expiresAt: row.expiresAt,
      },
    );
    return row;
  });
}

// Issued inside the transaction that admits one authorized MCP attempt.
export async function grantFileDelivery(
  tx: PgClient,
  tenant: TenantContext & { sessionId: string },
  toolCallId: string,
  fileId: string,
  timeoutMs: number,
) {
  const token = randomBytes(32).toString("hex");
  const result = await tx.query(
    `INSERT INTO oao.file_deliveries(organization_id,project_id,tool_call_id,attempt,file_id,token_hash,expires_at)
     SELECT f.organization_id,f.project_id,$4,1,f.id,$5,least(f.expires_at,clock_timestamp()+$6*interval '1 millisecond')
     FROM oao.file_references f JOIN oao.runs r ON (r.organization_id,r.project_id,r.id)=(f.organization_id,f.project_id,f.run_id)
     WHERE f.organization_id=$1 AND f.project_id=$2 AND r.session_id=$3 AND f.id=$7 AND f.expires_at>clock_timestamp()`,
    [
      tenant.organizationId,
      tenant.projectId,
      tenant.sessionId,
      toolCallId,
      digest(token),
      timeoutMs,
      fileId,
    ],
  );
  return result.rowCount ? token : undefined;
}

export async function downloadFileReference(
  pool: PgPool,
  fileId: string,
  token: string,
) {
  const hash = digest(token);
  const tenant = (
    await pool.query<TenantContext>(
      "SELECT * FROM oao.file_delivery_tenant($1)",
      [hash],
    )
  ).rows[0];
  if (!tenant) return undefined;
  return withTenantTransaction(pool, tenant, async (tx) => {
    const file = (
      await tx.query<{
        content: Buffer;
        sha256: string;
        run_id: string;
        tool_call_id: string;
        server_version_id: string;
      }>(
        `SELECT f.content,f.sha256,a.run_id,a.tool_call_id,a.server_version_id
       FROM oao.file_deliveries d
       JOIN oao.file_references f ON (f.organization_id,f.project_id,f.id)=(d.organization_id,d.project_id,d.file_id)
       JOIN oao.mcp_call_attempts a ON (a.organization_id,a.project_id,a.tool_call_id,a.attempt)=(d.organization_id,d.project_id,d.tool_call_id,d.attempt)
       JOIN oao.runs r ON (r.organization_id,r.project_id,r.id)=(a.organization_id,a.project_id,a.run_id)
       WHERE d.organization_id=$1 AND d.project_id=$2 AND d.token_hash=$3 AND d.file_id=$4
         AND a.state='started' AND r.settled_at IS NULL AND r.cancellation_requested_at IS NULL
         AND d.expires_at>clock_timestamp() AND f.expires_at>clock_timestamp()`,
        [tenant.organizationId, tenant.projectId, hash, fileId],
      )
    ).rows[0];
    if (!file || digest(file.content).toString("hex") !== file.sha256)
      return undefined;
    await audit(tx, tenant, "file_reference.accessed", fileId, file.run_id, {
      toolCallId: file.tool_call_id,
      serverVersionId: file.server_version_id,
    });
    return file.content;
  });
}

export async function expireFileReferences(pool: PgPool) {
  const due = await pool.query<TenantContext & { id: string }>(
    "SELECT * FROM oao.list_due_file_references()",
  );
  for (const item of due.rows)
    await withTenantTransaction(pool, item, async (tx) => {
      const row = (
        await tx.query<{ run_id: string }>(
          "DELETE FROM oao.file_references WHERE organization_id=$1 AND project_id=$2 AND id=$3 AND expires_at<=now() RETURNING run_id",
          [item.organizationId, item.projectId, item.id],
        )
      ).rows[0];
      if (row)
        await audit(
          tx,
          item,
          "file_reference.expired",
          item.id,
          row.run_id,
          {},
        );
    });
}
