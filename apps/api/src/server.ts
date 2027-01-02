import { operatorReporter, SentryOAuth } from "@oao/observability-sentry";
import { serve } from "@hono/node-server";
import {
  InMemoryArtifactAdapter,
  ProjectArtifactStoreResolver,
} from "@oao/artifact-s3";
import { isOpenRouterProviderType } from "@oao/contracts";
import { createPool, migrate, PostgresWakeNotifier } from "@oao/db-postgres";
import {
  completionPort,
  isApprovedCatalogModel,
  listApprovedModelCatalog,
  listBedrockModelCatalog,
  listAnthropicModelCatalog,
  listOpenAIModelCatalog,
  listOpenRouterModelCatalog,
  listXAIModelCatalog,
  supportedPromptCacheTtls,
} from "@oao/models-openrouter";
import { McpRemoteClient, allowPrivateMcpNetwork } from "@oao/mcp-remote";
import { allowPrivateWebhookNetwork } from "@oao/event-webhooks";
import { ProviderCredentialCipher } from "@oao/provider-credentials";
import { listBoxdSnapshots } from "@oao/sandbox-boxd";
import { listDaytonaSnapshots } from "@oao/sandbox-daytona";
import { createApiApp } from "./app.js";
import { composeAuthentication } from "./composition.js";
import { loadServerConfiguration } from "./config.js";
import { mountConsoleStatic } from "./console-static.js";
import { HttpApiError, apiErrorLogFields } from "./errors.js";
import { PostgresApiStore } from "./store.js";
import { PostgresRuntimeCommandPort } from "./runtime-commands.js";

const operator = operatorReporter("api", process.env);
operator.install();
const configuration = loadServerConfiguration(process.env);
const logPoolError = (component: string) => (error: Error) => {
  operator.report(component, error);
  process.stderr.write(
    `${JSON.stringify({
      component,
      ...apiErrorLogFields(error),
      level: "warn",
    })}\n`,
  );
};
const pool = createPool(configuration.databaseUrl, {
  max: configuration.databasePoolMax,
  onIdleClientError: logPoolError("postgres-pool"),
  onClientError: logPoolError("postgres-client"),
});
await migrate(pool);

const { auth, webhookAuth } = await composeAuthentication(configuration, pool);
// One dedicated LISTEN connection per API process wakes every open event stream.
const notifier = new PostgresWakeNotifier(pool, {
  onListenerError: (error) => {
    operator.report("event_listener", error);
    process.stderr.write(
      `${JSON.stringify({
        component: "event-wake-listener",
        ...apiErrorLogFields(error),
        level: "warn",
      })}\n`,
    );
  },
});
const allowPrivateMcp = allowPrivateMcpNetwork(process.env);
const credentialCipher = process.env.OAO_CREDENTIAL_ENCRYPTION_KEY
  ? ProviderCredentialCipher.fromBase64(
      process.env.OAO_CREDENTIAL_ENCRYPTION_KEY,
    )
  : undefined;

