import assert from "node:assert/strict";
import test from "node:test";

import {
  OaoApiError,
  OaoClient,
  createRoutes,
  parseEventStream,
  verifyEventWebhookSignature,
} from "../src/index.ts";
import type { ConfigurationBackup, EventWebhookEvent } from "../src/index.ts";

test("route builders scope resources to a project and allow a custom prefix", () => {
  const routes = createRoutes("/platform/v2/");
  assert.equal(
    routes.claimToolCall("project/one", "call one"),
    "/platform/v2/projects/project%2Fone/tool-calls/call%20one/claim",
  );
  assert.equal(
    routes.skillVersionExport("project/one", "skill one", "version/one"),
    "/platform/v2/projects/project%2Fone/skills/skill%20one/versions/version%2Fone/export",
  );
  assert.equal(
    routes.skillDraftFiles("project/one", "draft one"),
    "/platform/v2/projects/project%2Fone/skill-drafts/draft%20one/files",
  );
  assert.equal(
    routes.delegationMessages("project/one", "delegation one"),
    "/platform/v2/projects/project%2Fone/delegations/delegation%20one/messages",
  );
  assert.equal(
    routes.mcpServerDiscovery("project/one", "server one"),
    "/platform/v2/projects/project%2Fone/mcp-servers/server%20one/discover",
  );
  assert.equal(
    routes.mcpServerUsage("project/one", "server one"),
    "/platform/v2/projects/project%2Fone/mcp-servers/server%20one/usage",
  );
  assert.equal(
    routes.mcpAuthorizationDiscovery("project/one"),
    "/platform/v2/projects/project%2Fone/mcp-authorization-discovery",
  );
  assert.equal(
    routes.testMcpCredential("project/one", "credential one"),
    "/platform/v2/projects/project%2Fone/mcp-credentials/credential%20one/test",
  );
  assert.equal(
    routes.agentVersion("project/one", "agent one", "version/one"),
    "/platform/v2/projects/project%2Fone/agents/agent%20one/versions/version%2Fone",
  );
  assert.equal(
    routes.sessionFile(
      "project/one",
      "session one",
      "output/quarterly report.csv",
    ),
    "/platform/v2/projects/project%2Fone/sessions/session%20one/files/output/quarterly%20report.csv",
  );
  assert.throws(() =>
    routes.sessionFile("project/one", "session one", "../secret.txt"),
  );
  assert.equal(routes.context, "/platform/v2/context");
});

test("client lists and downloads persisted session workspace files", async () => {
  const requests: Request[] = [];
  const client = new OaoClient({
    baseUrl: "https://api.example.test",
    apiKey: "oao_test_key",
    fetch: async (input, init) => {
      const request = new Request(input, init);
      requests.push(request);
      if (request.url.endsWith("/files"))
        return Response.json({
          data: [
            { name: "result.csv", path: "output/result.csv", sizeBytes: 4 },
          ],
          generation: 2,
          backedUpAt: "2026-09-01T10:00:00.000Z",
          lastRunId: "00000000-0000-4000-8000-000000000001",
        });
      return new Response("a,b\n", {
        headers: {
          "content-type": "application/octet-stream",
          "content-length": "4",
        },
      });
    },
  });

  const listed = await client.listSessionFiles("project-1", "session-1");
  const downloaded = await client.downloadSessionFile(
    "project-1",
    "session-1",
    "output/result.csv",
  );

  assert.equal(listed.data[0]?.path, "output/result.csv");
  assert.equal(Buffer.from(downloaded.bytes).toString("utf8"), "a,b\n");
  assert.equal(downloaded.name, "result.csv");
  assert.equal(
    requests[1]?.url,
    "https://api.example.test/v1/projects/project-1/sessions/session-1/files/output/result.csv",
  );
  assert.equal(
    requests[1]?.headers.get("authorization"),
    "Bearer oao_test_key",
  );
  assert.equal(requests[1]?.headers.get("accept"), "application/octet-stream");
});

test("client reads project context", async () => {
  const requests: Request[] = [];
  const client = new OaoClient({
    baseUrl: "https://api.example.test",
    fetch: async (input, init) => {
      requests.push(new Request(input, init));
      return Response.json({
        principal: {
          id: "principal-1",
          organizationId: "organization-1",
          projectId: "project-1",
          kind: "human",
          subject: "development-user",
          scopes: ["*"],
        },
        organization: { id: "organization-1", name: "Development" },
        project: { id: "project-1", name: "Default" },
        organizations: [{ id: "organization-1", name: "Development" }],
        projects: [{ id: "project-1", name: "Default" }],
        activeModelPresets: [],
        authProvider: "development",
        isIapDefaultProject: false,
      });
    },
  });

  const context = await client.getContext();
  assert.equal(context.project.id, "project-1");
  assert.equal(context.isIapDefaultProject, false);
  assert.equal(requests[0]?.url, "https://api.example.test/v1/context");
});

test("client waits until a run reaches a terminal state", async () => {
  const states = ["queued", "running", "completed"] as const;
  let requestCount = 0;
  const client = new OaoClient({
    baseUrl: "https://api.example.test",
    fetch: async () => {
      const state = states[Math.min(requestCount, states.length - 1)];
      requestCount += 1;
      return Response.json({ id: "run-1", state });
    },
  });

  const run = await client.waitForRunSettled("project-1", "run-1", {
    timeoutMs: 1_000,
    pollIntervalMs: 1,
  });
  assert.equal(run.state, "completed");
  assert.equal(requestCount, 3);
});

test("client returns the provider logout redirect and includes browser credentials", async () => {
  const requests: Request[] = [];
  const redirectUrl = "https://authkit.example.test/logout";
  const client = new OaoClient({
    baseUrl: "https://api.example.test",
    credentials: "include",
    fetch: async (input, init) => {
      requests.push(new Request(input, init));
      return Response.json({ redirectUrl });
    },
  });

  assert.deepEqual(await client.logout(), { redirectUrl });
  assert.equal(requests[0]?.url, "https://api.example.test/v1/auth/logout");
  assert.equal(requests[0]?.method, "POST");
  assert.equal(requests[0]?.credentials, "include");
});

test("client creates and deletes organization projects", async () => {
  const requests: Request[] = [];
  const client = new OaoClient({
    baseUrl: "https://api.example.test",
    fetch: async (input, init) => {
      requests.push(new Request(input, init));
      return Response.json({
        id: "project-2",
        organizationId: "org-1",
        slug: "eval-lab",
        name: "Eval Lab",
        createdAt: "2026-08-20T10:00:00.000Z",
        deleted: true,
      });
    },
  });

  await client.createProject(
    { slug: "eval-lab", name: "Eval Lab" },
    { idempotencyKey: "project-create-1" },
  );
  await client.deleteProject("project-2", {
    idempotencyKey: "project-delete-1",
  });

  assert.equal(requests[0]?.url, "https://api.example.test/v1/projects");
  assert.equal(requests[0]?.method, "POST");
  assert.equal(requests[0]?.headers.get("idempotency-key"), "project-create-1");
  assert.deepEqual(await requests[0]?.json(), {
    slug: "eval-lab",
    name: "Eval Lab",
  });
  assert.equal(
    requests[1]?.url,
    "https://api.example.test/v1/projects/project-2",
  );
  assert.equal(requests[1]?.method, "DELETE");
  assert.equal(requests[1]?.headers.get("idempotency-key"), "project-delete-1");
});

