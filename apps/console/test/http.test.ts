import { AUTHORIZATION_SCOPE_CATALOG } from "@oao/contracts";
import { waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HttpConsoleApi } from "../src/api/http";
import type { ConfigurationBackup } from "../src/api/types";

const PROJECT_ID = "22222222-2222-4222-8222-222222222222";
const CONTEXT = {
  principal: {
    id: "33333333-3333-4333-8333-333333333333",
    kind: "human",
    subject: "development-user",
    scopes: ["*"],
  },
  organization: {
    id: "11111111-1111-4111-8111-111111111111",
    name: "Local organization",
  },
  project: { id: PROJECT_ID, name: "Local project" },
  organizations: [
    {
      id: "11111111-1111-4111-8111-111111111111",
      name: "Local organization",
    },
  ],
  projects: [{ id: PROJECT_ID, name: "Local project" }],
  activeModelPresets: ["local-default"],
  authProvider: "development",
  isIapDefaultProject: false,
} as const;

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as Response;
}

afterEach(() => vi.unstubAllGlobals());

describe("HTTP console adapter", () => {
  it("sends the selected boxd region on configuration changes", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(CONTEXT))
      .mockResolvedValueOnce(
        jsonResponse({ providerType: "boxd", target: "nyc" }),
      );
    vi.stubGlobal("fetch", fetchMock);
    const api = new HttpConsoleApi();
    const update = {
      target: "nyc",
      restrictedEgress: { allowedDomains: [], allowedCidrs: [] },
    };
    expect(
      (await api.updateSandboxProviderConfiguration("connection", update))
        .target,
    ).toBe("nyc");
    expect(fetchMock.mock.calls[1]?.[1]).toMatchObject({
      method: "PUT",
      body: JSON.stringify(update),
    });
  });
  it("preserves boxd browser access in a published version", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({}))
      .mockResolvedValueOnce(jsonResponse({ id: "agent", versions: [] }));
    vi.stubGlobal("fetch", fetchMock);
    const api = new HttpConsoleApi({ authProvider: "development" });
    api.setProjectId(PROJECT_ID);
    const config = {
      systemPrompt: "Inspect local pages.",
      modelPreset: "local-default",
      tools: [],
      sandbox: {
        enabled: true,
        provider: "boxd-eu",
        snapshotId: "bc3bf353-375d-4632-8d7c-60382b55806b",
        network: "none",
        capabilities: ["browser"],
      },
      limits: { maxTurns: 32, timeoutMs: 60000 },
    } as const;
    await api.publishAgentVersion("agent", config);
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({
      method: "POST",
      body: JSON.stringify({ config }),
    });
  });
  it("checks boxd catalog identity before offering machine presets", async () => {
    const catalog = {
      providerId: "connection",
      providerType: "boxd",
      data: [{ providerType: "boxd", name: "boxd Linux" }],
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        jsonResponse(url.endsWith("/snapshots") ? catalog : CONTEXT),
      ),
    );
    const api = new HttpConsoleApi({ authProvider: "development" });
    api.setProjectId(PROJECT_ID);
    expect(await api.listSandboxSnapshots("connection")).toEqual(catalog);
    await expect(api.listSandboxSnapshots("other")).rejects.toThrow(
      /does not match/u,
    );
  });
  it("reads the URL's project, and names it on requests whose path names none", async () => {
    const tabProject = "44444444-4444-4444-8444-444444444444";
    const calls: { url: string; headers: Record<string, string> }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push({
          url,
          headers: (init?.headers ?? {}) as Record<string, string>,
        });
        return url.endsWith("/projects/55555555-5555-4555-8555-555555555555")
          ? jsonResponse({ id: "55555555", deleted: true })
          : jsonResponse({
              ...CONTEXT,
              project: url.includes(tabProject)
                ? { id: tabProject, name: "Tab project" }
                : CONTEXT.project,
            });
      }),
    );
    const api = new HttpConsoleApi({ authProvider: "development" });
    api.setProjectId(tabProject.toUpperCase());

    expect((await api.getContext()).project.id).toBe(tabProject);
    await api.deleteProject("55555555-5555-4555-8555-555555555555");
    expect((await api.getHomeContext()).project.id).toBe(PROJECT_ID);

    const signIn = calls.filter((call) => call.url.startsWith("/v1/auth/"));
    expect(signIn.every((call) => !call.headers["x-oao-project-id"])).toBe(
      true,
    );
    calls.splice(
      0,
      calls.length,
      ...calls.filter((call) => !signIn.includes(call)),
    );
    expect(calls.map((call) => call.url)).toEqual([
      `/v1/projects/${tabProject}/context`,
      "/v1/projects/55555555-5555-4555-8555-555555555555",
      "/v1/context",
    ]);
    expect(calls[1]?.headers["x-oao-project-id"]).toBe(tabProject);
    // The home project is the cookie's, whatever this tab shows.
    expect(calls[2]?.headers["x-oao-project-id"]).toBeUndefined();
  });

  it.each(["owner", "admin", "member", "viewer"])(
    "displays the persisted %s organization role independently of scopes",
    async (role) => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () =>
          jsonResponse({
            ...CONTEXT,
            authProvider: "iap",
            principal: {
              ...CONTEXT.principal,
              organizationRole: role,
              projectRole: "owner",
              scopes: ["*"],
            },
          }),
        ),
      );
      const result = await new HttpConsoleApi().getContext();
      expect(result.currentPrincipal).toMatchObject({
        role,
        organizationRole: role,
        projectRole: "owner",
      });
    },
  );

  it("maps authenticated context and includes cookie credentials", async () => {
    const fetchMock = vi.fn(async () => jsonResponse(CONTEXT));
    vi.stubGlobal("fetch", fetchMock);

    const api = new HttpConsoleApi({ baseUrl: "/v1" });
    await expect(api.getContext()).resolves.toMatchObject({
      project: { id: PROJECT_ID },
      currentPrincipal: {
        id: CONTEXT.principal.id,
        scopes: ["*"],
        role: "human",
        displayName: "development user",
      },
    });

    expect(fetchMock).toHaveBeenCalledWith(
      "/v1/context",
      expect.objectContaining({ credentials: "include" }),
    );
  });

  it("prefers authenticated display metadata over the internal principal subject", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({
        ...CONTEXT,
        principal: {
          ...CONTEXT.principal,
          displayName: "Ben Selleslagh",
        },
        authProvider: "workos",
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(new HttpConsoleApi().getContext()).resolves.toMatchObject({
      currentPrincipal: {
        subject: "development-user",
        displayName: "Ben Selleslagh",
      },
      authProvider: "workos",
    });
  });

  it("loads organization, project, and WorkOS-backed member settings", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(CONTEXT))
      .mockResolvedValueOnce(
        jsonResponse({
          id: CONTEXT.organization.id,
          name: "Development organization",
          slug: "development",
          createdAt: "2026-08-20T00:00:00.000Z",
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          data: [
            {
              id: PROJECT_ID,
              name: "Default project",
              slug: "default",
              createdAt: "2026-08-20T00:00:00.000Z",
            },
          ],
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          data: [
            {
              id: CONTEXT.principal.id,
              principalId: CONTEXT.principal.id,
              subject: "development-user",
              displayName: "Ben Selleslagh",
              email: "developer@example.test",
              role: "owner",
              scopes: ["*"],
            },
          ],
        }),
      )
      .mockResolvedValueOnce(jsonResponse({ data: [] }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(new HttpConsoleApi().getSettings()).resolves.toMatchObject({
      organization: {
        id: CONTEXT.organization.id,
        slug: "development",
      },
      projects: [{ id: PROJECT_ID, slug: "default", current: true }],
      members: [
        {
          name: "Ben Selleslagh",
          subject: "development-user",
          email: "developer@example.test",
          current: true,
        },
      ],
    });
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      "/v1/context",
      `/v1/organizations/${CONTEXT.organization.id}`,
      "/v1/projects?limit=100",
      `/v1/projects/${PROJECT_ID}/members?limit=100`,
      `/v1/projects/${PROJECT_ID}/api-keys?limit=100`,
    ]);
  });

  it.each([
    ["an organization owner", "human", "owner", ["agent:read"], true],
    ["an organization admin", "human", "admin", ["agent:read"], true],
    ["an organization member", "human", "member", ["*"], false],
    ["a project:admin API key", "api_key", null, ["project:admin"], true],
    ["a read-only API key", "api_key", null, ["agent:read"], false],
  ] as const)(
    "lets %s manage configuration backups only when the API would",
    async (_label, kind, organizationRole, scopes, expected) => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) =>
          jsonResponse(
            url === "/v1/context"
              ? {
                  ...CONTEXT,
                  principal: {
                    ...CONTEXT.principal,
                    kind,
                    organizationRole,
                    scopes,
                  },
                }
              : url.startsWith("/v1/organizations/")
                ? { id: CONTEXT.organization.id, name: "Local", slug: "local" }
                : { data: [] },
          ),
        ),
      );
      const settings = await new HttpConsoleApi().getSettings();
      expect(settings.canManageConfiguration).toBe(expected);
    },
  );

  it("downloads, previews, and restores configuration backups through organization routes", async () => {
    // IAP context loads without a login round trip, so every call is listed.
    const context = { ...CONTEXT, authProvider: "iap" };
    const backup = {
      format: "oao.organization-configuration",
      organization: { slug: "local", name: "Local organization" },
    } as unknown as ConfigurationBackup;
    const plan = { ready: true, requiredCredentials: [] };
    const result = { restored: true, projects: [], warnings: [] };
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(context))
      .mockResolvedValueOnce(jsonResponse(backup))
      .mockResolvedValueOnce(jsonResponse(plan))
      .mockResolvedValueOnce(jsonResponse(result, 201))
      .mockResolvedValueOnce(jsonResponse(context));
    vi.stubGlobal("fetch", fetchMock);
    const api = new HttpConsoleApi();
    const credentials = { modelProviders: { "provider-1": "sk-or-restored" } };

    await expect(api.downloadConfigurationBackup()).resolves.toEqual(backup);
    await expect(api.previewConfigurationRestore(backup)).resolves.toEqual(
      plan,
    );
    await expect(
      api.restoreConfiguration({ backup, credentials }),
    ).resolves.toEqual(result);
    // The restore adds projects, so the cached context is loaded again.
    await api.getContext();

    const organization = `/v1/organizations/${CONTEXT.organization.id}`;
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      "/v1/context",
      `${organization}/configuration-backup`,
      `${organization}/configuration-restore/preview`,
      `${organization}/configuration-restore`,
      "/v1/context",
    ]);
    const download = fetchMock.mock.calls[1]?.[1] as RequestInit;
    expect(download.method ?? "GET").toBe("GET");
    const preview = fetchMock.mock.calls[2]?.[1] as RequestInit;
    expect(preview.method).toBe("POST");
    expect(preview.body).toBe(JSON.stringify({ backup }));
    const restore = fetchMock.mock.calls[3]?.[1] as RequestInit;
    expect(restore.method).toBe("POST");
    expect(restore.body).toBe(JSON.stringify({ backup, credentials }));
    expect(new Headers(restore.headers).get("idempotency-key")).toBeTruthy();
  });

  it("creates, updates, and removes project members", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(CONTEXT))
      .mockResolvedValue(jsonResponse({}));
    vi.stubGlobal("fetch", fetchMock);
    const api = new HttpConsoleApi();

    await api.addMember({
      subject: "reviewer@example.test",
      role: "viewer",
      scopes: ["agent:read"],
    });
    await api.updateMemberRole("member/one", "member");
    await api.removeMember("member/one");
    await api.removeMemberFromProject("member/one");

    expect(fetchMock.mock.calls.slice(1).map(([url]) => url)).toEqual([
      `/v1/projects/${PROJECT_ID}/members`,
      `/v1/projects/${PROJECT_ID}/members/member%2Fone`,
      `/v1/projects/${PROJECT_ID}/members/member%2Fone`,
      `/v1/projects/${PROJECT_ID}/members/member%2Fone/project-access`,
    ]);
    expect(
      (fetchMock.mock.calls[1]?.[1] as RequestInit | undefined)?.method,
    ).toBe("POST");
    expect(
      (fetchMock.mock.calls[2]?.[1] as RequestInit | undefined)?.method,
    ).toBe("PATCH");
    expect(
      (fetchMock.mock.calls[3]?.[1] as RequestInit | undefined)?.method,
    ).toBe("DELETE");
    expect(
      (fetchMock.mock.calls[4]?.[1] as RequestInit | undefined)?.method,
    ).toBe("DELETE");
  });

  it("archives model presets and removes provider connections with DELETE requests", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(CONTEXT))
      .mockResolvedValue(jsonResponse({}));
    vi.stubGlobal("fetch", fetchMock);
    const api = new HttpConsoleApi();

    await api.archiveModelPreset("preset/one");
    await api.removeModelProvider("provider/one");

    expect(fetchMock.mock.calls.slice(1).map(([url]) => url)).toEqual([
      `/v1/projects/${PROJECT_ID}/model-presets/preset%2Fone`,
      `/v1/projects/${PROJECT_ID}/model-providers/provider%2Fone`,
    ]);
    for (const call of fetchMock.mock.calls.slice(1)) {
      const init = call[1] as RequestInit;
      expect(init.method).toBe("DELETE");
      expect(new Headers(init.headers).get("idempotency-key")).toBeTruthy();
    }
  });

  it("deletes an agent with an idempotent DELETE request", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(CONTEXT))
      .mockResolvedValue(jsonResponse({ id: "agent/one", deleted: true }));
    vi.stubGlobal("fetch", fetchMock);
    const api = new HttpConsoleApi();

    await api.deleteAgent("agent/one");

    expect(fetchMock.mock.calls[1]?.[0]).toBe(
      `/v1/projects/${PROJECT_ID}/agents/agent%2Fone`,
    );
    const init = fetchMock.mock.calls[1]?.[1] as RequestInit | undefined;
    expect(init?.method).toBe("DELETE");
    expect(new Headers(init?.headers).get("idempotency-key")).toBeTruthy();
  });

  it("disables and removes Skills with idempotent PATCH and DELETE requests", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(CONTEXT))
      .mockResolvedValueOnce(jsonResponse({ id: "skill/one", enabled: false }))
      .mockResolvedValueOnce(
        jsonResponse({ id: "skill/one", disabledAt: "2026-08-30T00:00:00Z" }),
      )
      .mockResolvedValue(jsonResponse({ id: "skill/one", deleted: true }));
    vi.stubGlobal("fetch", fetchMock);
    const api = new HttpConsoleApi();

    await api.setSkillEnabled("skill/one", false);
    await api.deleteSkill("skill/one");

    const calls = fetchMock.mock.calls.slice(1);
    expect(calls.map(([url]) => url)).toEqual([
      `/v1/projects/${PROJECT_ID}/skills/skill%2Fone`,
      `/v1/projects/${PROJECT_ID}/skills/skill%2Fone`,
      `/v1/projects/${PROJECT_ID}/skills/skill%2Fone`,
    ]);
    const patch = calls[0]?.[1] as RequestInit;
    expect(patch.method).toBe("PATCH");
    expect(patch.body).toBe(JSON.stringify({ enabled: false }));
    expect(new Headers(patch.headers).get("idempotency-key")).toBeTruthy();
    expect((calls[1]?.[1] as RequestInit | undefined)?.method ?? "GET").toBe(
      "GET",
    );
    const remove = calls[2]?.[1] as RequestInit;
    expect(remove.method).toBe("DELETE");
    expect(new Headers(remove.headers).get("idempotency-key")).toBeTruthy();
  });

  it("manages event webhooks through idempotent project routes", async () => {
    const webhook = { id: "webhook/one", displayName: "Convex" };
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(CONTEXT))
      .mockResolvedValueOnce(
        jsonResponse({
          data: [webhook],
          pageInfo: { hasMore: false, nextCursor: null },
          credentialEncryptionConfigured: true,
          privateNetworkEndpointsAllowed: true,
        }),
      )
      .mockResolvedValueOnce(jsonResponse(webhook, 201))
      .mockResolvedValueOnce(jsonResponse(webhook))
      .mockResolvedValueOnce(jsonResponse(webhook))
      .mockResolvedValueOnce(
        jsonResponse({ id: "webhook/one", deleted: true }),
      );
    vi.stubGlobal("fetch", fetchMock);
    const api = new HttpConsoleApi();
    const signingSecret = `whsec_${btoa("s".repeat(32))}`;

    await expect(api.listEventWebhooks()).resolves.toEqual({
      data: [webhook],
      credentialEncryptionConfigured: true,
      privateNetworkEndpointsAllowed: true,
    });
    await api.createEventWebhook({
      displayName: "Convex",
      endpointUrl: "https://example.convex.site/oao/events",
      signingSecret,
      eventKinds: ["run.*", "message.created"],
      includeMessageContent: true,
      deliverFrom: "beginning",
    });
    await api.updateEventWebhook("webhook/one", { enabled: false });
    await api.rotateEventWebhookCredential("webhook/one", {
      signingSecret,
      previousCredentialTtlSeconds: 0,
    });
    await api.deleteEventWebhook("webhook/one");

    const calls = fetchMock.mock.calls.slice(1);
    expect(calls.map(([url]) => url)).toEqual([
      `/v1/projects/${PROJECT_ID}/event-webhooks?limit=200`,
      `/v1/projects/${PROJECT_ID}/event-webhooks`,
      `/v1/projects/${PROJECT_ID}/event-webhooks/webhook%2Fone`,
      `/v1/projects/${PROJECT_ID}/event-webhooks/webhook%2Fone/credential`,
      `/v1/projects/${PROJECT_ID}/event-webhooks/webhook%2Fone`,
    ]);
    const inits = calls.map(([, init]) => (init ?? {}) as RequestInit);
    expect(inits.map((init) => init.method ?? "GET")).toEqual([
      "GET",
      "POST",
      "PATCH",
      "PUT",
      "DELETE",
    ]);
    expect(inits[0]?.body).toBeUndefined();
    expect(JSON.parse(String(inits[1]?.body))).toEqual({
      displayName: "Convex",
      endpointUrl: "https://example.convex.site/oao/events",
      signingSecret,
      eventKinds: ["run.*", "message.created"],
      includeMessageContent: true,
      deliverFrom: "beginning",
    });
    expect(JSON.parse(String(inits[2]?.body))).toEqual({ enabled: false });
    expect(JSON.parse(String(inits[3]?.body))).toEqual({
      signingSecret,
      previousCredentialTtlSeconds: 0,
    });
    expect(inits[4]?.body).toBeUndefined();
    for (const init of inits.slice(1))
      expect(new Headers(init.headers).get("idempotency-key")).toBeTruthy();
    expect(new Headers(inits[0]?.headers).get("idempotency-key")).toBeNull();
  });

  it("bootstraps a development session once after an unauthenticated context", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({}, 401))
      .mockResolvedValueOnce(jsonResponse({ authProvider: "development" }))
      .mockResolvedValueOnce(jsonResponse({ principal: CONTEXT.principal }))
      .mockResolvedValueOnce(jsonResponse(CONTEXT));
    vi.stubGlobal("fetch", fetchMock);

    const api = new HttpConsoleApi();
    await expect(api.getContext()).resolves.toMatchObject({
      project: { id: PROJECT_ID },
    });
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      "/v1/context",
      "/v1/auth/provider",
      "/v1/auth/development/login",
      "/v1/context",
    ]);
    expect(fetchMock.mock.calls[2]?.[1]).toEqual(
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({
          "idempotency-key": expect.any(String),
        }),
      }),
    );
  });

  it("uses the configured development provider without an unauthenticated probe", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ principal: CONTEXT.principal }))
      .mockResolvedValueOnce(jsonResponse(CONTEXT));
    vi.stubGlobal("fetch", fetchMock);

    const api = new HttpConsoleApi({ authProvider: "development" });
    await expect(api.getContext()).resolves.toMatchObject({
      project: { id: PROJECT_ID },
    });
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      "/v1/auth/development/login",
      "/v1/context",
    ]);
  });

  it("uses IAP without application login or refresh", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(
      jsonResponse({
        ...CONTEXT,
        authProvider: "iap",
        isIapDefaultProject: true,
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const api = new HttpConsoleApi({ authProvider: "iap" });
    await expect(api.getContext()).resolves.toMatchObject({
      authProvider: "iap",
      isIapDefaultProject: true,
      project: { id: PROJECT_ID },
    });
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(["/v1/context"]);
  });

  it("loads IAP context in a provider-neutral image without development login", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ ...CONTEXT, authProvider: "iap" }));
    vi.stubGlobal("fetch", fetchMock);

    const api = new HttpConsoleApi();
    await expect(api.getContext()).resolves.toMatchObject({
      authProvider: "iap",
      project: { id: PROJECT_ID },
    });
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(["/v1/context"]);
  });

  it("does not fall back to another provider after an IAP rejection", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(jsonResponse({}, 401));
    vi.stubGlobal("fetch", fetchMock);

    const api = new HttpConsoleApi({ authProvider: "iap" });
    await expect(api.getContext()).rejects.toThrow("Request failed (401)");
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(["/v1/context"]);
  });

  it("discovers IAP before handling an unmapped identity rejection", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({}, 401))
      .mockResolvedValueOnce(jsonResponse({ authProvider: "iap" }));
    vi.stubGlobal("fetch", fetchMock);

    const api = new HttpConsoleApi();
    await expect(api.getContext()).rejects.toThrow("Request failed (401)");
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      "/v1/context",
      "/v1/auth/provider",
    ]);
  });

  it("maps delegated parent metadata from session-list responses", async () => {
    const createdAt = "2026-08-21T07:48:00.000Z";
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(CONTEXT))
      .mockResolvedValueOnce(
        jsonResponse({
          data: [
            {
              id: "35891f51-4956-4356-8339-000000000001",
              title: "Delegated: shipment extraction",
              parentSessionId: "6e90d649-a536-4356-98f6-000000000001",
              delegateKey: "shipment-extraction",
              status: "completed",
              agentId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
              agentName: "Shipment extractor",
              inputTokens: 850,
              outputTokens: 17,
              cacheReadTokens: 640,
              cacheWriteTokens: 128,
              costMicrounits: 0,
              costProvenance: "estimated",
              startedAt: "2026-08-21T07:48:01.000Z",
              completedAt: "2026-08-21T07:48:03.000Z",
              createdAt,
              lastActivityAt: createdAt,
            },
          ],
          pageInfo: { hasMore: false, nextCursor: null },
        }),
      );
    vi.stubGlobal("fetch", fetchMock);

    const result = await new HttpConsoleApi().listSessions({});

    expect(result.data[0]).toMatchObject({
      parentSessionId: "6e90d649-a536-4356-98f6-000000000001",
      delegateKey: "shipment-extraction",
      cacheReadTokens: 640,
      cacheWriteTokens: 128,
      startedAt: "2026-08-21T07:48:01.000Z",
      completedAt: "2026-08-21T07:48:03.000Z",
    });
  });

  it("starts WorkOS hosted sign-in when development login is unavailable", async () => {
    const redirectUrl =
      "https://api.workos.com/user_management/authorize?client_id=client_123";
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({}, 401))
      .mockResolvedValueOnce(jsonResponse({ authProvider: "workos" }))
      .mockResolvedValueOnce(jsonResponse({}, 401))
      .mockResolvedValueOnce(jsonResponse({ redirectUrl }));
    const navigateTo = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const api = new HttpConsoleApi({ navigateTo });
    await expect(api.getContext()).rejects.toThrow(
      "Redirecting to WorkOS sign in.",
    );
    await expect(api.getContext()).rejects.toThrow(
      "Redirecting to WorkOS sign in.",
    );
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      "/v1/context",
      "/v1/auth/provider",
      "/v1/auth/refresh",
      "/v1/auth/login",
    ]);
    expect(navigateTo).toHaveBeenCalledWith(redirectUrl);
    expect(navigateTo).toHaveBeenCalledTimes(1);
  });

  it("uses the configured WorkOS provider without probing development login", async () => {
    const redirectUrl =
      "https://api.workos.com/user_management/authorize?client_id=client_123";
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({}, 401))
      .mockResolvedValueOnce(jsonResponse({}, 401))
      .mockResolvedValueOnce(jsonResponse({ redirectUrl }));
    const navigateTo = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const api = new HttpConsoleApi({
      authProvider: "workos",
      navigateTo,
    });
    await expect(api.getContext()).rejects.toThrow(
      "Redirecting to WorkOS sign in.",
    );
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      "/v1/context",
      "/v1/auth/refresh",
      "/v1/auth/login",
    ]);
    expect(navigateTo).toHaveBeenCalledWith(redirectUrl);
  });

  it("silently refreshes an expired WorkOS session and retries the request", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({}, 401))
      .mockResolvedValueOnce(jsonResponse({ expiresAt: "2026-08-26" }))
      .mockResolvedValueOnce(
        jsonResponse({ ...CONTEXT, authProvider: "workos" }),
      );
    const navigateTo = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const api = new HttpConsoleApi({
      authProvider: "workos",
      navigateTo,
    });
    await expect(api.getContext()).resolves.toMatchObject({
      project: { id: PROJECT_ID },
    });
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      "/v1/context",
      "/v1/auth/refresh",
      "/v1/context",
    ]);
    expect(navigateTo).not.toHaveBeenCalled();
  });

  it("shares one WorkOS refresh across concurrent expired requests", async () => {
    let resolveRefresh: ((response: Response) => void) | undefined;
    const refreshResponse = new Promise<Response>((resolve) => {
      resolveRefresh = resolve;
    });
    let expiredResponses = 0;
    const fetchMock = vi.fn(async (url: string) => {
      if (url === "/v1/context")
        return jsonResponse({ ...CONTEXT, authProvider: "workos" });
      if (url === "/v1/auth/refresh") return refreshResponse;
      if (url.includes("/agents?") || url.includes("/skills?")) {
        expiredResponses += 1;
        if (expiredResponses <= 2) return jsonResponse({}, 401);
        return jsonResponse({
          data: [],
          pageInfo: { hasMore: false, nextCursor: null },
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    const api = new HttpConsoleApi({ authProvider: "workos" });

    await api.getContext();
    const requests = Promise.all([api.listAgents({}), api.listSkills({})]);
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.filter(([url]) => url === "/v1/auth/refresh"),
      ).toHaveLength(1),
    );
    resolveRefresh?.(jsonResponse({ expiresAt: "2026-08-26" }));

    await expect(requests).resolves.toHaveLength(2);
    expect(
      fetchMock.mock.calls.filter(([url]) => url === "/v1/auth/refresh"),
    ).toHaveLength(1);
  });

  it("retries a transient WorkOS refresh failure on the next request", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({}, 401))
      .mockResolvedValueOnce(
        jsonResponse(
          { message: "Authentication provider is unavailable" },
          503,
        ),
      )
      .mockResolvedValueOnce(jsonResponse({}, 401))
      .mockResolvedValueOnce(jsonResponse({ expiresAt: "2026-08-26" }))
      .mockResolvedValueOnce(
        jsonResponse({ ...CONTEXT, authProvider: "workos" }),
      );
    const navigateTo = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const api = new HttpConsoleApi({
      authProvider: "workos",
      navigateTo,
    });

    await expect(api.getContext()).rejects.toThrow(
      "Authentication provider is unavailable",
    );
    await expect(api.getContext()).resolves.toMatchObject({
      project: { id: PROJECT_ID },
    });
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      "/v1/context",
      "/v1/auth/refresh",
      "/v1/context",
      "/v1/auth/refresh",
      "/v1/context",
    ]);
    expect(navigateTo).not.toHaveBeenCalled();
  });

  it("starts a fresh WorkOS login when a stale session has the wrong origin", async () => {
    const redirectUrl =
      "https://api.workos.com/user_management/authorize?client_id=client_123";
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse(
          {
            error: {
              code: "forbidden",
              message: "Request origin is not allowed",
            },
          },
          403,
        ),
      )
      .mockResolvedValueOnce(jsonResponse({ redirectUrl }));
    const navigateTo = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const api = new HttpConsoleApi({
      authProvider: "workos",
      navigateTo,
    });
    await expect(api.getContext()).rejects.toThrow(
      "Redirecting to WorkOS sign in.",
    );
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      "/v1/context",
      "/v1/auth/login",
    ]);
    expect(navigateTo).toHaveBeenCalledWith(redirectUrl);
  });

  it("retries WorkOS login after a transient provider failure", async () => {
    const redirectUrl =
      "https://api.workos.com/user_management/authorize?client_id=client_123";
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({}, 401))
      .mockResolvedValueOnce(jsonResponse({}, 401))
      .mockResolvedValueOnce(
        jsonResponse(
          { message: "Authentication provider is unavailable" },
          503,
        ),
      )
      .mockResolvedValueOnce(jsonResponse({}, 401))
      .mockResolvedValueOnce(jsonResponse({}, 401))
      .mockResolvedValueOnce(jsonResponse({ redirectUrl }));
    const navigateTo = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const api = new HttpConsoleApi({
      authProvider: "workos",
      navigateTo,
    });
    await expect(api.getContext()).rejects.toThrow(
      "Authentication provider is unavailable",
    );
    await expect(api.getContext()).rejects.toThrow(
      "Redirecting to WorkOS sign in.",
    );
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      "/v1/context",
      "/v1/auth/refresh",
      "/v1/auth/login",
      "/v1/context",
      "/v1/auth/refresh",
      "/v1/auth/login",
    ]);
    expect(navigateTo).toHaveBeenCalledWith(redirectUrl);
  });

  it("does not turn an authorization failure into a new login", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(CONTEXT))
      .mockResolvedValueOnce(
        jsonResponse(
          {
            error: {
              code: "forbidden",
              message: "Principal lacks the required scope",
            },
          },
          403,
        ),
      );
    const navigateTo = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const api = new HttpConsoleApi({
      authProvider: "workos",
      navigateTo,
    });
    await expect(api.listAgents({})).rejects.toThrow(
      "Principal lacks the required scope",
    );
    expect(navigateTo).not.toHaveBeenCalled();
  });

  it("clears the local session and follows the WorkOS logout redirect", async () => {
    const redirectUrl = "https://authkit.example.test/logout";
    const fetchMock = vi.fn(async () => jsonResponse({ redirectUrl }));
    const navigateTo = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const api = new HttpConsoleApi({ navigateTo });
    await api.logout();

    expect(fetchMock).toHaveBeenCalledWith(
      "/v1/auth/logout",
      expect.objectContaining({
        method: "POST",
        credentials: "include",
        headers: expect.objectContaining({
          "idempotency-key": expect.any(String),
        }),
      }),
    );
    expect(navigateTo).toHaveBeenCalledWith(redirectUrl);
  });

  it("scopes project requests and adds a unique idempotency key to mutations", async () => {
    const agent = {
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      name: "Local agent",
      key: "local-agent-a1b2c3d4",
      description: "Local",
      model: "local-default",
      status: "published",
      version: 1,
      createdAt: "2026-08-20T00:00:00.000Z",
      updatedAt: "2026-08-20T00:00:00.000Z",
      versions: [],
    };
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(CONTEXT))
      .mockResolvedValueOnce(jsonResponse(agent))
      .mockResolvedValueOnce(jsonResponse(agent));
    vi.stubGlobal("fetch", fetchMock);
    const api = new HttpConsoleApi();

    await api.createAgent({
      name: "Local agent",
      description: "Local",
      initialConfig: {
        systemPrompt: "Act as a deterministic local managed agent.",
        modelPreset: "local-default",
        tools: [],
        harnessOperations: [
          {
            key: "verify_order",
            description: "Verify an extracted order against shared documents.",
            instructions:
              "Read the shared documents, verify each field, and return the validated result.",
            resultSchema: {
              type: "object",
              properties: { valid: { type: "boolean" } },
              required: ["valid"],
              additionalProperties: false,
            },
            timeoutMs: 120000,
          },
        ],
        sandbox: {
          enabled: true,
          provider: "daytona-primary",
          snapshotId: "77777777-7777-4777-8777-777777777777",
          retentionMinutes: 0,
          network: "none",
          capabilities: ["filesystem_read", "filesystem_write", "shell"],
        },
        limits: { maxTurns: 128, timeoutMs: 60_000 },
      },
    });

    expect(fetchMock.mock.calls[1]?.[0]).toBe(
      `/v1/projects/${PROJECT_ID}/agents`,
    );
    const createInit = fetchMock.mock.calls[1]?.[1] as RequestInit;
    expect(createInit.headers).toEqual(
      expect.objectContaining({ "idempotency-key": expect.any(String) }),
    );
    expect(JSON.parse(String(createInit.body))).toMatchObject({
      name: "Local agent",
      initialConfig: {
        sandbox: { retentionMinutes: 0 },
        modelPreset: "local-default",
        harnessOperations: [
          expect.objectContaining({ key: "verify_order", timeoutMs: 120000 }),
        ],
      },
    });
    expect(fetchMock.mock.calls[2]?.[0]).toBe(
      `/v1/projects/${PROJECT_ID}/agents/${agent.id}`,
    );
  });

  it("lists storage objects with encoded prefix and cursor parameters", async () => {
    const listing = {
      providerId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      prefix: "run-files/runs/run-1/",
      folders: [],
      objects: [
        {
          key: "run-files/runs/run-1/id-1/input.xlsx",
          sizeBytes: 12,
          lastModifiedAt: "2026-08-20T19:21:49.000Z",
        },
      ],
      truncated: false,
    };
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(CONTEXT))
      .mockResolvedValueOnce(jsonResponse(listing));
    vi.stubGlobal("fetch", fetchMock);

    const result = await new HttpConsoleApi().listStorageObjects(
      "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      { prefix: "run-files/runs/run-1/", cursor: "cursor-1" },
    );
    expect(fetchMock.mock.calls[1]?.[0]).toBe(
      `/v1/projects/${PROJECT_ID}/storage-providers/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb/objects?prefix=run-files%2Fruns%2Frun-1%2F&cursor=cursor-1`,
    );
    expect(result).toEqual(listing);
  });

  it("downloads a persisted session file through the secured project route", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(CONTEXT))
      .mockResolvedValueOnce(
        new Response("id,total\n1,42\n", {
          headers: { "content-type": "application/octet-stream" },
        }),
      );
    vi.stubGlobal("fetch", fetchMock);

    const bytes = await new HttpConsoleApi().getSessionFile(
      "session-1",
      "output/monthly result.csv",
    );

    expect(Buffer.from(bytes).toString("utf8")).toBe("id,total\n1,42\n");
    expect(fetchMock.mock.calls[1]?.[0]).toBe(
      `/v1/projects/${PROJECT_ID}/sessions/session-1/files/output/monthly%20result.csv`,
    );
    expect(fetchMock.mock.calls[1]?.[1]).toEqual(
      expect.objectContaining({
        credentials: "include",
        headers: expect.objectContaining({
          accept: "application/octet-stream",
        }),
      }),
    );
  });

  it("reads and sets model preset limits through the public API", async () => {
    const limits = {
      id: "77777777-7777-4777-8777-777777777777",
      presetId: "preset/1",
      contextWindow: 250_000,
      maxOutputTokens: 128_000,
      maxPromptCachePrefixChars: 800_000,
      promptCacheTtl: "1h" as const,
      createdByPrincipalId: CONTEXT.principal.id,
      createdAt: "2026-11-13T00:00:00.000Z",
    };
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(CONTEXT))
      .mockResolvedValueOnce(
        Response.json({
          data: [limits],
          pageInfo: { hasMore: true, nextCursor: "older/limits" },
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          data: [limits],
          pageInfo: { hasMore: false, nextCursor: null },
        }),
      )
      .mockResolvedValueOnce(Response.json(limits, { status: 201 }));
    vi.stubGlobal("fetch", fetchMock);
    const api = new HttpConsoleApi();
    await expect(api.listModelPresetLimits("preset/1")).resolves.toEqual([
      limits,
      limits,
    ]);
    expect(fetchMock.mock.calls.at(-1)?.[0]).toBe(
      `/v1/projects/${PROJECT_ID}/model-presets/preset%2F1/limits?limit=200&cursor=older%2Flimits`,
    );
    const input = {
      contextWindow: 250_000,
      maxOutputTokens: null,
      maxPromptCachePrefixChars: 800_000,
      promptCacheTtl: "1h" as const,
    };
    await api.setModelPresetLimits("preset/1", input);
    const init = fetchMock.mock.calls.at(-1)?.[1] as RequestInit;
    expect(fetchMock.mock.calls.at(-1)?.[0]).toBe(
      `/v1/projects/${PROJECT_ID}/model-presets/preset%2F1/limits`,
    );
    expect(init.method).toBe("POST");
    expect(init.headers).toEqual(
      expect.objectContaining({ "idempotency-key": expect.any(String) }),
    );
    expect(JSON.parse(String(init.body))).toEqual(input);
  });

  it("reads and sets model preset prices and reads session usage through the public API", async () => {
    const usage = { sessionId: "session/1", modelCalls: 5 };
    const price = {
      id: "66666666-6666-4666-8666-666666666666",
      presetId: "preset/1",
      inputUsdPerMillion: 2,
      cachedInputUsdPerMillion: 0.1,
      cacheWriteUsdPerMillion: 2.5,
      outputUsdPerMillion: 10,
      longContext: null,
      validFrom: "2026-11-04T00:00:00.000Z",
      createdByPrincipalId: CONTEXT.principal.id,
      createdAt: "2026-11-04T00:00:00.000Z",
    };
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(CONTEXT))
      .mockResolvedValueOnce(
        Response.json({
          data: [price],
          pageInfo: { hasMore: true, nextCursor: "older/prices" },
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          data: [price],
          pageInfo: { hasMore: false, nextCursor: null },
        }),
      )
      .mockResolvedValueOnce(Response.json(price, { status: 201 }))
      .mockResolvedValueOnce(Response.json(usage));
    vi.stubGlobal("fetch", fetchMock);
    const api = new HttpConsoleApi();
    await expect(api.listModelPresetPrices("preset/1")).resolves.toEqual([
      price,
      price,
    ]);
    expect(fetchMock.mock.calls.at(-2)?.[0]).toBe(
      `/v1/projects/${PROJECT_ID}/model-presets/preset%2F1/prices?limit=200`,
    );
    expect(fetchMock.mock.calls.at(-1)?.[0]).toBe(
      `/v1/projects/${PROJECT_ID}/model-presets/preset%2F1/prices?limit=200&cursor=older%2Fprices`,
    );
    const input = {
      inputUsdPerMillion: 4,
      cachedInputUsdPerMillion: 0.4,
      cacheWriteUsdPerMillion: 5,
      outputUsdPerMillion: 20,
      longContext: null,
      validFrom: "2026-11-22T00:00:00.000Z",
    };
    await api.setModelPresetPrice("preset/1", input);
    const init = fetchMock.mock.calls.at(-1)?.[1] as RequestInit;
    expect(fetchMock.mock.calls.at(-1)?.[0]).toBe(
      `/v1/projects/${PROJECT_ID}/model-presets/preset%2F1/prices`,
    );
    expect(init.method).toBe("POST");
    expect(init.headers).toEqual(
      expect.objectContaining({ "idempotency-key": expect.any(String) }),
    );
    expect(JSON.parse(String(init.body))).toEqual(input);
    await expect(api.getSessionUsage("session/1")).resolves.toEqual(usage);
    expect(fetchMock.mock.calls.at(-1)?.[0]).toBe(
      `/v1/projects/${PROJECT_ID}/sessions/session%2F1/usage`,
    );
  });

  it("reads the pre-aggregated project usage dashboard with period and filter params", async () => {
    const dashboard = {
      from: "2026-11-01T00:00:00.000Z",
      to: "2026-11-08T00:00:00.000Z",
      bucket: "hour",
      filters: {
        agentId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        model: "anthropic/claude-sonnet-4.6",
      },
      availableModels: ["anthropic/claude-sonnet-4.6", "openai/gpt-6.1-sol"],
      summary: {
        runsStarted: 400,
        callsPerHour: 120,
        averageCallMs: 1250,
        totalPromptTokens: 1_000_000,
        modelCalls: 1_200,
        failedCalls: 2,
        inputTokens: 100_000,
        cacheReadTokens: 800_000,
        cacheWriteTokens: 100_000,
        outputTokens: 50_000,
        cacheHitRate: 0.8,
        costMicrounits: 1_250_000,
        costByKind: {
          inputMicrounits: 300_000,
          cacheReadMicrounits: 240_000,
          cacheWriteMicrounits: 600_000,
          outputMicrounits: 110_000,
        },
        cachedCalls: 1_200,
        cacheSavingsCalls: 1_200,
        estimatedCacheSavingsMicrounits: 1_860_000,
        unpricedCalls: 0,
        cacheRead5mTokens: 500_000,
        cacheRead1hTokens: 250_000,
        cacheReadOver1hTokens: 50_000,
        longCacheHitCalls: 300,
        cacheWrite5mTokens: 20_000,
        cacheWrite1hTokens: 80_000,
      },
      series: [],
      byCacheTtl: [],
      byAgent: [],
      byModel: [],
    };
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(CONTEXT))
      .mockResolvedValueOnce(jsonResponse(dashboard));
    vi.stubGlobal("fetch", fetchMock);
    const api = new HttpConsoleApi();
    await expect(
      api.getProjectUsageDashboard({
        from: "2026-11-01T00:00:00.000Z",
        to: "2026-11-08T00:00:00.000Z",
        bucket: "hour",
        agentId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        model: "anthropic/claude-sonnet-4.6",
      }),
    ).resolves.toEqual(dashboard);
    expect(fetchMock.mock.calls.at(-1)?.[0]).toBe(
      `/v1/projects/${PROJECT_ID}/usage/dashboard?from=2026-11-01T00%3A00%3A00.000Z&to=2026-11-08T00%3A00%3A00.000Z&bucket=hour&agentId=aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa&model=anthropic%2Fclaude-sonnet-4.6`,
    );

    // Explicit projectId binds both dashboard and agent-list requests to that project
    // instead of mutable context, and listAgents follows cursor pages past 100 agents.
    const otherProjectId = "23232323-2323-4232-8232-232323232323";
    const firstBatch = Array.from({ length: 100 }, (_, index) => ({
      id: `agent-${index + 1}`,
      key: `agent-${index + 1}`,
      name: `Agent ${index + 1}`,
      description: "",
      model: "anthropic/claude-sonnet-4.6",
      status: "active",
      createdAt: "2026-11-01T00:00:00.000Z",
    }));
    const secondBatch = [
      {
        id: "agent-101",
        key: "agent-101",
        name: "Agent 101",
        description: "",
        model: "anthropic/claude-sonnet-4.6",
        status: "active",
        createdAt: "2026-11-01T00:00:00.000Z",
      },
    ];
    fetchMock
      .mockResolvedValueOnce(jsonResponse(dashboard))
      .mockResolvedValueOnce(
        jsonResponse({
          data: firstBatch,
          pageInfo: { hasMore: true, nextCursor: "cursor-page-2" },
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          data: secondBatch,
          pageInfo: { hasMore: false, nextCursor: null },
        }),
      );
    await api.getProjectUsageDashboard({
      projectId: otherProjectId,
      bucket: "day",
    });
    expect(fetchMock.mock.calls.at(-1)?.[0]).toBe(
      `/v1/projects/${otherProjectId}/usage/dashboard?bucket=day`,
    );
    const pagedAgents = await api.listAgents({
      projectId: otherProjectId,
      page: 1,
      pageSize: Number.POSITIVE_INFINITY,
    });
    expect(pagedAgents.total).toBe(101);
    expect(pagedAgents.data).toHaveLength(101);
    expect(fetchMock.mock.calls.at(-2)?.[0]).toBe(
      `/v1/projects/${otherProjectId}/agents?limit=100`,
    );
    expect(fetchMock.mock.calls.at(-1)?.[0]).toBe(
      `/v1/projects/${otherProjectId}/agents?limit=100&cursor=cursor-page-2`,
    );

    // Ordinary first-page listAgents stops after the first cursor page without walking all pages.
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        data: firstBatch,
        pageInfo: { hasMore: true, nextCursor: "cursor-page-2" },
      }),
    );
    const singlePage = await api.listAgents({
      projectId: otherProjectId,
      page: 1,
    });
    expect(singlePage.data).toHaveLength(10);
    // Only the first cursor page is loaded, so the total is a lower bound.
    expect(singlePage.total).toBe(100);
    expect(singlePage.hasMore).toBe(true);
    expect(fetchMock.mock.calls.at(-1)?.[0]).toBe(
      `/v1/projects/${otherProjectId}/agents?limit=100`,
    );
  });

  it("reads and creates project model presets through the public API", async () => {
    const preset = {
      id: "44444444-4444-4444-8444-444444444444",
      organizationId: CONTEXT.organization.id,
      projectId: PROJECT_ID,
      key: "claude-sonnet-4-6-zdr-v1",
      displayName: "Claude Sonnet 4.6 (zero retention)",
      origin: "project",
      providerId: "55555555-5555-4555-8555-555555555555",
      providerType: "openrouter",
      model: "openrouter/anthropic/claude-sonnet-4.6",
      routing: { zeroDataRetention: true },
      settings: null,
      hosted: true,
      available: true,
      createdByPrincipalId: CONTEXT.principal.id,
      createdAt: "2026-08-20T00:00:00.000Z",
    };
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(CONTEXT))
      .mockResolvedValueOnce(
        jsonResponse({ data: [preset], credentialEncryptionConfigured: true }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          data: [
            {
              providerType: "openai",
              model: "openai/gpt-7-future",
              catalogId: "gpt-7-future",
              name: "Future",
              contextWindow: null,
              maxOutputTokens: null,
              reasoning: false,
              runtimeSupported: false,
            },
          ],
          providerId: preset.providerId,
          providerType: "openrouter",
        }),
      )
      .mockResolvedValueOnce(jsonResponse(preset));
    vi.stubGlobal("fetch", fetchMock);
    const api = new HttpConsoleApi();

    await expect(api.listModelPresets()).resolves.toEqual({
      data: [preset],
      credentialEncryptionConfigured: true,
    });
    expect(fetchMock.mock.calls[1]?.[0]).toBe(
      `/v1/projects/${PROJECT_ID}/model-presets?limit=200`,
    );

    const liveCatalog = await api.listModelCatalog(
      preset.providerId,
      "sonnet 4.6",
    );
    expect(liveCatalog.data[0]?.runtimeSupported).toBe(false);
    expect(fetchMock.mock.calls[2]?.[0]).toBe(
      `/v1/projects/${PROJECT_ID}/model-catalog?limit=200&providerId=${preset.providerId}&search=sonnet%204.6`,
    );

    const input = {
      key: preset.key,
      displayName: preset.displayName,
      providerId: preset.providerId,
      model: preset.model,
      routing: { zeroDataRetention: true } as const,
    };
    await api.createModelPreset(input);
    const createInit = fetchMock.mock.calls[3]?.[1] as RequestInit;
    expect(fetchMock.mock.calls[3]?.[0]).toBe(
      `/v1/projects/${PROJECT_ID}/model-presets`,
    );
    expect(createInit.method).toBe("POST");
    expect(createInit.credentials).toBe("include");
    expect(createInit.headers).toEqual(
      expect.objectContaining({ "idempotency-key": expect.any(String) }),
    );
    expect(JSON.parse(String(createInit.body))).toEqual(input);
    // No provider credential is ever sent from the browser.
    expect(JSON.stringify(fetchMock.mock.calls)).not.toMatch(
      /OPENROUTER_API_KEY|apiKey/u,
    );
  });

  it("creates a project API key and keeps its one-time secret out of list state", async () => {
    const created = {
      id: "66666666-6666-4666-8666-666666666666",
      name: "Session integration",
      prefix: "a1b2c3d4e5f6",
      scopes: AUTHORIZATION_SCOPE_CATALOG.map(([scope]) => scope),
      access: "project",
      shown: true,
      secret: "oao_a1b2c3d4e5f6_one-time-secret-value",
    } as const;
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(CONTEXT))
      .mockResolvedValueOnce(jsonResponse(created));
    vi.stubGlobal("fetch", fetchMock);
    const api = new HttpConsoleApi();

    await expect(
      api.createApiKey({
        name: created.name,
        scopes: created.scopes,
        access: "project",
      }),
    ).resolves.toEqual({ ...created, lastUsedAt: null });

    expect(fetchMock.mock.calls[1]?.[0]).toBe(
      `/v1/projects/${PROJECT_ID}/api-keys`,
    );
    const init = fetchMock.mock.calls[1]?.[1] as RequestInit;
    expect(init.method).toBe("POST");
    expect(init.headers).toEqual(
      expect.objectContaining({ "idempotency-key": expect.any(String) }),
    );
    expect(JSON.parse(String(init.body))).toEqual({
      name: created.name,
      scopes: created.scopes,
      access: "project",
    });
  });

  it("shows a failed run as an error even when it has an end time", async () => {
    const id = "77777777-7777-4777-8777-777777777777";
    const createdAt = "2026-08-20T19:21:48.150Z";
    const session = {
      id,
      status: "failed",
      createdAt,
      timeline: [
        {
          entryType: "run",
          entrySequence: 1,
          startedAt: createdAt,
          completedAt: "2026-08-20T19:21:49.000Z",
          safeDetail: { status: "failed", code: "unfinished_tool" },
        },
      ],
    };
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(jsonResponse(CONTEXT))
        .mockResolvedValueOnce(jsonResponse(session)),
    );
    const detail = await new HttpConsoleApi().getSession(id);
    expect(detail.events).toContainEqual(
      expect.objectContaining({ title: "run", kind: "error", status: "error" }),
    );
  });

  it("maps reasoning and full sandbox calls into transcript activity", async () => {
    const createdAt = "2026-08-20T19:21:48.150Z";
    const session = {
      id: "77777777-7777-4777-8777-777777777777",
      title: "File test",
      status: "completed",
      agentId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      agentName: "Sandbox agent",
      agentVersion: 1,
      latestRunId: "88888888-8888-4888-8888-888888888888",
      createdAt,
      lastActivityAt: createdAt,
      runs: [
        {
          id: "88888888-8888-4888-8888-888888888888",
          state: "completed",
          createdAt,
          settledAt: "2026-08-20T19:21:49.000Z",
        },
      ],
      transcript: [
        {
          id: "message-1",
          runId: "88888888-8888-4888-8888-888888888888",
          role: "user",
          redactedContent: "Create the file.",
          files: [
            {
              id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaab",
              name: "input.xlsx",
              contentType:
                "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
              sizeBytes: 12,
              sha256: "a".repeat(64),
              storageProviderId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
              objectKey:
                "run-files/runs/88888888-8888-4888-8888-888888888888/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaab/input.xlsx",
            },
          ],
          createdAt: "2026-08-20T19:21:40.000Z",
        },
      ],
      timeline: [],
      debug: {
        productEvents: [
          {
            id: "model-started",
            aggregateId: "88888888-8888-4888-8888-888888888888",
            eventKind: "model.invocation_started",
            publicPayload: {
              turnId: "turn-1",
              model: "openrouter/test",
              provider: "openrouter",
              timeoutMs: 300000,
            },
            occurredAt: "2026-08-20T19:21:41.000Z",
          },
          {
            id: "model-retry",
            aggregateId: "88888888-8888-4888-8888-888888888888",
            eventKind: "model.retry_scheduled",
            publicPayload: {
              retry: 1,
              maximumRetries: 3,
              delayMs: 1800,
              timeoutMs: 300000,
            },
            occurredAt: "2026-08-20T19:21:42.000Z",
          },
          {
            id: "harness-event-1",
            aggregateId: "88888888-8888-4888-8888-888888888888",
            eventKind: "harness.operation_completed",
            publicPayload: {
              operationKey: "extract_shipment",
              toolCallId: "tool-call-1",
              taskCharacters: 184,
              timeoutMs: 120000,
              durationMs: 842,
              resultValidated: true,
            },
            occurredAt: "2026-08-20T19:21:44.000Z",
          },
          {
            id: "model-event-2",
            aggregateId: "88888888-8888-4888-8888-888888888888",
            eventKind: "model.invocation_failed",
            publicPayload: {
              model: "openrouter/test",
              provider: "openrouter",
              inputTokens: 12,
              outputTokens: 3,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              costMicrounits: 0,
              finishReason: "error",
              providerFinishReason: "content_filter",
              errorExplanation:
                "The provider stopped the response because its content filter was triggered, so OAO treated the partial response as incomplete and failed the run.",
            },
            occurredAt: "2026-08-20T19:21:45.300Z",
          },
        ],
        modelInvocations: [
          {
            id: "model-1",
            runId: "88888888-8888-4888-8888-888888888888",
            status: "completed",
            attempt: 1,
            modelKey: "openrouter/test",
            inputTokens: 10,
            outputTokens: 4,
            cacheReadTokens: 6,
            cacheWriteTokens: 2,
            safeResponse: {
              finishReason: "toolUse",
              thinking: "I should create a CSV with three columns.",
            },
            startedAt: "2026-08-20T19:21:45.000Z",
            completedAt: "2026-08-20T19:21:45.000Z",
          },
          {
            id: "model-2",
            runId: "88888888-8888-4888-8888-888888888888",
            status: "failed",
            attempt: 2,
            modelKey: "openrouter/test",
            inputTokens: 12,
            outputTokens: 3,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            safeResponse: {
              finishReason: "error",
              providerFinishReason: "content_filter",
              errorExplanation:
                "The provider stopped the response because its content filter was triggered, so OAO treated the partial response as incomplete and failed the run.",
            },
            startedAt: "2026-08-20T19:21:45.100Z",
            completedAt: "2026-08-20T19:21:45.300Z",
          },
        ],
        toolCalls: [
          {
            id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaac",
            runId: "88888888-8888-4888-8888-888888888888",
            toolName: "lookup_customer",
            owner: "platform",
            stage: "result_committed",
            safeArguments: { customerRef: "NW-4831" },
            safeResult: {
              version: 1,
              status: "success",
              value: { matches: 2, accountStatus: "active" },
            },
            createdAt: "2026-08-20T19:21:46.000Z",
            updatedAt: "2026-08-20T19:21:46.400Z",
          },
          {
            id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaad",
            runId: "88888888-8888-4888-8888-888888888888",
            toolName: "create_refund",
            owner: "caller",
            stage: "result_submitted",
            safeArguments: { chargeId: "charge-1" },
            safeResult: {
              version: 1,
              status: "failure",
              error: { code: "tool_failed", message: "Refund rejected" },
            },
            createdAt: "2026-08-20T19:21:47.000Z",
            updatedAt: "2026-08-20T19:21:47.300Z",
          },
        ],
        sandboxCommands: [
          {
            id: "99999999-9999-4999-8999-999999999999",
            runId: "88888888-8888-4888-8888-888888888888",
            state: "completed",
            toolName: "write",
            path: "/root/test.csv",
            safeCommand: {
              toolName: "write",
              arguments: {
                path: "/root/test.csv",
                content: "id,name\n1,Alice",
              },
            },
            safeResult: {
              exitCode: 0,
              output: { content: [{ type: "text", text: "Wrote 18 bytes" }] },
            },
            createdAt,
            startedAt: createdAt,
            completedAt: "2026-08-20T19:21:48.302Z",
          },
        ],
        workspaceBackups: [
          {
            storageProviderId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
            objectKey: "workspace-backups/thread/workspace.tar.gz",
            generation: 2,
            backedUpAt: "2026-08-20T19:21:49.000Z",
            manifestState: "available",
            files: [
              {
                name: "input.xlsx",
                path: ".oao/attachments/88888888-8888-4888-8888-888888888888/input.xlsx",
                sizeBytes: 12,
              },
              { name: "test.csv", path: "test.csv", sizeBytes: 18 },
            ],
          },
        ],
      },
    };
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(CONTEXT))
      .mockResolvedValueOnce(jsonResponse(session));
    vi.stubGlobal("fetch", fetchMock);

    const api = new HttpConsoleApi();
    const detail = await api.getSession(session.id);
    expect(detail.events).toContainEqual(
      expect.objectContaining({
        id: "harness:tool-call-1",
        kind: "tool",
        source: "activity",
        title: "Harness · extract_shipment",
        summary: "validated result",
        durationMs: 842,
        status: "success",
        harness: expect.objectContaining({
          operationKey: "extract_shipment",
          toolCallId: "tool-call-1",
          phase: "completed",
          modelTurns: 0,
          toolSteps: 0,
          attribution: "complete",
          steps: [],
        }),
        payload: expect.objectContaining({
          rendered: expect.objectContaining({
            operationKey: "extract_shipment",
            phase: "completed",
            toolCallId: "tool-call-1",
            taskCharacters: 184,
            timeoutMs: 120000,
            durationMs: 842,
            resultValidated: true,
            modelTurns: 0,
            toolSteps: 0,
          }),
          raw: null,
          redacted: true,
        }),
      }),
    );
    expect(detail.events).toContainEqual(
      expect.objectContaining({
        id: "debug:productEvents:model-started",
        title: "Model call started",
        status: "info",
        summary:
          "Waiting for the model response; this attempt has a 5-minute timeout.",
      }),
    );
    expect(detail.events).toContainEqual(
      expect.objectContaining({
        id: "debug:productEvents:model-retry",
        title: "Model retry scheduled",
        status: "info",
        summary: "Retry 1 of 3 scheduled after 2 seconds.",
      }),
    );
    expect(detail.events).toContainEqual(
      expect.objectContaining({
        kind: "reasoning",
        tokens: { input: 10, output: 4, cacheRead: 6, cacheWrite: 2 },
      }),
    );
    expect(detail.events).toContainEqual(
      expect.objectContaining({
        id: "debug:productEvents:model-event-2",
        kind: "error",
        source: "runtime",
        title: "model.invocation failed",
        summary:
          "The provider stopped the response because its content filter was triggered, so OAO treated the partial response as incomplete and failed the run.",
        status: "error",
        payload: expect.objectContaining({
          rendered: {
            model: "openrouter/test",
            provider: "openrouter",
            finishReason: "error",
            providerFinishReason: "content_filter",
            errorExplanation:
              "The provider stopped the response because its content filter was triggered, so OAO treated the partial response as incomplete and failed the run.",
          },
        }),
      }),
    );
    expect(detail.events).toContainEqual(
      expect.objectContaining({
        kind: "reasoning",
        status: "error",
        payload: expect.objectContaining({
          rendered: expect.objectContaining({
            finishReason: "error",
            providerFinishReason: "content_filter",
            errorExplanation:
              "The provider stopped the response because its content filter was triggered, so OAO treated the partial response as incomplete and failed the run.",
          }),
        }),
      }),
    );
    expect(detail.events).toContainEqual(
      expect.objectContaining({
        kind: "tool",
        source: "activity",
        title: "write",
        summary: "/root/test.csv",
        status: "success",
        durationMs: 152,
        payload: expect.objectContaining({
          redacted: false,
          rendered: expect.objectContaining({
            arguments: expect.objectContaining({
              content: "id,name\n1,Alice",
            }),
            result: expect.any(Object),
          }),
        }),
      }),
    );
    expect(detail.events).toContainEqual(
      expect.objectContaining({
        kind: "tool",
        source: "activity",
        title: "lookup customer",
        status: "success",
        payload: expect.objectContaining({
          rendered: expect.objectContaining({
            arguments: { customerRef: "NW-4831" },
            result: { matches: 2, accountStatus: "active" },
            resultStatus: "success",
          }),
        }),
      }),
    );
    expect(detail.events).toContainEqual(
      expect.objectContaining({
        title: "create refund",
        status: "error",
        payload: expect.objectContaining({
          rendered: expect.objectContaining({
            result: { code: "tool_failed", message: "Refund rejected" },
            resultStatus: "failure",
          }),
        }),
      }),
    );
    expect(detail.workspaceFiles).toEqual([
      {
        name: "input.xlsx",
        path: ".oao/attachments/88888888-8888-4888-8888-888888888888/input.xlsx",
        sizeBytes: 12,
        uploaded: true,
        backedUp: true,
        backedUpAt: "2026-08-20T19:21:49.000Z",
        storageProviderId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        objectKey:
          "run-files/runs/88888888-8888-4888-8888-888888888888/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaab/input.xlsx",
      },
      {
        name: "test.csv",
        path: "test.csv",
        sizeBytes: 18,
        backedUp: true,
        backedUpAt: "2026-08-20T19:21:49.000Z",
        storageProviderId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        objectKey: "workspace-backups/thread/workspace.tar.gz",
      },
    ]);
    expect(detail.events).toContainEqual(
      expect.objectContaining({
        kind: "reasoning",
        source: "activity",
        title: "Reasoning",
        summary: "I should create a CSV with three columns.",
        durationMs: 5_000,
        payload: expect.objectContaining({ redacted: false }),
      }),
    );
  });

  it("maps the versions a session resolved, and null for older sessions", async () => {
    const resolvedVersions = {
      schemaVersion: 1,
      rootSessionId: "77777777-7777-4777-8777-77777777777a",
      rootAgentVersionId: "aaaaaaa4-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      resolvedAt: "2026-08-20T10:00:00.000Z",
      agentVersions: [
        {
          agentId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          agentVersionId: "aaaaaaa4-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          version: 4,
          skills: [
            {
              skillId: "44444444-4444-4444-8444-444444444444",
              skillVersionId: "44444444-4444-4444-8444-444444444445",
              version: 1,
              name: "shipment-intake",
              followsLatest: true,
            },
          ],
          delegates: [
            {
              key: "document-analyst",
              agentId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
              agentVersionId: "bbbbbbb5-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
              version: 5,
              followsLatest: true,
            },
          ],
        },
        {
          agentId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
          agentVersionId: "bbbbbbb5-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
          version: 5,
          skills: [],
          delegates: [],
        },
      ],
    };
    const base = {
      title: "Resolved versions",
      status: "completed",
      agentId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      agentName: "Support operator",
      agentVersion: 4,
      createdAt: "2026-08-20T10:00:00.000Z",
      lastActivityAt: "2026-08-20T10:00:05.000Z",
      runs: [],
      transcript: [],
      timeline: [],
    };
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(CONTEXT))
      .mockResolvedValueOnce(
        jsonResponse({
          ...base,
          id: "77777777-7777-4777-8777-77777777777a",
          resolvedVersions,
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          ...base,
          id: "77777777-7777-4777-8777-77777777777b",
          resolvedVersions: null,
        }),
      );
    vi.stubGlobal("fetch", fetchMock);
    const api = new HttpConsoleApi();

    expect(
      (await api.getSession("77777777-7777-4777-8777-77777777777a"))
        .resolvedVersions,
    ).toEqual(resolvedVersions);
    expect(
      (await api.getSession("77777777-7777-4777-8777-77777777777b"))
        .resolvedVersions,
    ).toBeNull();
  });

  it("maps the latest run's prompt suggestion, and null without one", async () => {
    const runId = "88888888-8888-4888-8888-888888888881";
    const base = {
      title: "Suggested",
      status: "completed",
      agentId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      agentName: "Support operator",
      agentVersion: 4,
      createdAt: "2026-08-20T10:00:00.000Z",
      lastActivityAt: "2026-08-20T10:00:05.000Z",
      runs: [],
      transcript: [],
      timeline: [],
    };
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(CONTEXT))
      .mockResolvedValueOnce(
        jsonResponse({
          ...base,
          id: "77777777-7777-4777-8777-77777777777c",
          suggestion: { runId, text: "Release ORD-1592 to the carrier" },
        }),
      )
      // A session read from before the field existed, or without a suggestion.
      .mockResolvedValueOnce(
        jsonResponse({ ...base, id: "77777777-7777-4777-8777-77777777777d" }),
      );
    vi.stubGlobal("fetch", fetchMock);
    const api = new HttpConsoleApi();

    const suggested = await api.getSession(
      "77777777-7777-4777-8777-77777777777c",
    );
    expect(suggested.suggestion).toEqual({
      runId,
      text: "Release ORD-1592 to the carrier",
    });
    expect(
      (await api.getSession("77777777-7777-4777-8777-77777777777d")).suggestion,
    ).toBeNull();
  });

  it("orders ordinary session activity chronologically and treats a running sandbox as ready", async () => {
    const runId = "88888888-8888-4888-8888-888888888880";
    const session = {
      id: "77777777-7777-4777-8777-777777777770",
      title: "Ordered file test",
      status: "completed",
      agentId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      agentName: "Sandbox agent",
      agentVersion: 1,
      latestRunId: runId,
      createdAt: "2026-08-20T10:00:00.000Z",
      lastActivityAt: "2026-08-20T10:00:05.000Z",
      runs: [
        {
          id: runId,
          state: "completed",
          createdAt: "2026-08-20T10:00:00.000Z",
          settledAt: "2026-08-20T10:00:05.000Z",
        },
      ],
      transcript: [
        {
          id: "message-user",
          runId,
          role: "user",
          redactedContent: "Create the file.",
          createdAt: "2026-08-20T10:00:00.000Z",
        },
        {
          id: "message-assistant",
          runId,
          role: "assistant",
          redactedContent: "The file is ready.",
          createdAt: "2026-08-20T10:00:05.000Z",
        },
      ],
      timeline: [],
      debug: {
        sandboxes: [
          {
            id: "sandbox-1",
            state: "running",
            createdAt: "2026-08-20T10:00:00.500Z",
            updatedAt: "2026-08-20T10:00:01.000Z",
          },
        ],
        modelInvocations: [
          {
            id: "model-1",
            runId,
            status: "completed",
            attempt: 1,
            modelKey: "openai/gpt-5.6-terra",
            startedAt: "2026-08-20T10:00:01.000Z",
            completedAt: "2026-08-20T10:00:02.000Z",
          },
        ],
        sandboxCommands: [
          {
            id: "command-1",
            runId,
            state: "completed",
            toolName: "write",
            safeCommand: {
              toolName: "write",
              arguments: { path: "/root/test.txt", content: "ready" },
            },
            safeResult: { exitCode: 0, output: "Wrote 5 bytes" },
            createdAt: "2026-08-20T10:00:03.000Z",
            startedAt: "2026-08-20T10:00:03.000Z",
            completedAt: "2026-08-20T10:00:04.000Z",
          },
        ],
      },
    };
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(CONTEXT))
      .mockResolvedValueOnce(jsonResponse(session));
    vi.stubGlobal("fetch", fetchMock);

    const detail = await new HttpConsoleApi().getSession(session.id);

    expect(detail.events.map((event) => event.id)).toEqual([
      "message-user",
      "debug:sandboxes:sandbox-1",
      "debug:modelInvocations:model-1",
      "debug:sandboxCommands:command-1",
      "message-assistant",
    ]);
    expect(detail.events[1]).toEqual(
      expect.objectContaining({
        id: "debug:sandboxes:sandbox-1",
        status: "success",
      }),
    );
  });

  it("consolidates one Harness invocation and its internal turns into one event", async () => {
    const runId = "88888888-8888-4888-8888-888888888889";
    const session = {
      id: "77777777-7777-4777-8777-777777777779",
      title: "Harness test",
      status: "completed",
      agentId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      agentName: "Harness agent",
      agentVersion: 1,
      latestRunId: runId,
      createdAt: "2026-08-20T10:00:00.000Z",
      lastActivityAt: "2026-08-20T10:00:05.000Z",
      runs: [
        {
          id: runId,
          state: "completed",
          createdAt: "2026-08-20T10:00:00.000Z",
          settledAt: "2026-08-20T10:00:05.000Z",
        },
      ],
      transcript: [],
      timeline: [],
      debug: {
        productEvents: [
          {
            id: "harness-start",
            eventKind: "harness.operation_started",
            publicPayload: {
              operationKey: "extract_shipment",
              toolCallId: "tool-call-harness",
              taskCharacters: 126,
              timeoutMs: 120_000,
            },
            occurredAt: "2026-08-20T10:00:01.000Z",
          },
          {
            id: "harness-complete",
            eventKind: "harness.operation_completed",
            publicPayload: {
              operationKey: "extract_shipment",
              toolCallId: "tool-call-harness",
              taskCharacters: 126,
              timeoutMs: 120_000,
              durationMs: 3_000,
              resultValidated: true,
            },
            occurredAt: "2026-08-20T10:00:04.000Z",
          },
        ],
        modelInvocations: [
          {
            id: "inner-model-1",
            runId,
            status: "completed",
            attempt: 1,
            modelKey: "openrouter/test",
            inputTokens: 30,
            outputTokens: 8,
            safeResponse: {
              finishReason: "toolUse",
              thinking: "Sensitive shipment content must not enter the modal.",
            },
            startedAt: "2026-08-20T10:00:01.100Z",
            completedAt: "2026-08-20T10:00:01.500Z",
          },
          {
            id: "inner-model-2",
            runId,
            status: "completed",
            attempt: 2,
            modelKey: "openrouter/test",
            inputTokens: 42,
            outputTokens: 12,
            safeResponse: { finishReason: "stop", thinking: "Private result." },
            startedAt: "2026-08-20T10:00:03.000Z",
            completedAt: "2026-08-20T10:00:03.700Z",
          },
        ],
        sandboxCommands: [
          {
            id: "inner-read",
            runId,
            state: "completed",
            toolName: "read",
            path: "/workspace/order.pdf",
            safeCommand: {
              toolName: "read",
              arguments: { path: "/workspace/order.pdf" },
            },
            safeResult: { output: "raw document contents" },
            startedAt: "2026-08-20T10:00:02.000Z",
            completedAt: "2026-08-20T10:00:02.200Z",
          },
        ],
      },
    };
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(jsonResponse(CONTEXT))
        .mockResolvedValueOnce(jsonResponse(session)),
    );

    const detail = await new HttpConsoleApi().getSession(session.id);
    const harnessEvents = detail.events.filter((event) => event.harness);
    expect(harnessEvents).toHaveLength(1);
    expect(harnessEvents[0]).toEqual(
      expect.objectContaining({
        id: "harness:tool-call-harness",
        summary: "2 model turns · 1 tool step · validated result",
        durationMs: 3_000,
        harness: expect.objectContaining({
          modelTurns: 2,
          toolSteps: 1,
          attribution: "complete",
          steps: [
            expect.objectContaining({
              id: "debug:modelInvocations:inner-model-1",
              title: "Requested read",
              summary: "Model turn 1. Raw scratch content remains private.",
              tokens: { input: 30, output: 8, cacheRead: 0, cacheWrite: 0 },
            }),
            expect.objectContaining({
              id: "debug:sandboxCommands:inner-read",
              title: "read",
              summary: "/workspace/order.pdf",
            }),
            expect.objectContaining({
              id: "debug:modelInvocations:inner-model-2",
              title: "Model turn 2",
            }),
          ],
        }),
      }),
    );
    expect(detail.events.map((event) => event.id)).not.toContain(
      "debug:modelInvocations:inner-model-1",
    );
    expect(JSON.stringify(harnessEvents[0])).not.toContain("Private result");
    expect(JSON.stringify(harnessEvents[0])).not.toContain(
      "raw document contents",
    );
  });

  it("marks overlapping Harness invocations as one parallel batch", async () => {
    const runId = "88888888-8888-4888-8888-888888888890";
    const lifecycle = (
      id: string,
      eventKind: string,
      operationKey: string,
      toolCallId: string,
      occurredAt: string,
    ) => ({
      id,
      eventKind,
      publicPayload: { operationKey, toolCallId, timeoutMs: 120_000 },
      occurredAt,
    });
    const session = {
      id: "77777777-7777-4777-8777-777777777780",
      title: "Parallel Harness test",
      status: "completed",
      agentId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      agentName: "Harness agent",
      agentVersion: 1,
      latestRunId: runId,
      createdAt: "2026-08-20T10:00:00.000Z",
      lastActivityAt: "2026-08-20T10:00:05.000Z",
      runs: [{ id: runId, state: "completed" }],
      transcript: [],
      timeline: [],
      debug: {
        productEvents: [
          lifecycle(
            "start-extract",
            "harness.operation_started",
            "extract_shipment",
            "call-extract",
            "2026-08-20T10:00:01.000Z",
          ),
          lifecycle(
            "start-verify",
            "harness.operation_started",
            "verify_shipment",
            "call-verify",
            "2026-08-20T10:00:01.100Z",
          ),
          lifecycle(
            "complete-verify",
            "harness.operation_completed",
            "verify_shipment",
            "call-verify",
            "2026-08-20T10:00:03.000Z",
          ),
          lifecycle(
            "complete-extract",
            "harness.operation_completed",
            "extract_shipment",
            "call-extract",
            "2026-08-20T10:00:04.000Z",
          ),
        ],
        modelInvocations: [
          {
            id: "ambiguous-inner-turn",
            runId,
            status: "completed",
            attempt: 1,
            modelKey: "openrouter/test",
            inputTokens: 10,
            outputTokens: 2,
            safeResponse: { finishReason: "stop" },
            startedAt: "2026-08-20T10:00:02.000Z",
            completedAt: "2026-08-20T10:00:02.200Z",
          },
        ],
      },
    };
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(jsonResponse(CONTEXT))
        .mockResolvedValueOnce(jsonResponse(session)),
    );

    const detail = await new HttpConsoleApi().getSession(session.id);
    const harnessEvents = detail.events.filter((event) => event.harness);
    expect(harnessEvents).toHaveLength(2);
    expect(harnessEvents.map((event) => event.harness?.parallel)).toEqual([
      {
        groupId: "parallel:call-extract:call-verify",
        count: 2,
        index: 0,
      },
      {
        groupId: "parallel:call-extract:call-verify",
        count: 2,
        index: 1,
      },
    ]);
    expect(
      harnessEvents.every((event) => event.harness?.attribution === "partial"),
    ).toBe(true);
    expect(detail.events).toContainEqual(
      expect.objectContaining({
        id: "debug:modelInvocations:ambiguous-inner-turn",
      }),
    );
  });

  it("attributes concurrent inner turns and tool calls to the exact Harness invocation", async () => {
    const runId = "88888888-8888-4888-8888-888888888891";
    const lifecycle = (
      id: string,
      eventKind: string,
      operationKey: string,
      toolCallId: string,
      occurredAt: string,
    ) => ({
      id,
      eventKind,
      publicPayload: { operationKey, toolCallId, timeoutMs: 120_000 },
      occurredAt,
    });
    const step = (
      id: string,
      operationKey: string,
      harnessToolCallId: string,
      stepKind: "model" | "tool",
      stepId: string,
      stepIndex: number,
      occurredAt: string,
      toolName?: string,
    ) => ({
      id,
      eventKind: "harness.operation_step",
      publicPayload: {
        operationKey,
        harnessToolCallId,
        stepKind,
        stepId,
        stepIndex,
        status: "success",
        durationMs: 20,
        ...(toolName
          ? { toolName, summary: `${toolName} · ${operationKey}.txt` }
          : { inputTokens: 12, outputTokens: 3 }),
      },
      occurredAt,
    });
    const session = {
      id: "77777777-7777-4777-8777-777777777781",
      title: "Correlated parallel Harness test",
      status: "completed",
      agentId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      agentName: "Harness agent",
      agentVersion: 1,
      latestRunId: runId,
      createdAt: "2026-08-20T10:00:00.000Z",
      lastActivityAt: "2026-08-20T10:00:05.000Z",
      runs: [{ id: runId, state: "completed" }],
      transcript: [],
      timeline: [],
      debug: {
        productEvents: [
          lifecycle(
            "start-extract",
            "harness.operation_started",
            "extract_shipment",
            "call-extract",
            "2026-08-20T10:00:01.000Z",
          ),
          lifecycle(
            "start-verify",
            "harness.operation_started",
            "verify_shipment",
            "call-verify",
            "2026-08-20T10:00:01.010Z",
          ),
          step(
            "extract-model-1-step",
            "extract_shipment",
            "call-extract",
            "model",
            "turn:extract-1",
            0,
            "2026-08-20T10:00:01.100Z",
          ),
          step(
            "verify-model-1-step",
            "verify_shipment",
            "call-verify",
            "model",
            "turn:verify-1",
            0,
            "2026-08-20T10:00:01.120Z",
          ),
          step(
            "extract-read-step",
            "extract_shipment",
            "call-extract",
            "tool",
            "tool:extract-read",
            1,
            "2026-08-20T10:00:01.500Z",
            "read",
          ),
          step(
            "verify-read-step",
            "verify_shipment",
            "call-verify",
            "tool",
            "tool:verify-read",
            1,
            "2026-08-20T10:00:01.520Z",
            "read",
          ),
          step(
            "extract-model-2-step",
            "extract_shipment",
            "call-extract",
            "model",
            "turn:extract-2",
            2,
            "2026-08-20T10:00:02.000Z",
          ),
          step(
            "verify-model-2-step",
            "verify_shipment",
            "call-verify",
            "model",
            "turn:verify-2",
            2,
            "2026-08-20T10:00:02.020Z",
          ),
          lifecycle(
            "complete-verify",
            "harness.operation_completed",
            "verify_shipment",
            "call-verify",
            "2026-08-20T10:00:03.000Z",
          ),
          lifecycle(
            "complete-extract",
            "harness.operation_completed",
            "extract_shipment",
            "call-extract",
            "2026-08-20T10:00:03.100Z",
          ),
        ],
        modelInvocations: [
          ...[
            ["extract-1", "call-extract", 0],
            ["verify-1", "call-verify", 0],
            ["extract-2", "call-extract", 2],
            ["verify-2", "call-verify", 2],
          ].map(([turnId, harnessToolCallId, harnessStepIndex], index) => ({
            id: `${turnId}-model`,
            runId,
            status: "completed",
            attempt: index + 1,
            modelKey: "openrouter/test",
            inputTokens: 12,
            outputTokens: 3,
            safeRequest: {
              harnessToolCallId,
              harnessStepId: `turn:${turnId}`,
              harnessStepIndex,
              harnessActionSummary: String(turnId).endsWith("-1")
                ? "Requested read."
                : "Returned the structured result for validation.",
            },
            safeResponse: { finishReason: "toolUse" },
            startedAt: `2026-08-20T10:00:0${index < 2 ? "1" : "2"}.${100 + index * 20}Z`,
            completedAt: `2026-08-20T10:00:0${index < 2 ? "1" : "2"}.${200 + index * 20}Z`,
          })),
        ],
        sandboxCommands: [
          {
            id: "extract-read-command",
            runId,
            commandKey: `sandbox-tool:${runId}:extract-read`,
            state: "completed",
            toolName: "read",
            path: "extract_shipment.txt",
            safeCommand: {
              toolName: "read",
              arguments: { path: "extract_shipment.txt" },
            },
            safeResult: { output: "redacted fixture" },
            startedAt: "2026-08-20T10:00:01.500Z",
            completedAt: "2026-08-20T10:00:01.550Z",
          },
          {
            id: "verify-read-command",
            runId,
            commandKey: `sandbox-tool:${runId}:verify-read`,
            state: "completed",
            toolName: "read",
            path: "verify_shipment.txt",
            safeCommand: {
              toolName: "read",
              arguments: { path: "verify_shipment.txt" },
            },
            safeResult: { output: "redacted fixture" },
            startedAt: "2026-08-20T10:00:01.520Z",
            completedAt: "2026-08-20T10:00:01.570Z",
          },
        ],
      },
    };
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(jsonResponse(CONTEXT))
        .mockResolvedValueOnce(jsonResponse(session)),
    );

    const detail = await new HttpConsoleApi().getSession(session.id);
    const harnessEvents = detail.events.filter((event) => event.harness);
    expect(harnessEvents).toHaveLength(2);
    const extract = harnessEvents.find(
      (event) => event.harness?.operationKey === "extract_shipment",
    )!;
    const verify = harnessEvents.find(
      (event) => event.harness?.operationKey === "verify_shipment",
    )!;
    expect(extract.harness).toEqual(
      expect.objectContaining({
        modelTurns: 2,
        toolSteps: 1,
        attribution: "complete",
      }),
    );
    expect(verify.harness).toEqual(
      expect.objectContaining({
        modelTurns: 2,
        toolSteps: 1,
        attribution: "complete",
      }),
    );
    expect(extract.harness?.steps.map((event) => event.summary)).toEqual([
      "Model turn 1. Raw scratch content remains private.",
      "extract_shipment.txt",
      "Model turn 2. Raw scratch content remains private.",
    ]);
    expect(verify.harness?.steps.map((event) => event.summary)).toEqual([
      "Model turn 1. Raw scratch content remains private.",
      "verify_shipment.txt",
      "Model turn 2. Raw scratch content remains private.",
    ]);
    expect(extract.harness?.steps.map((event) => event.title)).toEqual([
      "Requested read",
      "read",
      "Returned the structured result for validation",
    ]);
    expect(detail.events.map((event) => event.id)).not.toContain(
      "debug:sandboxCommands:extract-read-command",
    );
    expect(detail.events.map((event) => event.id)).not.toContain(
      "debug:modelInvocations:verify-2-model",
    );
    expect(JSON.stringify(harnessEvents)).not.toContain("redacted fixture");
  });

  it("ignores shell globs when inferring files for a legacy backup", async () => {
    const createdAt = "2026-08-20T19:21:48.150Z";
    const session = {
      id: "77777777-7777-4777-8777-777777777778",
      title: "Legacy backup",
      status: "completed",
      agentId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      agentName: "Sandbox agent",
      latestRunId: "88888888-8888-4888-8888-888888888888",
      createdAt,
      lastActivityAt: createdAt,
      runs: [],
      transcript: [],
      timeline: [],
      debug: {
        sandboxCommands: [
          {
            state: "completed",
            safeCommand: {
              toolName: "bash",
              arguments: {
                command: "ls .oao/files/*.csv && cat .oao/files/result.csv",
              },
            },
            completedAt: createdAt,
          },
        ],
        workspaceBackups: [
          {
            manifestState: "missing",
            backedUpAt: "2026-08-20T19:21:49.000Z",
          },
        ],
      },
    };
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(CONTEXT))
      .mockResolvedValueOnce(jsonResponse(session));
    vi.stubGlobal("fetch", fetchMock);

    const detail = await new HttpConsoleApi().getSession(session.id);
    expect(detail.workspaceFiles).toEqual([
      {
        name: "result.csv",
        path: ".oao/files/result.csv",
        backedUp: true,
        backedUpAt: "2026-08-20T19:21:49.000Z",
      },
    ]);
  });

  it("sends files when continuing a session", async () => {
    const sessionId = "77777777-7777-4777-8777-777777777777";
    const runId = "88888888-8888-4888-8888-888888888888";
    const createdAt = "2026-08-20T19:21:48.150Z";
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(CONTEXT))
      .mockResolvedValueOnce(jsonResponse({ id: runId }, 202))
      .mockResolvedValueOnce(
        jsonResponse({
          id: sessionId,
          title: "File test",
          status: "queued",
          agentId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          agentName: "File agent",
          agentVersion: 1,
          latestRunId: runId,
          createdAt,
          lastActivityAt: createdAt,
          runs: [{ id: runId, state: "queued", createdAt }],
          transcript: [],
          timeline: [],
          debug: {},
        }),
      );
    vi.stubGlobal("fetch", fetchMock);
    const api = new HttpConsoleApi();
    const files = [
      {
        name: "context.txt",
        contentType: "text/plain",
        dataBase64: "aGVsbG8=",
      },
    ];

    await api.submitMessage(sessionId, { message: "Use this.", files });

    expect(fetchMock.mock.calls[1]?.[0]).toBe(
      `/v1/projects/${PROJECT_ID}/sessions/${sessionId}/runs`,
    );
    const init = fetchMock.mock.calls[1]?.[1] as RequestInit;
    expect(JSON.parse(String(init.body))).toEqual({
      message: "Use this.",
      files,
    });
  });

  it("uses project-scoped Skill package and lifecycle routes", async () => {
    const skillId = "44444444-4444-4444-8444-444444444444";
    const versionId = "55555555-5555-4555-8555-555555555555";
    const detail = {
      id: skillId,
      key: "shipment-intake",
      displayName: "Shipment Intake",
      latestVersionId: versionId,
      version: 1,
      name: "shipment-intake",
      description: "Process shipment intake.",
      contentHash: "4".repeat(64),
      status: "deprecated",
      fileCount: 0,
      versionIds: [versionId],
      createdAt: "2026-08-20T00:00:00.000Z",
      updatedAt: "2026-08-20T00:00:00.000Z",
      versions: [],
    };
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(CONTEXT))
      .mockResolvedValueOnce(
        jsonResponse({ skillVersionId: versionId, status: "deprecated" }),
      )
      .mockResolvedValueOnce(jsonResponse(detail));
    vi.stubGlobal("fetch", fetchMock);
    const api = new HttpConsoleApi();

    await api.updateSkillVersionLifecycle(skillId, versionId, "deprecated");

    expect(fetchMock.mock.calls[1]?.[0]).toBe(
      `/v1/projects/${PROJECT_ID}/skills/${skillId}/versions/${versionId}/lifecycle`,
    );
    const init = fetchMock.mock.calls[1]?.[1] as RequestInit;
    expect(init.method).toBe("PATCH");
    expect(JSON.parse(String(init.body))).toEqual({ status: "deprecated" });
    expect(fetchMock.mock.calls[2]?.[0]).toBe(
      `/v1/projects/${PROJECT_ID}/skills/${skillId}`,
    );
  });

  it("includes cookies and bearer headers on project-scoped resumable SSE", async () => {
    let aborted = false;
    const fetchMock = vi.fn(
      (url: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        if (String(url) === "/v1/context")
          return Promise.resolve(jsonResponse(CONTEXT));
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => {
              aborted = true;
              reject(new Error("aborted"));
            },
            { once: true },
          );
        });
      },
    );
    vi.stubGlobal("fetch", fetchMock);
    const api = new HttpConsoleApi({
      getAccessToken: async () => "machine-token",
    });

    const connection = api.connectEvents({
      after: "djE6NDI",
      onEvent: vi.fn(),
      onCursor: vi.fn(),
      onError: vi.fn(),
    });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    const [url, init] = fetchMock.mock.calls[1]!;
    expect(url).toBe(`/v1/projects/${PROJECT_ID}/events`);
    expect(String(url)).not.toContain("machine-token");
    expect(init).toEqual(
      expect.objectContaining({
        credentials: "include",
        headers: expect.objectContaining({
          accept: "text/event-stream",
          authorization: "Bearer machine-token",
          "last-event-id": "djE6NDI",
        }),
      }),
    );
    connection.close();
    await waitFor(() => expect(aborted).toBe(true));
  });

  it("streams from 'now', captures x-oao-event-cursor, and resumes via last-event-id on reconnect", async () => {
    let secondAborted = false;
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(": connected\n\n"));
              controller.close();
            },
          }),
          {
            status: 200,
            headers: {
              "content-type": "text/event-stream",
              "x-oao-event-cursor": "djE6OTk",
            },
          },
        ),
      )
      .mockImplementationOnce(
        (_input: unknown, init?: RequestInit) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener(
              "abort",
              () => {
                secondAborted = true;
                reject(new DOMException("Aborted", "AbortError"));
              },
              { once: true },
            );
          }),
      );
    vi.stubGlobal("fetch", fetchMock);
    const api = new HttpConsoleApi();
    const onOpen = vi.fn();
    const onCursor = vi.fn();

    const connection = api.connectEvents({
      projectId: PROJECT_ID,
      from: "now",
      onOpen,
      onEvent: vi.fn(),
      onCursor,
      onError: vi.fn(),
    });

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2), {
      timeout: 2_000,
    });
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(onCursor).toHaveBeenCalledWith("djE6OTk");

    const [firstUrl, firstInit] = fetchMock.mock.calls[0]!;
    expect(firstUrl).toBe(`/v1/projects/${PROJECT_ID}/events?from=now`);
    expect((firstInit as RequestInit | undefined)?.headers).not.toHaveProperty(
      "last-event-id",
    );

    const [secondUrl, secondInit] = fetchMock.mock.calls[1]!;
    expect(secondUrl).toBe(`/v1/projects/${PROJECT_ID}/events`);
    expect((secondInit as RequestInit | undefined)?.headers).toEqual(
      expect.objectContaining({
        "last-event-id": "djE6OTk",
      }),
    );

    connection.close();
    await waitFor(() => expect(secondAborted).toBe(true));
  });

  it("cancels a session's latest run after reading only its runs", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(CONTEXT))
      .mockResolvedValue(
        jsonResponse({
          id: "session-1",
          latestRunId: "run-1",
          runs: [{ id: "run-1", state: "running" }],
        }),
      );
    vi.stubGlobal("fetch", fetchMock);
    await new HttpConsoleApi().runSessionAction("session/1", "cancel");
    const paths = fetchMock.mock.calls.map((call) => String(call[0]));
    expect(paths).toContain(
      `/v1/projects/${PROJECT_ID}/sessions/session%2F1?include=runs`,
    );
    expect(paths).toContain(`/v1/projects/${PROJECT_ID}/runs/run-1/cancel`);
    // The refreshed session the page shows is the full detail.
    expect(paths.at(-1)).toBe(
      `/v1/projects/${PROJECT_ID}/sessions/session%2F1`,
    );
  });

  it("cancels the active run rather than a newer queued follow-up and keeps cancel available when the queued follow-up is cancelled", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(CONTEXT))
      .mockResolvedValueOnce(
        jsonResponse({
          id: "session-queued",
          latestRunId: "run-b",
          latestRunState: "queued",
          runs: [
            { id: "run-a", state: "running" },
            { id: "run-b", state: "queued" },
          ],
        }),
      )
      .mockResolvedValueOnce(jsonResponse({ outcome: "reconcile_and_abort" }))
      .mockResolvedValueOnce(
        jsonResponse({
          id: "session-queued",
          latestRunId: "run-b",
          latestRunState: "cancelled",
          runs: [
            { id: "run-a", state: "running" },
            { id: "run-b", state: "cancelled" },
          ],
        }),
      );
    vi.stubGlobal("fetch", fetchMock);

    const updated = await new HttpConsoleApi().runSessionAction(
      "session-queued",
      "cancel",
    );
    const paths = fetchMock.mock.calls.map((call) => String(call[0]));
    expect(paths).toContain(`/v1/projects/${PROJECT_ID}/runs/run-a/cancel`);
    expect(paths).not.toContain(`/v1/projects/${PROJECT_ID}/runs/run-b/cancel`);
    expect(updated.runId).toBe("run-a");
    expect(updated.status).toBe("running");
    expect(updated.capabilities.canCancel).toBe(true);
  });
});
it("connects and tests Sentry inside the active project", async () => {
  const fetchMock = vi
    .fn()
    .mockResolvedValueOnce(jsonResponse(CONTEXT))
    .mockResolvedValue(jsonResponse({}));
  vi.stubGlobal("fetch", fetchMock);
  const api = new HttpConsoleApi();
  await api.getSentry();
  await api.saveSentry({
    environment: "dev",
    minimumLevel: "error",
    eventTypes: null,
  });
  await api.testSentry();
  await api.disconnectSentry();
  const root = "/v1/projects/" + PROJECT_ID + "/integrations/sentry";
  expect(fetchMock.mock.calls.slice(1).map((call) => call[0])).toEqual([
    root,
    root,
    root + "/test",
    root,
  ]);
});