const shutdown = new AbortController();
const app = createApiApp({
  completions: completionPort,
  shutdown: shutdown.signal,
  completionConcurrency: configuration.completionConcurrency,
  onSystemError: operator.report,
  ...(process.env.OAO_SENTRY_CLIENT_ID && process.env.OAO_SENTRY_CLIENT_SECRET
    ? {
        sentryOAuth: new SentryOAuth({
          clientId: process.env.OAO_SENTRY_CLIENT_ID,
          clientSecret: process.env.OAO_SENTRY_CLIENT_SECRET,
          redirectUri: configuration.appOrigin + "/sentry/callback",
        }),
      }
    : {}),
  store: new PostgresApiStore(pool, configuration.apiKeyPepper),
  auth,
  ...(webhookAuth === undefined ? {} : { webhookAuth }),
  artifacts: new InMemoryArtifactAdapter(),
  ...(credentialCipher
    ? {
        runFileStorage: new ProjectArtifactStoreResolver(
          pool,
          credentialCipher,
        ),
      }
    : {}),
  notifier,
  runtimeCommands: new PostgresRuntimeCommandPort(),
  activeModelPresetKeys: new Set(),
  ...(credentialCipher ? { credentialCipher } : {}),
  eventWebhooks: {
    allowPrivateNetwork: allowPrivateWebhookNetwork(process.env),
  },
  ...(credentialCipher
    ? {
        mcpRemote: new McpRemoteClient({
          allowPrivateNetwork: allowPrivateMcp,
        }),
      }
    : {}),
  modelCatalog: {
    deploymentPresets: [],
    listCatalog: (input) => {
      // Bedrock's catalog is static, so no credential is needed to list it.
      if (input?.providerType === "bedrock")
        return listBedrockModelCatalog({
          ...(input.search ? { search: input.search } : {}),
          ...(input.limit === undefined ? {} : { limit: input.limit }),
        });
      const apiKey = input?.apiKey;
      if (!apiKey) return listApprovedModelCatalog(input?.providerType);
      const catalogInput = {
        apiKey,
        ...(input?.search ? { search: input.search } : {}),
        ...(input?.limit === undefined ? {} : { limit: input.limit }),
      };
      if (isOpenRouterProviderType(input?.providerType))
        return listOpenRouterModelCatalog({
          ...catalogInput,
          providerType: input.providerType,
        });
      if (input?.providerType === "openai")
        return listOpenAIModelCatalog(catalogInput);
      if (input?.providerType === "anthropic")
        return listAnthropicModelCatalog(catalogInput);
      if (input?.providerType === "xai")
        return listXAIModelCatalog(catalogInput);
      return listApprovedModelCatalog(input?.providerType);
    },
    isApprovedModel: async (model, providerType, input) => {
      const apiKey = input?.apiKey;
      if (
        apiKey &&
        (isOpenRouterProviderType(providerType) ||
          providerType === "openai" ||
          providerType === "anthropic" ||
          providerType === "xai")
      ) {
        const listCatalog = isOpenRouterProviderType(providerType)
          ? (input: { readonly apiKey: string; readonly search: string }) =>
              listOpenRouterModelCatalog({ ...input, providerType })
          : providerType === "openai"
            ? listOpenAIModelCatalog
            : providerType === "anthropic"
              ? listAnthropicModelCatalog
              : listXAIModelCatalog;
        const catalog = await listCatalog({
          apiKey,
          search: model,
        });
        return catalog.some(
          (entry) => entry.model === model && entry.runtimeSupported !== false,
        );
      }
      return isApprovedCatalogModel(model, providerType);
    },
    promptCacheTtls: supportedPromptCacheTtls,
  },
  sandboxSnapshotCatalog: {
    listSnapshots: (input) =>
      input.providerType === "boxd"
        ? listBoxdSnapshots(input).catch(() => {
            throw new HttpApiError(
              "bad_request",
              "Check the boxd key and organization. The selected region must be enabled and the sandbox must have no inherited secrets.",
            );
          })
        : listDaytonaSnapshots(input),
  },
  authConfiguration: {
    provider: configuration.authProvider,
    appOrigins: configuration.appOrigins,
    appOrigin: configuration.appOrigin,
    callbackUri: configuration.callbackUri,
    cookieSecure: configuration.cookieSecure,
    refreshCookieMaxAgeSeconds: configuration.refreshCookieMaxAgeSeconds,
  },
  onError: ({ requestId, error }) => {
    process.stderr.write(
      `${JSON.stringify({
        requestId,
        ...apiErrorLogFields(error),
      })}\n`,
    );
  },
});

if (process.env.OAO_SERVE_CONSOLE === "true") {
  mountConsoleStatic(app);
}

const server = serve({ fetch: app.fetch, port: configuration.port });
process.stdout.write(
  `OAO API listening on http://127.0.0.1:${configuration.port}\n`,
);

const close = (): void => {
  shutdown.abort();
  server.close(() => {
    void notifier
      .close()
      .then(() => pool.end())
      .finally(operator.flush)
      .finally(() => process.exit(0));
  });
};
process.once("SIGINT", close);
process.once("SIGTERM", close);