test("client manages project membership with exact project-scoped writes", async () => {
  const requests: Request[] = [];
  const client = new OaoClient({
    baseUrl: "https://api.example.test",
    fetch: async (input, init) => {
      requests.push(new Request(input, init));
      return Response.json({
        id: "member-1",
        role: "member",
        data: [],
        pageInfo: { hasMore: false, nextCursor: null },
      });
    },
  });

  await client.addMember(
    "project-1",
    {
      subject: "reviewer@example.test",
      role: "viewer",
      scopes: ["agent:read"],
    },
    { idempotencyKey: "member-create-1" },
  );
  await client.addMember(
    "project-1",
    { email: "verified@example.test" },
    { idempotencyKey: "member-iap-create-1" },
  );
  await client.updateMember(
    "project-1",
    "member-1",
    { role: "member" },
    { idempotencyKey: "member-update-1" },
  );
  await client.removeMember("project-1", "member-1", {
    idempotencyKey: "member-remove-1",
  });
  await client.removeMemberFromProject("project-1", "member-1", {
    idempotencyKey: "member-project-remove-1",
  });

  assert.equal(
    requests[0]?.url,
    "https://api.example.test/v1/projects/project-1/members",
  );
  assert.equal(requests[0]?.method, "POST");
  assert.deepEqual(await requests[0]?.json(), {
    subject: "reviewer@example.test",
    role: "viewer",
    scopes: ["agent:read"],
  });
  assert.deepEqual(await requests[1]?.json(), {
    email: "verified@example.test",
  });
  assert.equal(requests[2]?.method, "PATCH");
  assert.deepEqual(await requests[2]?.json(), { role: "member" });
  assert.equal(requests[3]?.method, "DELETE");
  assert.equal(requests[3]?.headers.get("idempotency-key"), "member-remove-1");
  assert.equal(
    requests[4]?.url,
    "https://api.example.test/v1/projects/project-1/members/member-1/project-access",
  );
  assert.equal(
    requests[4]?.headers.get("idempotency-key"),
    "member-project-remove-1",
  );
});

test("client manages redacted MCP resources", async () => {
  const requests: Request[] = [];
  const client = new OaoClient({
    baseUrl: "https://api.example.test",
    fetch: async (input, init) => {
      requests.push(new Request(input, init));
      return Response.json({ id: "mcp-1", credentialConfigured: true });
    },
  });
  await client.createMcpCredential(
    "project-1",
    {
      key: "langsmith-proxy",
      displayName: "LangSmith proxy",
      kind: "static_bearer",
      headerName: null,
      destination: { origin: "https://mcp.example.test", pathPrefix: "/mcp" },
      secret: "secret-value",
    },
    { idempotencyKey: "credential-1" },
  );
  await client.discoverMcpServer(
    "project-1",
    "server-1",
    { credentialPolicyVersionId: "policy-version-1" },
    { idempotencyKey: "discover-1" },
  );
  assert.equal(requests[0]?.url.endsWith("/mcp-credentials"), true);
  assert.equal(requests[0]?.headers.get("idempotency-key"), "credential-1");
  assert.deepEqual(await requests[0]?.json(), {
    key: "langsmith-proxy",
    displayName: "LangSmith proxy",
    kind: "static_bearer",
    headerName: null,
    destination: { origin: "https://mcp.example.test", pathPrefix: "/mcp" },
    secret: "secret-value",
  });
  assert.equal(
    requests[1]?.url.endsWith("/mcp-servers/server-1/discover"),
    true,
  );
});

test("client discovers MCP authorization and tests OAuth credentials without idempotency keys", async () => {
  const requests: Request[] = [];
  const client = new OaoClient({
    baseUrl: "https://api.example.test",
    fetch: async (input, init) => {
      requests.push(new Request(input, init));
      return Response.json({ ok: true, expiresIn: 3600, grantedScope: "a" });
    },
  });
  await client.discoverMcpAuthorization("project-1", {
    endpointUrl: "https://mcp.example.test/mcp",
  });
  const tested = await client.testMcpCredential("project-1", "credential-1");
  assert.deepEqual(tested, { ok: true, expiresIn: 3600, grantedScope: "a" });
  assert.equal(requests[0]?.method, "POST");
  assert.equal(
    requests[0]?.url.endsWith(
      "/projects/project-1/mcp-authorization-discovery",
    ),
    true,
  );
  assert.deepEqual(await requests[0]?.json(), {
    endpointUrl: "https://mcp.example.test/mcp",
  });
  assert.equal(requests[1]?.method, "POST");
  assert.equal(
    requests[1]?.url.endsWith("/mcp-credentials/credential-1/test"),
    true,
  );
  assert.equal(requests[0]?.headers.get("idempotency-key"), null);
  assert.equal(requests[1]?.headers.get("idempotency-key"), null);
});

test("client removes an MCP server and reads what still uses it", async () => {
  const requests: Request[] = [];
  const client = new OaoClient({
    baseUrl: "https://api.example.test",
    fetch: async (input, init) => {
      requests.push(new Request(input, init));
      return Response.json({});
    },
  });
  await client.getMcpServerUsage("project-1", "server-1");
  await client.removeMcpServer("project-1", "server-1", {
    idempotencyKey: "remove-1",
  });
  await client.removeMcpServer("project-1", "server-1", {
    idempotencyKey: "remove-2",
    keepCredentials: true,
  });
  assert.equal(
    requests[0]?.url.endsWith("/projects/project-1/mcp-servers/server-1/usage"),
    true,
  );
  assert.equal(requests[1]?.method, "DELETE");
  assert.equal(
    requests[1]?.url.endsWith("/projects/project-1/mcp-servers/server-1"),
    true,
  );
  assert.equal(requests[1]?.headers.get("idempotency-key"), "remove-1");
  assert.equal(
    requests[2]?.url.endsWith("/mcp-servers/server-1?keepCredentials=true"),
    true,
  );
});

