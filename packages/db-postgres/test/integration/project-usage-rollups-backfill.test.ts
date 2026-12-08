import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { cp, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createPool, migrate } from "../../src/index.js";

const adminUrl = process.env.DATABASE_URL;
// The disposable harness exports the Cloud SQL-like migration login: it owns
// the database but is neither a superuser nor BYPASSRLS.
const runtimeUrl = process.env.OAO_TEST_RUNTIME_DATABASE_URL;
const migrations = fileURLToPath(new URL("../../migrations", import.meta.url));
const ROLLUPS_MIGRATION = "0072_project_usage_rollups.sql";
const BACKFILL_MIGRATION = "0073_project_usage_rollups_backfill.sql";

function withDatabase(url: string, database: string): string {
  const parsed = new URL(url);
  parsed.pathname = `/${database}`;
  return parsed.toString();
}

test(
  "project usage rollups migrations separate trigger install from non-blocking backfill with exact handoff deduplication",
  {
    skip:
      adminUrl && runtimeUrl
        ? false
        : "DATABASE_URL and OAO_TEST_RUNTIME_DATABASE_URL are required",
    timeout: 120_000,
  },
  async (t) => {
    assert.ok(adminUrl && runtimeUrl);
    const database = `oao_usage_rollups_${process.pid}`;
    const admin = createPool(adminUrl);
    await admin.query(`DROP DATABASE IF EXISTS ${database}`);
    await admin.query(`CREATE DATABASE ${database} OWNER oao_runtime`);
    const before = await mkdtemp(join(tmpdir(), "oao-rollups-before-"));
    const withTriggerOnly = await mkdtemp(join(tmpdir(), "oao-rollups-0072-"));
    const seed = createPool(withDatabase(adminUrl, database));
    const runtime = createPool(withDatabase(runtimeUrl, database));
    t.after(async () => {
      await runtime.end();
      await seed.end();
      await admin.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
      await admin.end();
      await rm(before, { recursive: true, force: true });
      await rm(withTriggerOnly, { recursive: true, force: true });
    });

    for (const name of await readdir(migrations)) {
      if (!/^\d+_.+\.sql$/u.test(name)) continue;
      if (name < ROLLUPS_MIGRATION) {
        await cp(join(migrations, name), join(before, name));
      }
      if (name <= ROLLUPS_MIGRATION) {
        await cp(join(migrations, name), join(withTriggerOnly, name));
      }
    }
    await migrate(runtime, before);

    async function seedTenant(slug: string): Promise<{
      orgId: string;
      projectId: string;
      runId: string;
    }> {
      const orgId = randomUUID();
      const projectId = randomUUID();
      const principalId = randomUUID();
      const agentId = randomUUID();
      const versionId = randomUUID();
      const threadId = randomUUID();
      const sessionId = randomUUID();
      const runId = randomUUID();
      await seed.query(
        "INSERT INTO oao.organizations (id, slug, name) VALUES ($1, $2, $3)",
        [orgId, `${slug}-org`, `${slug} Org`],
      );
      await seed.query(
        "INSERT INTO oao.projects (organization_id, id, slug, name) VALUES ($1, $2, $3, $4)",
        [orgId, projectId, `${slug}-project`, `${slug} Project`],
      );
      await seed.query(
        "INSERT INTO oao.principals (organization_id, project_id, id, kind, subject, scopes) VALUES ($1, $2, $3, 'human', $4, ARRAY['*'])",
        [orgId, projectId, principalId, `${slug}-user`],
      );
      await seed.query(
        "INSERT INTO oao.agent_definitions (organization_id, project_id, id, agent_key, name) VALUES ($1, $2, $3, $4, $5)",
        [orgId, projectId, agentId, `${slug}-agent`, `${slug} Agent`],
      );
      await seed.query(
        `INSERT INTO oao.agent_versions (
           organization_id, project_id, id, agent_definition_id, version, config, content_hash, created_by_principal_id
         ) VALUES ($1, $2, $3, $4, 1, '{"modelPreset":"fast"}'::jsonb, digest($5, 'sha256'), $6)`,
        [orgId, projectId, versionId, agentId, `${slug}-agent`, principalId],
      );
      await seed.query(
        "INSERT INTO oao.threads (organization_id, project_id, id, title) VALUES ($1, $2, $3, 'Backfill Thread')",
        [orgId, projectId, threadId],
      );
      await seed.query(
        "INSERT INTO oao.sessions (organization_id, project_id, id, thread_id, agent_version_id) VALUES ($1, $2, $3, $4, $5)",
        [orgId, projectId, sessionId, threadId, versionId],
      );
      await seed.query(
        `INSERT INTO oao.runs (
           organization_id, project_id, id, thread_id, session_id, agent_version_id, created_by_principal_id, idempotency_key
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          orgId,
          projectId,
          runId,
          threadId,
          sessionId,
          versionId,
          principalId,
          `${slug}-run-1`,
        ],
      );
      return { orgId, projectId, runId };
    }

    const tenantA = await seedTenant("alpha");
    const tenantB = await seedTenant("beta");

    const snapshot = {
      model: "anthropic/claude-sonnet-4.6",
      source: "preset_price",
      inputUsdPerMillion: 3,
      cacheWriteTtl: "1h",
      costByKind: {
        inputMicrounits: 300,
        cacheReadMicrounits: 3000,
        cacheWriteMicrounits: 6000,
        outputMicrounits: 1500,
      },
    };
    // Legacy catalog snapshot without explicit inputUsdPerMillion: 1 uncached token
    // rounded to 1 microunit ($1/M instead of $0.60/M) must NOT fabricate 94,000
    // microunits of savings; it stays in cached_calls with cache_savings_calls = 0.
    const legacySnapshot = {
      model: "anthropic/claude-sonnet-4.6",
      source: "catalog",
      cacheWriteTtl: "1h",
      costByKind: {
        inputMicrounits: 1,
        cacheReadMicrounits: 6000,
        cacheWriteMicrounits: 0,
        outputMicrounits: 300,
      },
    };
    await seed.query(
      `INSERT INTO oao.model_invocations (
         organization_id, project_id, id, run_id, attempt, provider_key, model_key, status,
         input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
         cost_microunits, safe_request, safe_response, started_at, completed_at,
         usage_source, pricing_snapshot, provider_route
       ) VALUES
         ($1, $2, $3, $4, 1, 'openrouter', 'anthropic/claude-sonnet-4.6', 'completed',
          100, 100, 10000, 1000, 10800, '{}', '{}',
          '2026-11-04T12:15:00.000Z', '2026-11-04T12:15:02.000Z',
          'provider_reported', $5, '{}'),
         ($1, $2, $6, $4, 2, 'openrouter', 'anthropic/claude-sonnet-4.6', 'completed',
          100, 100, 10000, 1000, 10800, '{}', '{}',
          '2026-11-04T12:20:00.000Z', '2026-11-04T12:20:03.000Z',
          'provider_reported', $5, '{}'),
         ($1, $2, $7, $4, 3, 'openrouter', 'anthropic/claude-sonnet-4.6', 'completed',
          1, 100, 100000, 0, 6301, '{}', '{}',
          '2026-11-04T12:25:00.000Z', '2026-11-04T12:25:04.000Z',
          'estimated', $8, '{}')`,
      [
        tenantA.orgId,
        tenantA.projectId,
        randomUUID(),
        tenantA.runId,
        snapshot,
        randomUUID(),
        randomUUID(),
        legacySnapshot,
      ],
    );
    // Second tenant: one unavailable-usage row whose TTL comes from safe_request.modelLimits.promptCacheTtl
    // and one cached row lacking costByKind (counts in cached_calls, not cache_savings_calls).
    await seed.query(
      `INSERT INTO oao.model_invocations (
         organization_id, project_id, id, run_id, attempt, provider_key, model_key, status,
         input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
         cost_microunits, safe_request, safe_response, started_at, completed_at,
         usage_source, pricing_snapshot, provider_route
       ) VALUES
         ($1, $2, $3, $4, 1, 'openrouter', 'openai/gpt-6.1-sol', 'failed',
          0, 0, 0, 0, 0, '{"modelLimits":{"promptCacheTtl":"12h"}}'::jsonb, '{}',
          '2026-11-04T13:05:00.000Z', '2026-11-04T13:05:01.000Z',
          'unavailable', '{"model":"openai/gpt-6.1-sol","source":"none"}'::jsonb, '{}'),
         ($1, $2, $5, $4, 2, 'openrouter', 'openai/gpt-6.1-sol', 'completed',
          50, 50, 5000, 0, 1200, '{"modelLimits":{"promptCacheTtl":"12h"}}'::jsonb, '{}',
          '2026-11-04T13:10:00.000Z', '2026-11-04T13:10:02.000Z',
          'provider_reported', '{"model":"openai/gpt-6.1-sol","source":"provider_reported"}'::jsonb, '{}')`,
      [
        tenantB.orgId,
        tenantB.projectId,
        randomUUID(),
        tenantB.runId,
        randomUUID(),
      ],
    );

    // Step 1: Run 0072 alone under the non-superuser, non-BYPASSRLS migration role.
    const triggerInstall = await migrate(runtime, withTriggerOnly);
    assert.deepEqual(triggerInstall.applied, [ROLLUPS_MIGRATION]);

    // Step 2: Simulate a live invocation arriving between 0072 (trigger) and 0073 (backfill).
    // It must succeed immediately and be counted exactly once after 0073 finishes.
    await seed.query(
      `INSERT INTO oao.model_invocations (
         organization_id, project_id, id, run_id, attempt, provider_key, model_key, status,
         input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
         cost_microunits, safe_request, safe_response, started_at, completed_at,
         usage_source, pricing_snapshot, provider_route
       ) VALUES (
         $1, $2, $3, $4, 4, 'openrouter', 'anthropic/claude-sonnet-4.6', 'completed',
         100, 100, 10000, 1000, 10800, '{}', '{}',
         '2026-11-04T12:30:00.000Z', '2026-11-04T12:30:02.000Z',
         'provider_reported', $5, '{}'
       )`,
      [tenantA.orgId, tenantA.projectId, randomUUID(), tenantA.runId, snapshot],
    );

    // Step 3: Run 0073 (non-blocking batched backfill + steady-state trigger swap).
    const backfill = await migrate(runtime);
    assert.deepEqual(backfill.applied, [BACKFILL_MIGRATION]);

    const hourlyA = await seed.query<{
      model_calls: string;
      runs_started: string;
      cache_read_tokens: string;
      cache_write_tokens: string;
      cost_microunits: string;
      cached_calls: string;
      cache_savings_calls: string;
      estimated_cache_savings_microunits: string;
      cache_write_ttl: string;
      model_preset: string;
      duration_ms: string;
    }>(
      `SELECT model_calls, runs_started, cache_read_tokens, cache_write_tokens,
              cost_microunits, cached_calls, cache_savings_calls,
              estimated_cache_savings_microunits, cache_write_ttl,
              model_preset, duration_ms
         FROM oao.model_usage_hourly
        WHERE organization_id = $1 AND project_id = $2`,
      [tenantA.orgId, tenantA.projectId],
    );
    assert.equal(hourlyA.rowCount, 1);
    assert.deepEqual(hourlyA.rows[0], {
      // 3 historical + 1 live between 0072 and 0073 = 4 exact (zero double-counting)
      model_calls: "4",
      runs_started: "1",
      cache_read_tokens: "130000",
      cache_write_tokens: "3000",
      cost_microunits: "38701",
      // All 4 have cache tokens; only the 3 with explicit inputUsdPerMillion estimate savings.
      cached_calls: "4",
      cache_savings_calls: "3",
      // Per explicit call: (10000 + 1000) * 3 - (3000 + 6000) = 24000; x3 = 72000
      estimated_cache_savings_microunits: "72000",
      cache_write_ttl: "1h",
      model_preset: "fast",
      duration_ms: "11000",
    });

    const hourlyB = await seed.query<{
      model_calls: string;
      failed_calls: string;
      runs_started: string;
      cached_calls: string;
      cache_savings_calls: string;
      cache_write_ttl: string;
    }>(
      `SELECT model_calls, failed_calls, runs_started, cached_calls,
              cache_savings_calls, cache_write_ttl
         FROM oao.model_usage_hourly
        WHERE organization_id = $1 AND project_id = $2`,
      [tenantB.orgId, tenantB.projectId],
    );
    assert.equal(hourlyB.rowCount, 1);
    assert.deepEqual(hourlyB.rows[0], {
      model_calls: "2",
      failed_calls: "1",
      runs_started: "1",
      cached_calls: "1",
      cache_savings_calls: "0",
      cache_write_ttl: "12h",
    });

    const dailyA = await seed.query<{
      model_calls: string;
      runs_started: string;
      cached_calls: string;
      cache_savings_calls: string;
      estimated_cache_savings_microunits: string;
    }>(
      `SELECT model_calls, runs_started, cached_calls, cache_savings_calls,
              estimated_cache_savings_microunits
         FROM oao.model_usage_daily
        WHERE organization_id = $1 AND project_id = $2`,
      [tenantA.orgId, tenantA.projectId],
    );
    assert.equal(dailyA.rowCount, 1);
    assert.deepEqual(dailyA.rows[0], {
      model_calls: "4",
      runs_started: "1",
      cached_calls: "4",
      cache_savings_calls: "3",
      estimated_cache_savings_microunits: "72000",
    });

    // Step 4: Verify steady-state inserts after 0073 update rollups without growing live_handoff.
    const handoffBefore = await seed.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM oao.model_usage_rollup_live_handoff",
    );
    await seed.query(
      `INSERT INTO oao.model_invocations (
         organization_id, project_id, id, run_id, attempt, provider_key, model_key, status,
         input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
         cost_microunits, safe_request, safe_response, started_at, completed_at,
         usage_source, pricing_snapshot, provider_route
       ) VALUES (
         $1, $2, $3, $4, 5, 'openrouter', 'anthropic/claude-sonnet-4.6', 'completed',
         100, 100, 10000, 1000, 10800, '{}', '{}',
         '2026-11-04T12:35:00.000Z', '2026-11-04T12:35:02.000Z',
         'provider_reported', $5, '{}'
       )`,
      [tenantA.orgId, tenantA.projectId, randomUUID(), tenantA.runId, snapshot],
    );
    const handoffAfter = await seed.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM oao.model_usage_rollup_live_handoff",
    );
    assert.equal(handoffAfter.rows[0]?.count, handoffBefore.rows[0]?.count);
    const hourlyAfterSteady = await seed.query<{ model_calls: string }>(
      `SELECT model_calls FROM oao.model_usage_hourly
        WHERE organization_id = $1 AND project_id = $2`,
      [tenantA.orgId, tenantA.projectId],
    );
    assert.equal(hourlyAfterSteady.rows[0]?.model_calls, "5");

    // Forced row-level security remains active on all 6 tables.
    const forced = await seed.query<{ relname: string }>(
      `SELECT relname FROM pg_class
        WHERE relnamespace = 'oao'::regnamespace
          AND relname IN (
            'model_invocations', 'runs', 'agent_versions',
            'model_usage_hourly', 'model_usage_daily',
            'model_usage_rollup_live_handoff'
          )
          AND relforcerowsecurity`,
    );
    assert.equal(forced.rowCount, 6);
  },
);