it("sends completion filters and reads the stored exchange through project routes", async () => {
  const page = {
    data: [{ id: "chatcmpl-1" }],
    pageInfo: { hasMore: false, nextCursor: null },
  };
  const detail = { ...page.data[0], outputText: "Answer" };
  const fetchMock = vi
    .fn()
    .mockResolvedValueOnce(jsonResponse(CONTEXT))
    .mockResolvedValueOnce(jsonResponse(page))
    .mockResolvedValueOnce(jsonResponse(detail));
  vi.stubGlobal("fetch", fetchMock);
  const api = new HttpConsoleApi();
  expect(
    await api.listCompletions({
      status: "completed",
      modelPreset: "small",
      createdOn: "2026-01-03",
      cursor: "a+",
      limit: 2,
    }),
  ).toEqual(page);
  expect(await api.getCompletion("chatcmpl-1")).toEqual(detail);
  expect(fetchMock.mock.calls[1]?.[0]).toBe(
    `/v1/projects/${PROJECT_ID}/completions?status=completed&modelPreset=small&createdOn=2026-01-03&cursor=a%2B&limit=2`,
  );
  expect(fetchMock.mock.calls[2]?.[0]).toBe(
    `/v1/projects/${PROJECT_ID}/completions/chatcmpl-1`,
  );
});