test("client follows up with and cancels a persistent child delegation", async () => {
  const requests: Request[] = [];
  const client = new OaoClient({
    baseUrl: "https://api.example.test",
    fetch: async (input, init) => {
      requests.push(new Request(input, init));
      return Response.json({
        delegationId: "delegation-1",
        state: "cancelled",
      });
    },
  });
  await client.messageDelegation(
    "project-1",
    "delegation-1",
    "Re-check the approved shipment exception.",
    { idempotencyKey: "delegation-message-1" },
  );
  await client.cancelDelegation("project-1", "delegation-1", {
    idempotencyKey: "delegation-cancel-1",
  });
  assert.equal(
    requests[0]?.url,
    "https://api.example.test/v1/projects/project-1/delegations/delegation-1/messages",
  );
  assert.deepEqual(await requests[0]?.json(), {
    message: "Re-check the approved shipment exception.",
  });
  assert.equal(requests[1]?.url.endsWith("/delegation-1/cancel"), true);
  assert.equal(
    requests[1]?.headers.get("idempotency-key"),
    "delegation-cancel-1",
  );
});

test("client publishes and manages exact Skill versions", async () => {
  const requests: Request[] = [];
  const client = new OaoClient({
    baseUrl: "https://api.example.test",
    fetch: async (input, init) => {
      requests.push(new Request(input, init));
      return Response.json({ id: "skill-version-1", status: "active" });
    },
  });
  const input = {
    key: "business-rules",
    displayName: "Business rules",
    name: "business-rules",
    description: "Apply approved operating rules.",
    instructions: "Activate only when operating rules are relevant.",
    files: [
      {
        path: "references/rules.md",
        contentType: "text/markdown",
        dataBase64: "IyBSdWxlcw==",
      },
    ],
  };

  await client.createSkill("project-1", input, {
    idempotencyKey: "skill-create-1",
  });
  await client.updateSkillVersionLifecycle(
    "project-1",
    "skill-1",
    "skill-version-1",
    "revoked",
    { idempotencyKey: "skill-revoke-1" },
  );
  await client.setSkillEnabled("project-1", "skill-1", false, {
    idempotencyKey: "skill-disable-1",
  });
  await client.deleteSkill("project-1", "skill-1", {
    idempotencyKey: "skill-delete-1",
  });

  assert.equal(
    requests[0]?.url,
    "https://api.example.test/v1/projects/project-1/skills",
  );
  assert.equal(requests[0]?.headers.get("idempotency-key"), "skill-create-1");
  assert.deepEqual(await requests[0]?.json(), input);
  assert.equal(requests[1]?.method, "PATCH");
  assert.equal(
    requests[1]?.url,
    "https://api.example.test/v1/projects/project-1/skills/skill-1/versions/skill-version-1/lifecycle",
  );
  assert.deepEqual(await requests[1]?.json(), { status: "revoked" });
  assert.equal(requests[2]?.method, "PATCH");
  assert.equal(
    requests[2]?.url,
    "https://api.example.test/v1/projects/project-1/skills/skill-1",
  );
  assert.deepEqual(await requests[2]?.json(), { enabled: false });
  assert.equal(requests[3]?.method, "DELETE");
  assert.equal(
    requests[3]?.url,
    "https://api.example.test/v1/projects/project-1/skills/skill-1",
  );
  assert.equal(requests[3]?.headers.get("idempotency-key"), "skill-delete-1");
});

test("client authors nested Skill draft resources before publication", async () => {
  const requests: Request[] = [];
  const client = new OaoClient({
    baseUrl: "https://api.example.test",
    fetch: async (input, init) => {
      const request = new Request(input, init);
      requests.push(request);
      if (request.url.endsWith("/publish"))
        return Response.json({
          skillId: "skill-1",
          version: { id: "version-1" },
        });
      return Response.json({
        id: "draft-1",
        skillId: null,
        sourceSkillVersionId: null,
        key: "",
        displayName: "",
        name: "",
        description: "",
        instructions: "",
        revision: requests.length,
        status: "editing",
        publishedSkillVersionId: null,
        entries: [],
        createdAt: "2026-08-21T00:00:00.000Z",
        updatedAt: "2026-08-21T00:00:00.000Z",
      });
    },
  });

  await client.createSkillDraft(
    "project-1",
    {},
    {
      idempotencyKey: "draft-create-1",
    },
  );
  await client.createSkillDraftDirectory(
    "project-1",
    "draft-1",
    "references/customers",
    { idempotencyKey: "draft-directory-1" },
  );
  await client.putSkillDraftFile(
    "project-1",
    "draft-1",
    {
      path: "references/customers/acme.md",
      contentType: "text/markdown",
      dataBase64: "IyBBY21l",
    },
    { idempotencyKey: "draft-file-1" },
  );
  await client.publishSkillDraft("project-1", "draft-1", {
    idempotencyKey: "draft-publish-1",
  });

  assert.equal(requests[0]?.url.endsWith("/skill-drafts"), true);
  assert.equal(requests[1]?.url.endsWith("/draft-1/directories"), true);
  assert.equal(requests[2]?.method, "PUT");
  assert.deepEqual(await requests[2]?.json(), {
    path: "references/customers/acme.md",
    contentType: "text/markdown",
    dataBase64: "IyBBY21l",
  });
  assert.equal(requests[3]?.url.endsWith("/draft-1/publish"), true);
});

test("client encodes pagination, authentication, and idempotency", async () => {
  const requests: Request[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    requests.push(new Request(input, init));
    return Response.json({
      id: "run-1",
      state: "queued",
    });
  };
  const client = new OaoClient({
    baseUrl: "https://api.example.test/",
    apiPrefix: "/platform/v2",
    bearerToken: async () => "token-value",
    fetch,
  });

  await client.submitRun(
    "project one",
    "session/one",
    {
      redactedInput: "hello",
      files: [
        {
          name: "note.txt",
          contentType: "text/plain",
          dataBase64: "aGVsbG8=",
        },
      ],
    },
    { idempotencyKey: "submit-1" },
  );
  assert.equal(
    requests[0]?.url,
    "https://api.example.test/platform/v2/projects/project%20one/sessions/session%2Fone/runs",
  );
  assert.equal(requests[0]?.headers.get("authorization"), "Bearer token-value");
  assert.equal(requests[0]?.headers.get("idempotency-key"), "submit-1");
  assert.deepEqual(await requests[0]?.json(), {
    redactedInput: "hello",
    files: [
      {
        name: "note.txt",
        contentType: "text/plain",
        dataBase64: "aGVsbG8=",
      },
    ],
  });
});

test("client creates a session together with its initial durable run", async () => {
  let request: Request | undefined;
  const client = new OaoClient({
    baseUrl: "https://api.example.test",
    apiKey: "oao_test_key",
    fetch: async (input, init) => {
      request = new Request(input, init);
      return Response.json({
        id: "session-1",
        latestRunId: "run-1",
        status: "queued",
        run: { id: "run-1", state: "queued" },
      });
    },
  });

  await client.createSession(
    "project-1",
    {
      agentId: "agent-1",
      title: "Repository review",
      initialMessage: "Review the repository entry point.",
      files: [
        {
          name: "entry.ts",
          contentType: "application/typescript",
          dataBase64: "ZXhwb3J0IHt9Ow==",
        },
      ],
    },
    { idempotencyKey: "session-1" },
  );

  assert.equal(
    request?.url,
    "https://api.example.test/v1/projects/project-1/sessions",
  );
  assert.deepEqual(await request?.json(), {
    agentId: "agent-1",
    title: "Repository review",
    initialMessage: "Review the repository entry point.",
    files: [
      {
        name: "entry.ts",
        contentType: "application/typescript",
        dataBase64: "ZXhwb3J0IHt9Ow==",
      },
    ],
  });
  assert.equal(request?.headers.get("idempotency-key"), "session-1");
});

