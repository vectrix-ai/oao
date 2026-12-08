import assert from "node:assert/strict";
import test from "node:test";
import type { PgPool } from "@oao/db-postgres";
import { PostgresWorkOsTenantResolver } from "../../src/workos-postgres.js";

test("WorkOS principal resolution preserves provider display metadata", async () => {
  const pool = {
    query: async () => ({
      rowCount: 1,
      rows: [
        {
          organization_id: "00000000-0000-4000-8000-000000000001",
          project_id: "00000000-0000-4000-8000-000000000002",
          principal_id: "00000000-0000-4000-8000-000000000003",
          subject: "development-user",
          scopes: ["*"],
        },
      ],
    }),
  } as unknown as PgPool;

  const principal = await new PostgresWorkOsTenantResolver(
    pool,
  ).resolvePrincipal({
    subject: "user_01M0MTYCQD10B3N6QZAA3BHGC4",
    externalOrganizationId: "org_01M0MS7BX7CRF46XQRT4ZPQJCS",
    displayName: "Ben Selleslagh",
    email: "developer@example.test",
  });

  assert.equal(principal?.subject, "development-user");
  assert.equal(principal?.displayName, "Ben Selleslagh");
});

test("WorkOS resolution of a project the user is not in falls back to their own project", async () => {
  const addressed = "00000000-0000-4000-8000-000000000009";
  const requested: unknown[] = [];
  const pool = {
    query: async (_text: string, values: readonly unknown[]) => {
      requested.push(values[2]);
      return values[2] === addressed
        ? { rowCount: 0, rows: [] }
        : {
            rowCount: 1,
            rows: [
              {
                organization_id: "00000000-0000-4000-8000-000000000001",
                project_id: "00000000-0000-4000-8000-000000000002",
                principal_id: "00000000-0000-4000-8000-000000000003",
                subject: "development-user",
                scopes: ["*"],
              },
            ],
          };
    },
  } as unknown as PgPool;

  const principal = await new PostgresWorkOsTenantResolver(
    pool,
  ).resolvePrincipal(
    { subject: "user_01M0MTYCQD10B3N6QZAA3BHGC4" },
    new Request(`https://oao.example.test/v1/projects/${addressed}/sessions`),
  );

  assert.equal(principal?.projectId, "00000000-0000-4000-8000-000000000002");
  assert.deepEqual(requested, [addressed, null]);
});
