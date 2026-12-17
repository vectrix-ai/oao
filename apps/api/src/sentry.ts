import { randomUUID } from "node:crypto";
import { getCookie, setCookie, deleteCookie } from "hono/cookie";
import type { Context, Hono } from "hono";
import { parseSentryInput, type SentryStatus } from "@oao/contracts";
import type { PgClient } from "@oao/db-postgres";
import type { Principal } from "@oao/domain";
import { credentialContext, parseDsn } from "@oao/observability-sentry";
import type { ApiDependencies } from "./app.js";
import { HttpApiError } from "./errors.js";
import {
  readJsonObject,
  idempotencyKey,
  requestHash,
  requiredString,
} from "./http.js";

type Env = { Variables: { principal: Principal; requestId: string } };
const path = "/v1/projects/:projectId/integrations/sentry";
const cookie = "oao_sentry_setup";
const invalid = () =>
  new HttpApiError(
    "bad_request",
    "Sentry setup expired or unavailable. Reconnect and verify access to the project.",
  );

export function registerSentry(
  app: Hono<Env>,
  deps: ApiDependencies,
  assertProject: (c: Context<Env>) => Principal,
) {
  const { store, credentialCipher: cipher, sentryOAuth: oauth } = deps;
  const admin = (c: Context<Env>) => {
    const actor = assertProject(c);
    if (actor.actingRunId)
      throw new HttpApiError(
        "forbidden",
        "Run tokens cannot manage integrations",
      );
    return actor;
  };
  const ids = (actor: Principal) => [actor.organizationId, actor.projectId];
  const status = async (
    tx: PgClient,
    actor: Principal,
  ): Promise<SentryStatus> => {
    const row = (
      await tx.query<
        Omit<NonNullable<SentryStatus["connection"]>, "lastDeliveredAt"> & {
          lastDeliveredAt: Date | null;
        }
      >(
        `SELECT environment,minimum_level AS "minimumLevel",event_types AS "eventTypes",destination,
    fingerprint,key_version AS version,last_delivered_at AS "lastDeliveredAt",last_error AS "lastError"
    FROM oao.sentry_connections WHERE organization_id=$1 AND project_id=$2`,
        ids(actor),
      )
    ).rows[0];
    return {
      configured: !!cipher,
      oauthAvailable: !!oauth && !!cipher,
      connection: row
        ? {
            ...row,
            lastDeliveredAt: row.lastDeliveredAt?.toISOString() ?? null,
          }
        : null,
    };
  };

  // An encrypted, short-lived, HTTP-only setup cookie keeps access tokens out
  // of persistent storage and binds the PKCE challenge to the initiating admin.
  const options = (actor: Principal) => ({
    path: path.replace(":projectId", actor.projectId),
    httpOnly: true,
    secure: deps.authConfiguration?.cookieSecure ?? true,
    sameSite: "Lax" as const,
  });
  const context = (actor: Principal) => ({
    organizationId: actor.organizationId,
    providerType: "sentry_oauth" as const,
    providerId: actor.projectId + "/" + actor.id,
  });
  function remember(
    c: Context<Env>,
    actor: Principal,
    values: { state: string; verifier: string } | { token: string },
  ) {
    if (!cipher) throw invalid();
    const data = cipher.encrypt(
      JSON.stringify({ ...values, expires: Date.now() + 600000 }),
      { ...context(actor), keyVersion: 1 },
    );
    setCookie(
      c,
      cookie,
      Buffer.concat([data.nonce, data.tag, data.ciphertext]).toString(
        "base64url",
      ),
      { ...options(actor), maxAge: 600 },
    );
  }
  function recall(c: Context<Env>, actor: Principal) {
    try {
      if (!cipher) throw invalid();
      const data = Buffer.from(getCookie(c, cookie) ?? "", "base64url");
      const value = JSON.parse(
        cipher.decrypt(
          {
            keyVersion: 1,
            nonce: data.subarray(0, 12),
            tag: data.subarray(12, 28),
            ciphertext: data.subarray(28),
          },
          context(actor),
        ),
      ) as {
        state?: string;
        verifier?: string;
        token?: string;
        expires: number;
      };
      if (value.expires <= Date.now()) throw invalid();
      return value;
    } catch {
      throw invalid();
    }
  }
  async function authorize(c: Context<Env>) {
    const actor = admin(c);
    await store.transaction(actor, "project:admin", async () => undefined);
    return actor;
  }
  app.get(path, async (c) => {
    const actor = admin(c);
    return c.json(
      await store.transaction(actor, "project:admin", (tx) =>
        status(tx, actor),
      ),
    );
  });
  app.post(path + "/oauth/start", async (c) => {
    const actor = await authorize(c);
    if (!oauth) throw invalid();
    const { state, verifier, url } = oauth.start();
    remember(c, actor, { state, verifier });
    return c.json({ state, url });
  });
  app.post(path + "/oauth/exchange", async (c) => {
    const actor = await authorize(c);
    const { state, verifier } = recall(c, actor);
    const body = await readJsonObject(c.req.raw);
    if (!oauth || !state || state !== body.state || !verifier) throw invalid();
    try {
      const token = await oauth.exchange(
        requiredString(body.code, "code"),
        verifier,
      );
      const choices = await oauth.choices(token);
      remember(c, actor, { token });
      return c.json({ choices });
    } catch {
      throw invalid();
    }
  });
  app.get(path + "/oauth/projects", async (c) => {
    const actor = await authorize(c);
    const { token } = recall(c, actor);
    if (!oauth || !token) throw invalid();
    try {
      return c.json({
        choices: await oauth.choices(
          token,
          requiredString(c.req.query("organization"), "organization", 128),
        ),
      });
    } catch {
      throw invalid();
    }
  });
  app.post(path, async (c) => {
    const actor = await authorize(c);
    if (!cipher)
      throw new HttpApiError(
        "bad_request",
        "Configure credential encryption first",
      );
    const key = idempotencyKey(c.req.raw);
    const body = await readJsonObject(c.req.raw);
    let input;
    try {
      input = parseSentryInput(body);
    } catch {
      throw new HttpApiError("bad_request", "Invalid Sentry settings");
    }
    const { destination, environment, minimumLevel, eventTypes } = input;
    const write = {
      scope: "POST:/integrations/sentry",
      key,
      hash: requestHash(body),
    };
    let dsn = input.dsn;
    if (destination) {
      // A retry can arrive after the setup cookie has already been cleared.
      const saved = await store.transaction(actor, "project:admin", (tx) =>
        store.completedIdempotentResponse<SentryStatus>(tx, actor, write),
      );
      if (saved) {
        c.header("idempotency-replayed", "true");
        return c.json(saved.body);
      }
      const { token } = recall(c, actor);
      if (!oauth || !token) throw invalid();
      try {
        dsn = await oauth.dsn(
          token,
          destination.organization,
          destination.project,
        );
      } catch {
        throw invalid();
      }
    }
    if (dsn)
      try {
        parseDsn(dsn);
      } catch {
        throw new HttpApiError(
          "bad_request",
          "A public HTTPS Sentry DSN is required",
        );
      }
    const response = await store.transaction(actor, "project:admin", (tx) =>
      store.idempotent(tx, actor, {
        ...write,
        status: 200,
        execute: async () => {
          await tx.query(
            "SELECT pg_advisory_xact_lock(hashtextextended($1,0))",
            ["sentry:" + ids(actor).join("/")],
          );
          const current = (await status(tx, actor)).connection;
          const params = [...ids(actor), environment, minimumLevel, eventTypes];
          if (dsn) {
            // Changing the destination discards pending observations from the old one.
            const version = (current?.version ?? 0) + 1;
            const secret = cipher.encrypt(dsn, {
              ...credentialContext(actor),
              keyVersion: version,
            });
            await tx.query(
              "DELETE FROM oao.sentry_connections WHERE organization_id=$1 AND project_id=$2",
              ids(actor),
            );
            await tx.query(
              `INSERT INTO oao.sentry_connections (organization_id,project_id,environment,minimum_level,event_types,
       destination,ciphertext,nonce,tag,key_version,fingerprint) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
              [
                ...params,
                destination ?? null,
                secret.ciphertext,
                secret.nonce,
                secret.tag,
                version,
                secret.fingerprint,
              ],
            );
          } else {
            if (!current)
              throw new HttpApiError(
                "bad_request",
                "Connect Sentry or enter a DSN first",
              );
            await tx.query(
              "UPDATE oao.sentry_connections SET environment=$3,minimum_level=$4,event_types=$5 WHERE organization_id=$1 AND project_id=$2",
              params,
            );
          }
          await store.appendAudit(tx, actor, {
            action: current ? "sentry.updated" : "sentry.connected",
            resourceType: "sentry",
            resourceId: actor.projectId,
            detail: {
              minimumLevel,
              eventTypeCount: eventTypes?.length ?? 0,
              destinationChanged: !!dsn,
            },
          });
          return { ...(await status(tx, actor)) };
        },
      }),
    );
    deleteCookie(c, cookie, options(actor));
    c.header("idempotency-replayed", String(response.replayed));
    return c.json(response.body);
  });
  app.post(path + "/test", async (c) => {
    const actor = admin(c);
    const result = await store.transaction(actor, "project:admin", (tx) =>
      store.idempotent(tx, actor, {
        key: idempotencyKey(c.req.raw),
        scope: "POST:/integrations/sentry/test",
        hash: requestHash({}),
        status: 202,
        execute: async () => {
          const eventId = randomUUID();
          const queued = await tx.query(
            `INSERT INTO oao.observations (organization_id,project_id,connection_id,id,kind,service)
      SELECT organization_id,project_id,id,$3,'integration.test','api' FROM oao.sentry_connections WHERE organization_id=$1 AND project_id=$2`,
            [...ids(actor), eventId],
          );
          if (!queued.rowCount)
            throw new HttpApiError("not_found", "Sentry is not connected");
          return { eventId: eventId.replaceAll("-", "") };
        },
      }),
    );
    c.header("idempotency-replayed", String(result.replayed));
    return c.json(result.body, 202);
  });
  app.delete(path, async (c) => {
    const actor = admin(c);
    const result = await store.transaction(actor, "project:admin", (tx) =>
      store.idempotent(tx, actor, {
        key: idempotencyKey(c.req.raw),
        scope: "DELETE:/integrations/sentry",
        method: "DELETE",
        hash: requestHash({}),
        status: 200,
        execute: async () => {
          const removed = await tx.query(
            "DELETE FROM oao.sentry_connections WHERE organization_id=$1 AND project_id=$2",
            ids(actor),
          );
          if (removed.rowCount)
            await store.appendAudit(tx, actor, {
              action: "sentry.disconnected",
              resourceType: "sentry",
              resourceId: actor.projectId,
            });
          return { deleted: true };
        },
      }),
    );
    deleteCookie(c, cookie, options(actor));
    c.header("idempotency-replayed", String(result.replayed));
    return c.json(result.body);
  });
}