test("client publishes the exact managed-agent configuration contract", async () => {
  let request: Request | undefined;
  const client = new OaoClient({
    baseUrl: "https://api.example.test",
    fetch: async (input, init) => {
      request = new Request(input, init);
      return Response.json({ id: "version-2", version: 2 });
    },
  });
  const config = {
    systemPrompt: "Review code without exposing secrets.",
    modelPreset: "project-model-v1",
    tools: [
      {
        name: "read_repository_file",
        description: "Read one allowlisted repository file.",
        owner: "caller" as const,
        approval: "never" as const,
        inputSchema: {
          type: "object",
          properties: { path: { type: "string" } },
          required: ["path"],
          additionalProperties: false,
        },
        outputSchema: {
          type: "object",
          properties: { content: { type: "string" } },
          required: ["content"],
          additionalProperties: false,
        },
      },
    ],
    skillVersionIds: ["00000000-0000-4000-8000-000000000042"],
    // Followed links travel as written: a Skill by ID and a delegate by
    // its agent, beside a delegate pinned to an exact version.
    skillIds: ["00000000-0000-4000-8000-000000000043"],
    delegates: [
      {
        key: "pinned-reviewer",
        description: "Reviews with one exact version.",
        agentVersionId: "00000000-0000-4000-8000-000000000044",
      },
      {
        key: "latest-reviewer",
        description: "Reviews with the latest published version.",
        agentId: "00000000-0000-4000-8000-000000000045",
        maxParallel: 2,
      },
    ],
    harnessOperations: [
      {
        key: "review_changes",
        description: "Review a focused set of repository changes.",
        instructions:
          "Inspect the requested files and return a structured review.",
        resultSchema: {
          type: "object",
          properties: {
            summary: { type: "string" },
            approved: { type: "boolean" },
          },
          required: ["summary", "approved"],
          additionalProperties: false,
        },
        timeoutMs: 45_000,
      },
    ],
    publishTextBeforeToolCalls: true,
    promptSuggestions: true,
    sandbox: {
      enabled: true,
      snapshotId: "77777777-7777-4777-8777-777777777777",
      retentionMinutes: 0,
      provider: "daytona-primary",
      network: "none" as const,
    },
    limits: { maxTurns: 128, timeoutMs: 60_000 },
  };

  await client.publishAgentVersion("project-1", "agent-1", config, {
    idempotencyKey: "version-2",
  });

  assert.deepEqual(await request?.json(), config);
});

test("client sends boxd connections and reads machine presets on the sandbox routes", async () => {
  const requests: Request[] = [];
  const client = new OaoClient({
    baseUrl: "https://api.example.test",
    fetch: async (input, init) => {
      const request = new Request(input, init);
      requests.push(request);
      return Response.json(
        request.method === "POST"
          ? { id: "boxd-test", providerType: "boxd" }
          : {
              providerId: "boxd-test",
              providerType: "boxd",
              data: [{ providerType: "boxd", cpu: 1, memoryGiB: 4 }],
            },
      );
    },
  });
  const provider = await client.createSandboxProvider(
    "project-1",
    {
      key: "boxd-test",
      displayName: "boxd",
      providerType: "boxd",
      apiKey: "sample-key",
      target: "nyc",
    },
    { idempotencyKey: "boxd-create" },
  );
  const body = (await requests[0]!.json()) as {
    providerType: string;
    target: string;
  };
  assert.equal(body.providerType, "boxd");
  assert.equal(body.target, "nyc");
  const catalog = await client.listSandboxSnapshots("project-1", provider.id);
  assert.equal(catalog.providerType, "boxd");
  assert.equal(catalog.data[0]?.cpu, 1);
  const sandbox = {
    enabled: true,
    provider: "boxd-test",
    snapshotId: "bc3bf353-375d-4632-8d7c-60382b55806b",
    network: "none",
    capabilities: ["browser"],
  } as const;
  await client.publishAgentVersion(
    "project-1",
    "agent-1",
    {
      systemPrompt: "Inspect local pages.",
      modelPreset: "local",
      tools: [],
      sandbox,
      limits: { maxTurns: 32, timeoutMs: 60000 },
    },
    { idempotencyKey: "browser-version" },
  );
  assert.deepEqual(
    ((await requests[2]!.json()) as { sandbox: unknown }).sandbox,
    sandbox,
  );
  assert.match(requests[1]!.url, /sandbox-providers\/boxd-test\/snapshots$/u);
});

test("client manages project Daytona connections without a credential read path", async () => {
  const requests: Request[] = [];
  const provider = {
    id: "sandbox-provider-1",
    providerType: "daytona",
    credentialConfigured: true,
  };
  const client = new OaoClient({
    baseUrl: "https://api.example.test",
    fetch: async (input, init) => {
      requests.push(new Request(input, init));
      return Response.json(provider);
    },
  });

  await client.createSandboxProvider(
    "project-1",
    {
      key: "daytona-primary",
      displayName: "Daytona primary",
      providerType: "daytona",
      apiKey: "daytona-secret",
      target: null,
      restrictedEgress: {
        allowedDomains: ["api.example.com"],
        allowedCidrs: [],
      },
    },
    { idempotencyKey: "sandbox-create-1" },
  );
  await client.updateSandboxProviderConfiguration(
    "project-1",
    "sandbox-provider-1",
    {
      target: "us",
      restrictedEgress: {
        allowedDomains: ["*.example.com"],
        allowedCidrs: [],
      },
    },
    { idempotencyKey: "sandbox-config-1" },
  );
  await client.rotateSandboxProviderCredential(
    "project-1",
    "sandbox-provider-1",
    { apiKey: "daytona-rotated" },
    { idempotencyKey: "sandbox-rotate-1" },
  );

  assert.equal(
    requests[0]?.url,
    "https://api.example.test/v1/projects/project-1/sandbox-providers",
  );
  assert.match(requests[1]?.url ?? "", /\/configuration$/u);
  assert.match(requests[2]?.url ?? "", /\/credential$/u);
  assert.equal(requests[0]?.headers.get("idempotency-key"), "sandbox-create-1");
});

