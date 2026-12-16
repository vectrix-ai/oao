import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
  withTenantTransaction,
  type PgClient,
  type PgPool,
  type TenantContext,
} from "@oao/db-postgres";

export interface ToolSnapshot {
  readonly id: string;
  readonly name: string;
  readonly version: number;
}

export interface ToolSnapshotStore {
  trusted(
    region: string,
    preset: string,
    source: ToolSnapshot,
  ): Promise<boolean>;
  resolve(
    region: string,
    preset: string,
    digest: string,
    available: (snapshot: ToolSnapshot) => Promise<boolean>,
    build: () => Promise<ToolSnapshot>,
  ): Promise<ToolSnapshot>;
}

// Share work within a worker. Cross-worker coordination uses a short transaction.
const pending = new WeakMap<PgPool, Map<string, Promise<ToolSnapshot>>>();

// Retained workspaces already own a tenant transaction during creation.
// Reuse that connection so a single-connection pool can still provision.
export function toolSnapshotStore(
  pool: PgPool,
  tenant: TenantContext,
  providerId: string,
  transaction?: PgClient,
): ToolSnapshotStore {
  const run = <T>(fn: (tx: PgClient) => Promise<T>) =>
    transaction ? fn(transaction) : withTenantTransaction(pool, tenant, fn);
  return {
    trusted: (region, preset, source) =>
      run(async (tx) => {
        const row = await tx.query(
          `SELECT 1 FROM oao.sandbox_tool_snapshots
         WHERE organization_id=$1 AND provider_id=$2 AND region=$3 AND preset_id=$4
           AND snapshot_id=$5 AND snapshot_name=$6 AND snapshot_version=$7`,
          [
            tenant.organizationId,
            providerId,
            region,
            preset,
            source.id,
            source.name,
            source.version,
          ],
        );
        return row.rowCount === 1;
      }),
    async resolve(region, preset, digest, available, build) {
      const key = [tenant.organizationId, providerId, region, preset, digest];
      const latest = async (tx: PgClient) =>
        (
          await tx.query<ToolSnapshot>(
            `SELECT snapshot_id AS id, snapshot_name AS name, snapshot_version AS version
         FROM oao.sandbox_tool_snapshots
         WHERE organization_id=$1 AND provider_id=$2 AND region=$3 AND preset_id=$4 AND archive_sha256=$5
         ORDER BY created_at DESC LIMIT 1`,
            key,
          )
        ).rows[0];
      if (transaction) {
        const pin = await latest(transaction);
        if (pin && (await available(pin))) return pin;
        throw new Error("Prepared tool snapshot unavailable");
      }
      const lockKey = key.join(":");
      const create = async () => {
        // Allow a slow build to finish within the builder’s 15-minute lifetime.
        const deadline = Date.now() + 16 * 60_000;
        const owner = randomUUID();
        const release = (tx: PgClient) =>
          tx.query(
            `DELETE FROM oao.sandbox_tool_snapshot_builds
           WHERE organization_id=$1 AND provider_id=$2 AND region=$3 AND preset_id=$4
             AND archive_sha256=$5 AND owner_id=$6`,
            [...key, owner],
          );
        while (Date.now() < deadline) {
          const existing = await run(latest);
          if (existing && (await available(existing))) return existing;
          const claimed = await run(async (tx) => {
            const result = await tx.query(
              `INSERT INTO oao.sandbox_tool_snapshot_builds AS b
               (organization_id,provider_id,region,preset_id,archive_sha256,owner_id,expires_at)
               VALUES ($1,$2,$3,$4,$5,$6,clock_timestamp()+interval '45 seconds')
               ON CONFLICT (organization_id,provider_id,region,preset_id,archive_sha256)
               DO UPDATE SET owner_id=excluded.owner_id, expires_at=excluded.expires_at
               WHERE b.expires_at<=clock_timestamp()`,
              [...key, owner],
            );
            if (!result.rowCount) return false;
            // Another worker may have finished between lookup and claim.
            if ((await latest(tx))?.id === existing?.id) return true;
            await release(tx);
            return false;
          });
          if (!claimed) {
            await delay(500);
            continue;
          }
          // A crashed worker stops renewing. An owner check fences both late
          // heartbeat requests and publication after another worker takes over.
          const heartbeat = setInterval(() => {
            void run((tx) =>
              tx.query(
                `UPDATE oao.sandbox_tool_snapshot_builds
               SET expires_at=clock_timestamp()+interval '45 seconds'
               WHERE organization_id=$1 AND provider_id=$2 AND region=$3 AND preset_id=$4
                 AND archive_sha256=$5 AND owner_id=$6`,
                [...key, owner],
              ),
            ).catch(() => undefined);
          }, 10_000);
          try {
            const snapshot = await build();
            await run(async (tx) => {
              if (!(await release(tx)).rowCount)
                throw new Error("Lost tool snapshot build lease");
              await tx.query(
                `INSERT INTO oao.sandbox_tool_snapshots
                 (organization_id,provider_id,region,preset_id,archive_sha256,snapshot_id,snapshot_name,snapshot_version)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
                [...key, snapshot.id, snapshot.name, snapshot.version],
              );
            });
            return snapshot;
          } catch (error) {
            await run(release).catch(() => undefined);
            throw error;
          } finally {
            clearInterval(heartbeat);
          }
        }
        throw new Error("Timed out waiting for another tool snapshot builder");
      };
      const builds =
        pending.get(pool) ?? new Map<string, Promise<ToolSnapshot>>();
      pending.set(pool, builds);
      const active = builds.get(lockKey);
      if (active) return active;
      const building = create().finally(() => builds.delete(lockKey));
      builds.set(lockKey, building);
      return building;
    },
  };
}