test("client manages S3-compatible workspace storage without a credential read path", async () => {
  const requests: Request[] = [];
  const client = new OaoClient({
    baseUrl: "https://api.example.test",
    fetch: async (input, init) => {
      requests.push(new Request(input, init));
      return Response.json({
        id: "storage-provider-1",
        providerType: "s3",
        credentialConfigured: true,
      });
    },
  });

  await client.listStorageProviders("project-1");
  await client.createStorageProvider(
    "project-1",
    {
      key: "workspace-archive",
      displayName: "Workspace archive",
      providerType: "s3",
      endpoint: "https://objects.example.test",
      region: "eu-test-1",
      bucket: "oao-workspaces",
      prefix: "sessions",
      forcePathStyle: true,
      setDefault: true,
      accessKeyId: "access-key",
      secretAccessKey: "secret-access-key",
    },
    { idempotencyKey: "storage-create-1" },
  );
  await client.rotateStorageProviderCredential(
    "project-1",
    "storage-provider-1",
    {
      accessKeyId: "rotated-access-key",
      secretAccessKey: "rotated-secret-access-key",
    },
    { idempotencyKey: "storage-rotate-1" },
  );
  await client.setDefaultStorageProvider("project-1", "storage-provider-1", {
    idempotencyKey: "storage-default-1",
  });
  await client.listStorageObjects("project-1", "storage-provider-1", {
    prefix: "run-files/runs/run-1/",
    cursor: "cursor-1",
  });

  assert.match(requests[0]?.url ?? "", /\/storage-providers$/u);
  assert.equal(requests[0]?.method, "GET");
  assert.equal(requests[1]?.headers.get("idempotency-key"), "storage-create-1");
  assert.match(requests[2]?.url ?? "", /\/credential$/u);
  assert.match(requests[3]?.url ?? "", /\/default$/u);
  assert.deepEqual(await requests[3]?.json(), {});
  assert.equal(requests[4]?.method, "GET");
  assert.equal(
    requests[4]?.url,
    "https://api.example.test/v1/projects/project-1/storage-providers/storage-provider-1/objects?prefix=run-files%2Fruns%2Frun-1%2F&cursor=cursor-1",
  );
});

test("client retrieves snapshots through the selected Daytona connection", async () => {
  let request: Request | undefined;
  const client = new OaoClient({
    baseUrl: "https://api.example.test",
    fetch: async (input, init) => {
      request = new Request(input, init);
      return Response.json({
        data: [],
        providerId: "sandbox/provider",
        providerType: "daytona",
      });
    },
  });

  await client.listSandboxSnapshots("project/one", "sandbox/provider");
  assert.equal(
    request?.url,
    "https://api.example.test/v1/projects/project%2Fone/sandbox-providers/sandbox%2Fprovider/snapshots",
  );
  assert.equal(request?.method, "GET");
});

test("cursor pagination is encoded without exposing project scope in headers", async () => {
  let request: Request | undefined;
  const client = new OaoClient({
    baseUrl: "https://api.example.test",
    fetch: async (input, init) => {
      request = new Request(input, init);
      return Response.json({
        data: [],
        pageInfo: { nextCursor: null, hasMore: false },
      });
    },
  });

  await client.listAgents("project/one", { cursor: "position/41", limit: 25 });
  assert.equal(
    request?.url,
    "https://api.example.test/v1/projects/project%2Fone/agents?cursor=position%2F41&limit=25",
  );
  assert.equal(request?.headers.has("x-organization-id"), false);
});

test("client surfaces the structured error envelope without response-body leakage", async () => {
  const client = new OaoClient({
    baseUrl: "https://api.example.test",
    fetch: async () =>
      Response.json(
        {
          error: {
            code: "idempotency_conflict",
            message: "The idempotency key was already used",
            requestId: "request-1",
          },
        },
        { status: 409 },
      ),
  });

  await assert.rejects(
    client.cancelRun("project-1", "run-1", { idempotencyKey: "cancel-1" }),
    (error: unknown) => {
      assert.ok(error instanceof OaoApiError);
      assert.equal(error.status, 409);
      assert.equal(error.code, "idempotency_conflict");
      assert.equal(error.requestId, "request-1");
      return true;
    },
  );
});

test("event stream parser handles chunking, CRLF, comments, and multiline data", async () => {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(
        encoder.encode(": keepalive\r\nid: 41\r\nevent: product"),
      );
      controller.enqueue(
        encoder.encode('_event\r\ndata: {"one":\r\ndata: 1}\r\n\r\n'),
      );
      controller.close();
    },
  });
  const events = [];
  for await (const event of parseEventStream(body)) events.push(event);
  assert.deepEqual(events, [
    { id: "41", event: "product_event", data: '{"one":\n1}' },
  ]);
});

test("project SSE sends Last-Event-ID and yields the durable event", async () => {
  const encoder = new TextEncoder();
  let request: Request | undefined;
  const event = {
    id: "00000000-0000-4000-8000-000000000001",
    organizationId: "00000000-0000-4000-8000-000000000002",
    projectId: "00000000-0000-4000-8000-000000000003",
    aggregateType: "run",
    aggregateId: "00000000-0000-4000-8000-000000000004",
    aggregateSequence: 2,
    projectPosition: "42",
    kind: "run.state_changed",
    publicPayload: { state: "running" },
    occurredAt: "2026-08-20T00:00:00.000Z",
  } as const;
  const client = new OaoClient({
    baseUrl: "https://api.example.test",
    apiKey: "oao_test_key",
    fetch: async (input, init) => {
      request = new Request(input, init);
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                `id: 42\nevent: product_event\ndata: ${JSON.stringify(event)}\n\n`,
              ),
            );
            controller.close();
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  const frames = [];
  for await (const frame of client.streamProjectEvents("project-1", {
    lastEventId: "40",
    reconnect: false,
  })) {
    frames.push(frame);
  }

  assert.equal(request?.headers.get("last-event-id"), "40");
  assert.equal(request?.headers.get("authorization"), "Bearer oao_test_key");
  assert.deepEqual(frames, [{ id: "42", event: "product_event", data: event }]);
});

test("streamProjectEvents with from='now' captures x-oao-event-cursor for quiet reconnects", async () => {
  const requests: Request[] = [];
  const event = {
    id: "00000000-0000-4000-8000-000000000002",
    organizationId: "00000000-0000-4000-8000-000000000001",
    projectId: "project-1",
    aggregateType: "run",
    aggregateId: "00000000-0000-4000-8000-000000000003",
    aggregateSequence: 2,
    projectPosition: "43",
    kind: "run.state_changed",
    publicPayload: { state: "completed" },
    occurredAt: "2026-01-01T00:00:01.000Z",
  };
  const controller = new AbortController();
  const client = new OaoClient({
    baseUrl: "https://api.example.test",
    apiKey: "oao_test_key",
    fetch: async (input, init) => {
      const req = new Request(input, init);
      requests.push(req);
      if (requests.length === 1) {
        return new Response(
          new ReadableStream({
            start(streamController) {
              streamController.enqueue(
                new TextEncoder().encode(": connected\n\n"),
              );
              streamController.close();
            },
          }),
          {
            headers: {
              "content-type": "text/event-stream",
              "x-oao-event-cursor": "djE6NDI",
            },
          },
        );
      }
      return new Response(
        new ReadableStream({
          start(streamController) {
            streamController.enqueue(
              new TextEncoder().encode(
                `id: djE6NDM\nevent: run.state_changed\ndata: ${JSON.stringify(event)}\n\n`,
              ),
            );
            streamController.close();
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });

  const frames = [];
  for await (const frame of client.streamProjectEvents("project-1", {
    from: "now",
    reconnect: true,
    reconnectDelayMs: 0,
    signal: controller.signal,
  })) {
    frames.push(frame);
    break;
  }

  assert.equal(requests.length, 2);
  assert.equal(
    requests[0]?.url,
    "https://api.example.test/v1/projects/project-1/events?from=now",
  );
  assert.equal(requests[0]?.headers.get("last-event-id"), null);
  assert.equal(
    requests[1]?.url,
    "https://api.example.test/v1/projects/project-1/events",
  );
  assert.equal(requests[1]?.headers.get("last-event-id"), "djE6NDI");
  assert.deepEqual(frames, [
    { id: "djE6NDM", event: "run.state_changed", data: event },
  ]);
});

test("client reads and approves model presets over HTTP", async () => {
  const requests: Request[] = [];
  const client = new OaoClient({
    baseUrl: "https://api.example.test",
    apiKey: "oao_test_key",
    fetch: async (input, init) => {
      const request = new Request(input, init);
      requests.push(request);
      return Response.json(
        request.method === "POST"
          ? { id: "preset-1", key: "claude-sonnet-4-6-zdr-v1" }
          : {
              data: [],
              pageInfo: { hasMore: false, nextCursor: null },
              credentialEncryptionConfigured: true,
            },
      );
    },
  });

  const presets = await client.listModelPresets("project-1", { limit: 100 });
  assert.equal(presets.credentialEncryptionConfigured, true);
  assert.equal(
    requests[0]?.url,
    "https://api.example.test/v1/projects/project-1/model-presets?limit=100",
  );

  await client.listModelCatalog("project-1", {
    providerId: "provider-1",
    search: "sonnet",
    limit: 20,
  });
  assert.equal(
    requests[1]?.url,
    "https://api.example.test/v1/projects/project-1/model-catalog?providerId=provider-1&search=sonnet&limit=20",
  );

  const input = {
    key: "gpt-5-6-terra-v1",
    displayName: "GPT-5.6 Terra",
    providerId: "provider-1",
    model: "openai/gpt-5.6-terra",
    routing: {},
    settings: {
      textFormat: "text" as const,
      mode: "standard" as const,
      effort: "medium" as const,
      verbosity: "medium" as const,
      summary: "auto" as const,
    },
  };
  await client.createModelPreset("project-1", input, {
    idempotencyKey: "preset-1",
  });
  assert.equal(requests[2]?.method, "POST");
  assert.equal(
    requests[2]?.url,
    "https://api.example.test/v1/projects/project-1/model-presets",
  );
  assert.equal(requests[2]?.headers.get("idempotency-key"), "preset-1");
  assert.deepEqual(await requests[2]?.json(), input);
  // The platform bearer credential is sent only as an authorization header.
  for (const request of requests)
    assert.equal(request.headers.get("authorization"), "Bearer oao_test_key");
});

test("model preset writes require an idempotency key", async () => {
  const client = new OaoClient({
    baseUrl: "https://api.example.test",
    fetch: async () => Response.json({}),
  });
  await assert.rejects(
    client.createModelPreset(
      "project-1",
      {
        key: "claude-sonnet-4-6-zdr-v1",
        displayName: "Claude Sonnet 4.6",
        providerId: "provider-1",
        model: "openrouter/anthropic/claude-sonnet-4.6",
      },
      { idempotencyKey: "  " },
    ),
    /idempotencyKey/u,
  );
});

test("live model catalog preserves discovery-only availability", async () => {
  const entry = {
    providerType: "openai",
    model: "openai/gpt-7-future",
    catalogId: "gpt-7-future",
    name: "Future",
    contextWindow: null,
    maxOutputTokens: null,
    reasoning: false,
    runtimeSupported: false,
  };
  const client = new OaoClient({
    baseUrl: "https://api.example.test",
    fetch: async () =>
      Response.json({
        data: [entry],
        providerId: "provider-1",
        providerType: "openai",
        pageInfo: { hasMore: false, nextCursor: null },
      }),
  });
  const result = await client.listModelCatalog("project-1", {
    providerId: "provider-1",
  });
  assert.deepEqual(result.data[0], entry);
});

test("IAP role updates retain organization role and effective scopes in the response", async () => {
  const client = new OaoClient({
    baseUrl: "https://api.example.test",
    fetch: async (_input, init) => {
      assert.equal(init?.method, "PATCH");
      assert.deepEqual(JSON.parse(String(init?.body)), { role: "admin" });
      return Response.json({
        id: "member-1",
        role: "admin",
        organizationRole: "admin",
        scopes: ["project:admin"],
      });
    },
  });
  const member = await client.updateMember(
    "project-1",
    "member-1",
    { role: "admin" },
    { idempotencyKey: "iap-admin" },
  );
  assert.equal(member.organizationRole, "admin");
  assert.deepEqual(member.scopes, ["project:admin"]);
});

test("client manages event webhooks without a signing secret read path", async () => {
  const requests: Request[] = [];
  const client = new OaoClient({
    baseUrl: "https://api.example.test",
    fetch: async (input, init) => {
      requests.push(new Request(input, init));
      return Response.json({ id: "webhook-1", credentialConfigured: true });
    },
  });
  const secret = `whsec_${Buffer.alloc(32, 1).toString("base64")}`;
  await client.listEventWebhooks("project-1", { limit: 5 });
  await client.createEventWebhook(
    "project-1",
    {
      displayName: "Convex",
      endpointUrl: "https://example.convex.site/oao/events",
      signingSecret: secret,
      eventKinds: ["run.*", "message.created"],
      includeMessageContent: true,
    },
    { idempotencyKey: "webhook-create-1" },
  );
  await client.getEventWebhook("project-1", "webhook/1");
  await client.updateEventWebhook(
    "project-1",
    "webhook-1",
    { enabled: false },
    { idempotencyKey: "webhook-update-1" },
  );
  await client.rotateEventWebhookCredential(
    "project-1",
    "webhook-1",
    { signingSecret: secret, previousCredentialTtlSeconds: 0 },
    { idempotencyKey: "webhook-rotate-1" },
  );
  await client.deleteEventWebhook("project-1", "webhook-1", {
    idempotencyKey: "webhook-delete-1",
  });

  assert.deepEqual(
    requests.map((request) => [request.method, new URL(request.url).pathname]),
    [
      ["GET", "/v1/projects/project-1/event-webhooks"],
      ["POST", "/v1/projects/project-1/event-webhooks"],
      ["GET", "/v1/projects/project-1/event-webhooks/webhook%2F1"],
      ["PATCH", "/v1/projects/project-1/event-webhooks/webhook-1"],
      ["PUT", "/v1/projects/project-1/event-webhooks/webhook-1/credential"],
      ["DELETE", "/v1/projects/project-1/event-webhooks/webhook-1"],
    ],
  );
  assert.equal(new URL(requests[0]?.url ?? "").searchParams.get("limit"), "5");
  assert.equal(requests[1]?.headers.get("idempotency-key"), "webhook-create-1");
  assert.deepEqual(await requests[3]?.json(), { enabled: false });
});

test("event webhook signatures verify with Web Crypto", async () => {
  // Standard Webhooks reference vector.
  const referenceVector = "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw";
  const vector = {
    secret: referenceVector,
    webhookId: "msg_p5jXN8AQM9LWM0D4loKWxJek",
    webhookTimestamp: "1614265330",
    body: '{"test": 2432232314}',
    webhookSignature: "v1,bad v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=",
    now: 1614265330,
  };
  assert.equal(await verifyEventWebhookSignature(vector), true);
  assert.equal(
    await verifyEventWebhookSignature({ ...vector, body: '{"test": 1}' }),
    false,
  );
  assert.equal(
    await verifyEventWebhookSignature({ ...vector, now: vector.now + 301 }),
    false,
  );
  assert.equal(
    await verifyEventWebhookSignature({ ...vector, webhookSignature: null }),
    false,
  );
  assert.equal(
    await verifyEventWebhookSignature({ ...vector, secret: "not-a-secret" }),
    false,
  );
});

test("client downloads, previews, and restores an organization configuration backup", async () => {
  const requests: Request[] = [];
  const backup: ConfigurationBackup = {
    format: "oao.organization-configuration",
    formatVersion: 1,
    exportedAt: "2026-10-17T12:00:00.000Z",
    organization: { slug: "acme", name: "Acme" },
    modelProviders: [],
    sandboxProviders: [],
    storageProviders: [],
    mcpServers: [],
    mcpCredentials: [],
    mcpCredentialPolicies: [],
    projects: [],
  };
  const client = new OaoClient({
    baseUrl: "https://api.example.test",
    apiKey: "oao_test_key",
    fetch: async (input, init) => {
      const request = new Request(input, init);
      requests.push(request.clone());
      const body = request.url.endsWith("/configuration-backup")
        ? backup
        : request.url.endsWith("/preview")
          ? { ready: true, requiredCredentials: [] }
          : { restored: true, projects: [] };
      return Response.json(body, {
        status: request.url.endsWith("/configuration-restore") ? 201 : 200,
      });
    },
  });
  assert.deepEqual(await client.downloadConfigurationBackup("org/one"), backup);
  await client.previewConfigurationRestore("org/one", backup);
  await client.restoreConfiguration(
    "org/one",
    { backup, credentials: { modelProviders: {} } },
    { idempotencyKey: "restore-1" },
  );
  assert.deepEqual(
    requests.map((request) => [
      request.method,
      new URL(request.url).pathname,
      request.headers.get("idempotency-key"),
    ]),
    [
      ["GET", "/v1/organizations/org%2Fone/configuration-backup", null],
      [
        "POST",
        "/v1/organizations/org%2Fone/configuration-restore/preview",
        null,
      ],
      [
        "POST",
        "/v1/organizations/org%2Fone/configuration-restore",
        "restore-1",
      ],
    ],
  );
  assert.deepEqual(await requests[2]!.json(), {
    backup,
    credentials: { modelProviders: {} },
  });
});

test("reads and sets model preset prices and reads usage", async () => {
  const requests: Request[] = [];
  const client = new OaoClient({
    baseUrl: "https://api.example.test",
    fetch: async (input, init) => {
      requests.push(new Request(input, init));
      return Response.json({ data: [], pageInfo: { hasMore: false } });
    },
  });
  await client.listModelPresetPrices("project-1", "preset/1", { limit: 5 });
  const price = {
    inputUsdPerMillion: 2,
    cachedInputUsdPerMillion: 0.1,
    cacheWriteUsdPerMillion: 2.5,
    outputUsdPerMillion: 10,
    longContext: null,
    validFrom: "2026-11-22T00:00:00.000Z",
  };
  await client.setModelPresetPrice("project-1", "preset/1", price, {
    idempotencyKey: "price-1",
  });
  await client.getSessionUsage("project-1", "session-1");
  await client.getProjectUsage("project-1", {
    from: "2026-10-01T00:00:00.000Z",
    groupBy: "agent",
  });
  await client.getProjectUsageDashboard("project-1", {
    from: "2026-10-01T00:00:00.000Z",
    to: "2026-10-08T00:00:00.000Z",
    bucket: "hour",
    agentId: "agent-1",
    model: "anthropic/claude-sonnet-4.6",
  });
  assert.equal(
    requests[0]?.url,
    "https://api.example.test/v1/projects/project-1/model-presets/preset%2F1/prices?limit=5",
  );
  assert.equal(requests[1]?.method, "POST");
  assert.equal(
    requests[1]?.url,
    "https://api.example.test/v1/projects/project-1/model-presets/preset%2F1/prices",
  );
  assert.equal(requests[1]?.headers.get("idempotency-key"), "price-1");
  assert.deepEqual(await requests[1]?.json(), price);
  assert.equal(
    requests[2]?.url,
    "https://api.example.test/v1/projects/project-1/sessions/session-1/usage",
  );
  assert.equal(
    requests[3]?.url,
    "https://api.example.test/v1/projects/project-1/usage?from=2026-10-01T00%3A00%3A00.000Z&groupBy=agent",
  );
  assert.equal(
    requests[4]?.url,
    "https://api.example.test/v1/projects/project-1/usage/dashboard?from=2026-10-01T00%3A00%3A00.000Z&to=2026-10-08T00%3A00%3A00.000Z&bucket=hour&agentId=agent-1&model=anthropic%2Fclaude-sonnet-4.6",
  );
});

test("reads and sets model preset limits", async () => {
  const requests: Request[] = [];
  const client = new OaoClient({
    baseUrl: "https://api.example.test",
    fetch: async (input, init) => {
      requests.push(new Request(input, init));
      return Response.json({ data: [], pageInfo: { hasMore: false } });
    },
  });
  await client.listModelPresetLimits("project-1", "preset/1", { limit: 5 });
  const limits = {
    contextWindow: 250_000,
    maxOutputTokens: 128_000,
    maxPromptCachePrefixChars: 800_000,
    promptCacheTtl: "1h" as const,
  };
  await client.setModelPresetLimits("project-1", "preset/1", limits, {
    idempotencyKey: "limits-1",
  });
  assert.equal(
    requests[0]?.url,
    "https://api.example.test/v1/projects/project-1/model-presets/preset%2F1/limits?limit=5",
  );
  assert.equal(requests[1]?.method, "POST");
  assert.equal(
    requests[1]?.url,
    "https://api.example.test/v1/projects/project-1/model-presets/preset%2F1/limits",
  );
  assert.equal(requests[1]?.headers.get("idempotency-key"), "limits-1");
  assert.deepEqual(await requests[1]?.json(), limits);
  await assert.rejects(
    client.setModelPresetLimits("project-1", "preset-1", limits, {
      idempotencyKey: "",
    }),
  );
});

test("price writes require an idempotency key", async () => {
  const client = new OaoClient({
    baseUrl: "https://api.example.test",
    fetch: async () => Response.json({}),
  });
  await assert.rejects(
    client.setModelPresetPrice(
      "project-1",
      "preset-1",
      {
        inputUsdPerMillion: 2,
        cachedInputUsdPerMillion: 0.1,
        cacheWriteUsdPerMillion: 2.5,
        outputUsdPerMillion: 10,
        longContext: null,
      },
      { idempotencyKey: "" },
    ),
  );
});

test("an event webhook event types its attached message and prompt suggestion", () => {
  const event: EventWebhookEvent = {
    id: "11111111-1111-4111-8111-111111111111",
    organizationId: "22222222-2222-4222-8222-222222222222",
    projectId: "33333333-3333-4333-8333-333333333333",
    aggregateType: "run",
    aggregateId: "44444444-4444-4444-8444-444444444444",
    aggregateSequence: 12,
    projectPosition: "151",
    kind: "run.suggestion_created",
    publicPayload: { sessionId: "55555555-5555-4555-8555-555555555555" },
    occurredAt: "2026-09-29T12:00:04.912Z",
    suggestion: {
      runId: "44444444-4444-4444-8444-444444444444",
      text: "Book the 10:00 delivery slot for ORD-1592",
    },
  };
  assert.equal(event.suggestion?.runId, event.aggregateId);
  assert.equal(event.message, undefined);
});

test("client asks for only the session detail sections it names", async () => {
  const requests: Request[] = [];
  const client = new OaoClient({
    baseUrl: "https://api.example.test",
    apiKey: "oao_test_key",
    fetch: async (input, init) => {
      requests.push(new Request(input, init));
      return Response.json({ id: "session-1", resolvedVersions: null });
    },
  });
  await client.getSession("project-1", "session-1");
  await client.getSession("project-1", "session-1", {
    include: ["runs", "pendingWork"],
  });
  await client.getSession("project-1", "session-1", { include: "none" });
  await client.getSession("project-1", "session-1", { include: [] });
  assert.deepEqual(
    requests.map((request) => new URL(request.url).search),
    ["", "?include=runs%2CpendingWork", "?include=none", "?include=none"],
  );
});

test("client submits runs with delivery modes and sends mid-run steering messages", async () => {
  const requests: Request[] = [];
  const client = new OaoClient({
    baseUrl: "https://api.example.test",
    apiKey: "oao_test_key",
    fetch: async (input, init) => {
      requests.push(new Request(input, init));
      return Response.json({
        id: "steer-1",
        runId: "run-1",
        state: "queued",
      });
    },
  });

  await client.submitRun(
    "project-1",
    "session-1",
    {
      message: "Switch to CHF",
      mode: "steer",
      cancelPendingApprovals: true,
    },
    { idempotencyKey: "submit-steer-1" },
  );
  await client.sendRunMessage(
    "project-1",
    "run-1",
    {
      message: "Use the revised tariff",
      mode: "steer",
      onSettled: "create_run",
      cancelPendingApprovals: false,
    },
    { idempotencyKey: "run-msg-1" },
  );

  assert.equal(
    requests[0]?.url,
    "https://api.example.test/v1/projects/project-1/sessions/session-1/runs",
  );
  assert.equal(requests[0]?.method, "POST");
  assert.equal(requests[0]?.headers.get("idempotency-key"), "submit-steer-1");
  assert.deepEqual(await requests[0]?.json(), {
    message: "Switch to CHF",
    mode: "steer",
    cancelPendingApprovals: true,
  });

  assert.equal(
    requests[1]?.url,
    "https://api.example.test/v1/projects/project-1/runs/run-1/messages",
  );
  assert.equal(requests[1]?.method, "POST");
  assert.equal(requests[1]?.headers.get("idempotency-key"), "run-msg-1");
  assert.deepEqual(await requests[1]?.json(), {
    message: "Use the revised tariff",
    mode: "steer",
    onSettled: "create_run",
    cancelPendingApprovals: false,
  });
});
test("Sentry client scopes settings, authorization and test delivery by project", async () => {
  const calls: Request[] = [];
  const client = new OaoClient({
    baseUrl: "https://example.org",
    fetch: async (input, init) => {
      calls.push(new Request(input, init));
      return Response.json({});
    },
  });
  const options = { idempotencyKey: "test" };
  await client.getSentry("one");
  await client.saveSentry(
    "one",
    {
      environment: "dev",
      minimumLevel: "error",
      eventTypes: null,
      dsn: "https://fakepublickey@ingest.example.org/2",
    },
    options,
  );
  await client.startSentryAuthorization("one");
  await client.exchangeSentryCode("one", { code: "sample", state: "state" });
  await client.listSentryProjects("one", "org");
  await client.testSentry("one", options);
  await client.disconnectSentry("one", options);
  assert.deepEqual(
    calls.map((r) => r.method + " " + r.url.split("/integrations/sentry")[1]),
    [
      "GET ",
      "POST ",
      "POST /oauth/start",
      "POST /oauth/exchange",
      "GET /oauth/projects?organization=org",
      "POST /test",
      "DELETE ",
    ],
  );
  assert.ok(
    calls.every(
      (r) =>
        r.url.includes("/v1/projects/one/") && !r.url.includes("fakepublickey"),
    ),
  );
});

test("completion reads and OpenAI base URL use the configured prefix", async () => {
  const urls: string[] = [];
  const client = new OaoClient({
    baseUrl: "https://example.test/",
    apiPrefix: "api/v1",
    fetch: async (input) => {
      urls.push(String(input));
      return Response.json({});
    },
  });
  assert.equal(
    client.openAIBaseURL("p"),
    "https://example.test/api/v1/projects/p/openai/v1",
  );
  await client.listCompletions("p", {
    status: "failed",
    modelPreset: "small",
    createdOn: "2026-01-01",
    limit: 2,
    cursor: "a+",
  });
  await client.getCompletion("p", "chatcmpl-a/b");
  assert.deepEqual(urls, [
    "https://example.test/api/v1/projects/p/completions?status=failed&modelPreset=small&createdOn=2026-01-01&limit=2&cursor=a%2B",
    "https://example.test/api/v1/projects/p/completions/chatcmpl-a%2Fb",
  ]);
});
