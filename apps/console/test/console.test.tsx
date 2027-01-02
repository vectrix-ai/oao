import {
  AUTHORIZATION_SCOPE_CATALOG,
  checkConfigurationBackupReferences,
  parseConfigurationBackup,
} from "@oao/contracts";
import { QueryClient } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";
import { ConsoleApp } from "../src/app";
import { DemoConsoleApi } from "../src/api/context";
import type { ConsoleApi, SessionUsage } from "../src/api/types";
import type { ProductEvent } from "@oao/contracts";

/** Console paths start with the project; this is the demo's home project. */
const DEMO_PROJECT = "/22222222-2222-4222-8222-222222222222";

/** Editor sections other than the definition start collapsed; open one by its heading. */
async function openSection(
  user: ReturnType<typeof userEvent.setup>,
  name: string,
): Promise<void> {
  const toggle = await screen.findByRole("button", { name });
  if (toggle.getAttribute("aria-expanded") !== "true") await user.click(toggle);
}

function readBlobText(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.addEventListener("load", () => resolve(String(reader.result ?? "")));
    reader.addEventListener("error", () => reject(reader.error));
    reader.readAsText(blob);
  });
}

const ACME_IDS = {
  modelProvider: "a0a0a0a0-0000-4000-8000-000000000001",
  storageProvider: "a0a0a0a0-0000-4000-8000-000000000002",
  preset: "a0a0a0a0-0000-4000-8000-000000000003",
  agent: "a0a0a0a0-0000-4000-8000-000000000004",
  agentVersion: "a0a0a0a0-0000-4000-8000-000000000005",
  webhook: "a0a0a0a0-0000-4000-8000-000000000006",
} as const;

const ACME_SIGNING_SECRET = `whsec_${btoa("acme-signing-secret-32-bytes-long")}`;

/** A backup from another organization: nothing in it exists in the demo. */
function acmeBackup() {
  return {
    format: "oao.organization-configuration",
    formatVersion: 1,
    exportedAt: "2026-10-01T08:30:00.000Z",
    organization: { slug: "acme", name: "Acme" },
    modelProviders: [
      {
        id: ACME_IDS.modelProvider,
        key: "openrouter-acme",
        displayName: "Acme OpenRouter",
        providerType: "openrouter",
        archived: false,
        credentialFingerprint: "ab".repeat(6),
      },
    ],
    sandboxProviders: [],
    storageProviders: [
      {
        id: ACME_IDS.storageProvider,
        key: "acme-storage",
        displayName: "Acme storage",
        providerType: "s3",
        endpoint: null,
        region: "eu-west-1",
        bucket: "acme-oao",
        prefix: "oao",
        forcePathStyle: false,
        default: true,
        credentialFingerprint: "abcdef012345",
      },
    ],
    mcpServers: [],
    mcpCredentials: [],
    mcpCredentialPolicies: [],
    projects: [
      {
        slug: "acme-support",
        name: "Acme support",
        modelPresets: [
          {
            id: ACME_IDS.preset,
            key: "acme-sonnet-v1",
            displayName: "Acme Sonnet",
            providerId: ACME_IDS.modelProvider,
            model: "anthropic/claude-sonnet-4.6",
            routing: {},
            settings: null,
            archived: false,
          },
        ],
        skills: [],
        mcpToolsets: [],
        agents: [
          {
            id: ACME_IDS.agent,
            key: "acme-helper",
            name: "Acme helper",
            description: null,
            archived: false,
            versions: [
              {
                id: ACME_IDS.agentVersion,
                version: 1,
                publishedAt: "2026-09-30T10:00:00.000Z",
                config: {
                  systemPrompt: "Help Acme customers.",
                  modelPreset: "acme-sonnet-v1",
                  tools: [],
                  sandbox: {
                    enabled: false,
                    provider: "local-fake",
                    network: "none",
                    capabilities: [],
                  },
                  limits: { maxTurns: 8, timeoutMs: 60_000 },
                },
              },
            ],
          },
        ],
        eventWebhooks: [
          {
            id: ACME_IDS.webhook,
            displayName: "Acme receiver",
            endpointUrl: "https://hooks.acme.example/oao",
            enabled: true,
            disabledReason: null,
            eventKinds: null,
            includeMessageContent: false,
            credentialFingerprint: "fedcba987654",
          },
        ],
      },
    ],
  };
}

function backupFile(
  value: unknown,
  name = "acme-2026-10-01-083000.oao-backup.json",
): File {
  return new File([JSON.stringify(value)], name, { type: "application/json" });
}

function renderConsole(
  path: string,
  api = new DemoConsoleApi({ eventDelayMs: 60_000 }),
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
  return {
    api,
    queryClient,
    ...render(
      <MemoryRouter initialEntries={[path]}>
        <ConsoleApp api={api} queryClient={queryClient} />
      </MemoryRouter>,
    ),
  };
}

async function renderIapMembers(
  role: "owner" | "admin",
  { isIapDefaultProject = false } = {},
) {
  const api = new DemoConsoleApi({ eventDelayMs: 60_000 });
  const settings = await api.getSettings();
  vi.spyOn(api, "getSettings").mockResolvedValue({
    ...settings,
    authProvider: "iap",
    canManageIapMembers: true,
    canGrantIapOwner: role === "owner",
    isIapDefaultProject,
    members: settings.members.map((member) => ({
      ...member,
      organizationRole: member.current ? role : "member",
    })),
  });

  renderConsole(`${DEMO_PROJECT}/members`, api);
  // The first jsdom render can exceed Testing Library's 1s default in CI.
  await screen.findByRole(
    "columnheader",
    { name: "Organization role" },
    { timeout: 5_000 },
  );
  return api;
}

describe("management console", () => {
  it.each(["owner", "admin"] as const)(
    "lets an IAP organization %s grant only the allowed roles through Members",
    async (role) => {
      const user = userEvent.setup();
      const api = await renderIapMembers(role);
      const add = vi.spyOn(api, "addMember").mockResolvedValue();
      const update = vi.spyOn(api, "updateMemberRole").mockResolvedValue();
      const removeFromProject = vi
        .spyOn(api, "removeMemberFromProject")
        .mockResolvedValue();

      await user.click(screen.getByRole("button", { name: "Add member" }));
      const addDialog = within(
        screen.getByRole("dialog", { name: "Add project member" }),
      );
      await user.type(
        addDialog.getByLabelText("User email"),
        "new.user@example.test",
      );
      await user.click(addDialog.getByRole("button", { name: "Add member" }));
      await waitFor(() =>
        expect(add).toHaveBeenCalledWith({ email: "new.user@example.test" }),
      );
      const select = screen.getByLabelText("Role for Review Operator");
      expect(
        within(select).queryByRole("option", { name: "Owner" }) !== null,
      ).toBe(role === "owner");
      await user.selectOptions(select, role);
      await waitFor(() =>
        expect(update).toHaveBeenCalledWith(
          "34343434-3434-4343-8343-343434343434",
          role,
        ),
      );
      const reviewRow = screen.getByRole("row", { name: /Review Operator/u });
      await user.click(
        within(reviewRow).getByRole("button", { name: "Remove from project" }),
      );
      const removeDialog = within(
        screen.getByRole("dialog", { name: "Remove Review Operator" }),
      );
      await user.click(
        removeDialog.getByRole("button", { name: "Remove from project" }),
      );
      await waitFor(() =>
        expect(removeFromProject).toHaveBeenCalledWith(
          "34343434-3434-4343-8343-343434343434",
        ),
      );
      expect(screen.getByLabelText("Role for Demo Operator")).toBeDisabled();
    },
  );

  it("explains why project access cannot be removed from the IAP default project", async () => {
    await renderIapMembers("owner", { isIapDefaultProject: true });
    const reviewRow = screen.getByRole("row", { name: /Review Operator/u });
    expect(
      within(reviewRow).queryByRole("button", { name: "Remove from project" }),
    ).not.toBeInTheDocument();
    expect(
      within(reviewRow).getByText("Default project access required"),
    ).toBeInTheDocument();
    expect(
      within(reviewRow).getByRole("button", {
        name: "Remove organization access",
      }),
    ).toBeInTheDocument();
  });

  it("shows WorkOS display metadata and provides logout", async () => {
    const user = userEvent.setup();
    const api = new DemoConsoleApi({ eventDelayMs: 60_000 });
    vi.spyOn(api, "getContext").mockResolvedValue({
      organization: { id: "org-1", name: "OAO" },
      project: { id: "project-1", name: "Managed agents" },
      currentPrincipal: {
        id: "principal-1",
        kind: "human",
        subject: "development-user",
        displayName: "Ben Selleslagh",
        role: "All scopes",
        scopes: ["*"],
      },
      organizations: [{ id: "org-1", name: "OAO" }],
      projects: [{ id: "project-1", name: "Managed agents" }],
      authProvider: "workos",
    });
    const logout = vi.spyOn(api, "logout").mockResolvedValue();

    renderConsole("/agents", api);
    expect(await screen.findByText("Ben Selleslagh")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Log out" }));
    expect(logout).toHaveBeenCalledTimes(1);
  });

  it("downloads the organization configuration as a backup file", async () => {
    const user = userEvent.setup();
    const blobs: Blob[] = [];
    const names: string[] = [];
    const originalCreate = URL.createObjectURL;
    const originalRevoke = URL.revokeObjectURL;
    const originalClick = HTMLAnchorElement.prototype.click;
    URL.createObjectURL = (blob: Blob) => {
      blobs.push(blob);
      return "blob:configuration-backup";
    };
    URL.revokeObjectURL = () => undefined;
    HTMLAnchorElement.prototype.click = function (this: HTMLAnchorElement) {
      names.push(this.download);
    };
    try {
      const { api } = renderConsole("/organization");
      await screen.findByRole("heading", { name: "Backup and restore" });
      expect(
        screen.getByRole("heading", { name: "Organization" }),
      ).toBeInTheDocument();
      expect(
        screen.getByText("Example operations", { selector: "dd" }),
      ).toBeInTheDocument();
      expect(
        screen.getByRole("combobox", { name: "Organization" }),
      ).toHaveDisplayValue("Example operations");
      expect(
        screen.getByText("11111111-1111-4111-8111-111111111111"),
      ).toBeInTheDocument();
      expect(
        screen.getByText(/It never contains credentials/u),
      ).toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: "Download backup" }));
      await waitFor(() => expect(names).toHaveLength(1));
      expect(names[0]).toMatch(
        /^example-operations-\d{4}-\d{2}-\d{2}-\d{6}\.oao-backup\.json$/u,
      );
      const backup = parseConfigurationBackup(
        JSON.parse(await readBlobText(blobs[0]!)),
      );
      expect(checkConfigurationBackupReferences(backup)).toEqual([]);
      expect(backup.organization).toEqual({
        slug: "example-operations",
        name: "Example operations",
      });
      expect(backup.projects.map((project) => project.slug)).toEqual([
        "managed-agents",
        "evaluation-lab",
      ]);
      expect(
        backup.projects[0]?.agents.map((agent) => agent.versions.length),
      ).toEqual([3, 1, 1]);
      expect(backup.projects[1]?.agents).toEqual([]);
      const providers = await api.listModelProviders();
      expect(backup.modelProviders).toHaveLength(4);
      expect(
        backup.modelProviders.map((provider) => provider.credentialFingerprint),
      ).toEqual(providers.map((provider) => provider.credentialFingerprint));
    } finally {
      URL.createObjectURL = originalCreate;
      URL.revokeObjectURL = originalRevoke;
      HTMLAnchorElement.prototype.click = originalClick;
    }
  });

  it("keeps restored history so the next backup restores too", async () => {
    const api = new DemoConsoleApi({ eventDelayMs: 60_000 });
    const id = (n: number) =>
      `a0a0a0a0-0000-4000-8000-0000000007${n.toString().padStart(2, "0")}`;
    const hash = (character: string) => character.repeat(64);
    const tool = {
      name: "lookup",
      title: null,
      description: "Look up a trace.",
      inputSchema: { type: "object" },
      outputSchema: null,
      schemaHash: hash("a"),
    };
    const server = {
      endpointUrl: "https://mcp.acme.test/mcp",
      transport: "streamable_http" as const,
      status: "active" as const,
      tools: [tool],
    };
    const policy = {
      credentialId: id(4),
      exactOrigin: "https://mcp.acme.test",
      pathPrefix: "/",
      timeoutMs: 10_000,
      maximumResponseBytes: 65_536,
      forwardCallContext: false,
      status: "active" as const,
    };
    const backup = parseConfigurationBackup(acmeBackup());
    backup.mcpServers = [
      {
        id: id(1),
        key: "acme-traces",
        displayName: "Acme traces",
        versions: [
          { ...server, id: id(2), version: 1, contentHash: hash("b") },
          { ...server, id: id(3), version: 2, contentHash: hash("c") },
        ],
      },
    ];
    backup.mcpCredentials = [
      {
        id: id(4),
        key: "acme-token",
        displayName: "Acme token",
        kind: "static_bearer",
        headerName: null,
        destination: { origin: "https://mcp.acme.test", pathPrefix: "/" },
        oauth: null,
        status: "active",
        credentialFingerprint: null,
      },
    ];
    backup.mcpCredentialPolicies = [
      {
        id: id(5),
        key: "acme-egress",
        displayName: "Acme egress",
        versions: [
          { ...policy, id: id(6), version: 1, contentHash: hash("d") },
          { ...policy, id: id(7), version: 2, contentHash: hash("e") },
        ],
      },
    ];
    // An archived connection still pinned by an archived preset.
    backup.modelProviders.push({
      id: id(10),
      key: "openrouter-acme",
      displayName: "Acme OpenRouter (retired)",
      providerType: "openrouter",
      archived: true,
      credentialFingerprint: null,
    });
    const project = backup.projects[0]!;
    project.modelPresets.push({
      ...project.modelPresets[0]!,
      id: id(11),
      key: "acme-retired-v1",
      providerId: id(10),
      archived: true,
    });
    // The toolset and the agent both use the older versions.
    project.mcpToolsets = [
      {
        id: id(8),
        key: "acme-tools",
        displayName: "Acme tools",
        versions: [
          {
            id: id(9),
            version: 1,
            serverVersionId: id(2),
            status: "active",
            contentHash: hash("f"),
            tools: [{ remoteToolName: "lookup", approval: "always" }],
          },
        ],
      },
    ];
    const agentVersion = project.agents[0]!.versions[0]!;
    agentVersion.config = {
      ...agentVersion.config,
      mcpBindings: [
        {
          toolsetVersionId: id(9),
          credentialPolicyVersionId: id(6),
          namespace: "traces",
        },
      ],
    };
    const plan = await api.previewConfigurationRestore(backup);
    expect(plan.ready).toBe(true);
    const keys = (kind: string) =>
      Object.fromEntries(
        plan.requiredCredentials
          .filter((entry) => entry.kind === kind)
          .map((entry) => [entry.id, "restored-key-123456"]),
      );
    await api.restoreConfiguration({
      backup,
      credentials: {
        modelProviders: keys("model_provider"),
        mcpCredentials: keys("mcp_credential"),
        eventWebhooks: Object.fromEntries(
          plan.requiredCredentials
            .filter((entry) => entry.kind === "event_webhook")
            .map((entry) => [entry.id, ACME_SIGNING_SECRET]),
        ),
        storageProviders: Object.fromEntries(
          plan.requiredCredentials
            .filter((entry) => entry.kind === "storage_provider")
            .map((entry) => [
              entry.id,
              {
                accessKeyId: "AKIAACME",
                secretAccessKey: "acme-secret-access-key",
              },
            ]),
        ),
      },
    });

    const next = await api.downloadConfigurationBackup();
    expect(checkConfigurationBackupReferences(next)).toEqual([]);
    expect(
      next.mcpServers
        .find((entry) => entry.key === "acme-traces")
        ?.versions.map((version) => version.version),
    ).toEqual([1, 2]);
    expect(
      next.mcpCredentialPolicies
        .find((entry) => entry.key === "acme-egress")
        ?.versions.map((version) => version.version),
    ).toEqual([1, 2]);
    expect(
      next.modelProviders.find((entry) => entry.id === id(10))?.archived,
    ).toBe(true);

    // Rediscovery adds a version, as the server does, instead of changing
    // the one the toolset uses.
    await api.discoverMcpServer(id(1));
    const rediscovered = await api.downloadConfigurationBackup();
    expect(checkConfigurationBackupReferences(rediscovered)).toEqual([]);
    const versions = rediscovered.mcpServers.find(
      (entry) => entry.key === "acme-traces",
    )?.versions;
    expect(versions?.map((version) => version.version)).toEqual([1, 2, 3]);
    expect(versions?.at(-1)?.tools.map((tool) => tool.name)).toEqual([
      "lookup_trace",
      "search_runs",
    ]);
  });

  it("explains why a file cannot be restored", async () => {
    const user = userEvent.setup();
    renderConsole("/organization");
    const input = await screen.findByLabelText("Backup file");
    await user.upload(
      input,
      new File(["not json"], "broken.json", { type: "application/json" }),
    );
    expect(
      await screen.findByText("The file is not valid JSON."),
    ).toBeInTheDocument();
    await user.upload(
      input,
      backupFile({ kind: "oao.skill", schemaVersion: 1 }, "skill.json"),
    );
    expect(
      await screen.findByText(/The file is not an OAO configuration backup/u),
    ).toBeInTheDocument();
    const invalid = acmeBackup();
    await user.upload(
      input,
      backupFile({
        ...invalid,
        projects: [{ ...invalid.projects[0]!, slug: "Acme Support" }],
      }),
    );
    expect(
      await screen.findByText(
        "The backup is not a valid OAO configuration backup at projects.0.slug: slug must use lowercase letters, digits, and hyphens, starting with a letter or digit",
      ),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("form", { name: "Restore plan" }),
    ).not.toBeInTheDocument();
  });

  it("explains that only organization owners and admins manage backups", async () => {
    const api = new DemoConsoleApi({ eventDelayMs: 60_000 });
    const settings = await api.getSettings();
    vi.spyOn(api, "getSettings").mockResolvedValue({
      ...settings,
      canManageConfiguration: false,
    });
    renderConsole("/organization", api);
    expect(
      await screen.findByText(
        /Only organization owners and admins can download or restore/u,
      ),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Download backup" }),
    ).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Backup file")).not.toBeInTheDocument();
  });

  it("creates and deletes projects", async () => {
    const user = userEvent.setup();
    renderConsole("/projects");
    await screen.findByRole("heading", { name: "Projects" });

    // The active project can never delete itself.
    const currentCard = screen.getByText("managed-agents").closest("article");
    if (!currentCard) throw new Error("Current project card was not rendered");
    expect(within(currentCard).getByText("current")).toBeInTheDocument();
    expect(
      within(currentCard).getByRole("button", { name: "Delete" }),
    ).toBeDisabled();

    await user.click(screen.getByRole("button", { name: "New project" }));
    const create = within(screen.getByRole("dialog", { name: "New project" }));
    await user.type(create.getByLabelText("Project name"), "Research Sandbox");
    expect(create.getByLabelText("Project slug")).toHaveValue(
      "research-sandbox",
    );
    await user.click(create.getByRole("button", { name: "Create project" }));
    expect(await screen.findByText("research-sandbox")).toBeInTheDocument();

    const createdCard = screen.getByText("research-sandbox").closest("article");
    if (!createdCard) throw new Error("Created project card was not rendered");
    await user.click(
      within(createdCard).getByRole("button", { name: "Delete" }),
    );
    const remove = within(
      screen.getByRole("dialog", { name: "Delete Research Sandbox" }),
    );
    await user.click(remove.getByRole("button", { name: "Delete project" }));
    await waitFor(() =>
      expect(screen.queryByText("research-sandbox")).not.toBeInTheDocument(),
    );
  });

  it("opens another project and switches the active context", async () => {
    const user = userEvent.setup();
    renderConsole("/projects");
    expect(await screen.findByText("evaluation-lab")).toBeInTheDocument();

    const otherCard = screen.getByText("evaluation-lab").closest("article");
    if (!otherCard) throw new Error("Project card was not rendered");
    await user.click(within(otherCard).getByRole("button", { name: "Open" }));

    // Switching lands on the agents page with the new project active.
    expect(
      await screen.findByRole("heading", { name: "Agents" }),
    ).toBeInTheDocument();
    const projectSelect = screen.getByRole("combobox", { name: "Project" });
    await waitFor(() =>
      expect(
        within(projectSelect).getByRole("option", {
          name: "Evaluation lab",
          selected: true,
        }),
      ).toBeInTheDocument(),
    );
  });

  it("adds, changes, and removes project members", async () => {
    const user = userEvent.setup();
    const { api } = renderConsole("/members");
    const addMember = vi.spyOn(api, "addMember");
    expect(
      await screen.findByLabelText("Role for Demo Operator"),
    ).toBeDisabled();

    await user.click(screen.getByRole("button", { name: "Add member" }));
    const add = within(
      screen.getByRole("dialog", { name: "Add project member" }),
    );
    const scopeCheckboxes = add.getAllByRole("checkbox");
    expect(scopeCheckboxes).toHaveLength(AUTHORIZATION_SCOPE_CATALOG.length);
    for (const [index, [scope]] of AUTHORIZATION_SCOPE_CATALOG.entries()) {
      const checkbox = scopeCheckboxes[index]!;
      expect(checkbox).toHaveAccessibleName(new RegExp(`^${scope}\\b`, "u"));
      if (!(checkbox as HTMLInputElement).checked) fireEvent.click(checkbox);
    }
    await user.type(
      add.getByLabelText("Principal subject"),
      "new.reviewer@example.test",
    );
    await user.selectOptions(add.getByLabelText("Project role"), "viewer");
    await user.click(add.getByRole("button", { name: "Add member" }));

    expect(addMember).toHaveBeenCalledWith({
      subject: "new.reviewer@example.test",
      role: "viewer",
      scopes: expect.arrayContaining(
        AUTHORIZATION_SCOPE_CATALOG.map(([scope]) => scope),
      ),
    });
    const explicitInput = addMember.mock.calls[0]?.[0];
    expect(explicitInput && "scopes" in explicitInput).toBe(true);
    if (!explicitInput || !("scopes" in explicitInput))
      throw new Error("Explicit member input was not submitted");
    expect(explicitInput.scopes).toHaveLength(
      AUTHORIZATION_SCOPE_CATALOG.length,
    );
    const memberName = await screen.findByText("new reviewer");
    const row = memberName.closest("tr");
    expect(row).not.toBeNull();
    if (!row) throw new Error("New member row was not rendered");
    await user.selectOptions(
      within(row).getByRole("combobox", { name: "Role for new reviewer" }),
      "member",
    );
    await waitFor(() =>
      expect(
        within(row).getByRole("combobox", { name: "Role for new reviewer" }),
      ).toHaveValue("member"),
    );

    await user.click(within(row).getByRole("button", { name: "Remove" }));
    const remove = within(
      screen.getByRole("dialog", { name: "Remove new reviewer" }),
    );
    await user.click(
      remove.getByRole("button", { name: "Remove from project" }),
    );
    await waitFor(() =>
      expect(screen.queryByText("new reviewer")).not.toBeInTheDocument(),
    );
  });

  it("lists agents and applies search filters", async () => {
    const user = userEvent.setup();
    renderConsole("/agents");
    expect(
      await screen.findByRole("heading", { name: "Agents" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /appearance/i }),
    ).not.toBeInTheDocument();
    expect(document.documentElement.dataset.theme).toBeUndefined();
    expect(await screen.findByText("Support operator")).toBeInTheDocument();
    expect(await screen.findByText("Demo Operator")).toBeInTheDocument();
    expect(screen.getByText("owner")).toBeInTheDocument();
    await user.type(
      screen.getByRole("searchbox", { name: "Search agents" }),
      "not-a-real-agent",
    );
    expect(
      await screen.findByRole("heading", { name: "No matching agents" }),
    ).toBeInTheDocument();
  });

  it("deletes an agent from the list after confirmation", async () => {
    const user = userEvent.setup();
    const api = new DemoConsoleApi({ eventDelayMs: 60_000 });
    renderConsole("/agents", api);
    expect(await screen.findByText("Order triage")).toBeInTheDocument();
    await user.click(
      screen.getByRole("button", { name: "Delete agent Order triage" }),
    );
    const dialog = screen.getByRole("dialog", {
      name: "Delete “Order triage”?",
    });
    expect(
      within(dialog).getByText(/Existing sessions keep their transcripts/u),
    ).toBeInTheDocument();
    await user.click(
      within(dialog).getByRole("button", { name: "Delete agent" }),
    );
    await waitFor(() =>
      expect(screen.queryByText("Order triage")).not.toBeInTheDocument(),
    );
    expect(screen.getByText("Support operator")).toBeInTheDocument();
    await expect(
      api.getAgent("cccccccc-cccc-4ccc-8ccc-cccccccccccc"),
    ).rejects.toThrow("Agent not found");
  });

  it("deletes an agent from its detail page and returns to the list", async () => {
    const user = userEvent.setup();
    const api = new DemoConsoleApi({ eventDelayMs: 60_000 });
    renderConsole("/agents/cccccccc-cccc-4ccc-8ccc-cccccccccccc", api);
    await screen.findByRole("heading", { name: "Order triage" });
    // Cancelling leaves the agent untouched.
    await user.click(screen.getByRole("button", { name: "Delete agent" }));
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(
      screen.queryByRole("dialog", { name: "Delete “Order triage”?" }),
    ).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Delete agent" }));
    await user.click(
      within(
        screen.getByRole("dialog", { name: "Delete “Order triage”?" }),
      ).getByRole("button", { name: "Delete agent" }),
    );
    expect(
      await screen.findByRole("heading", { name: "Agents" }),
    ).toBeInTheDocument();
    expect(screen.queryByText("Order triage")).not.toBeInTheDocument();
  });

  it("submits the model preset, skill version, and sandbox settings for a new agent", async () => {
    const user = userEvent.setup();
    const api = new DemoConsoleApi({ eventDelayMs: 60_000 });
    const preset = await api.createModelPreset({
      key: "gpt-5-1-v1",
      displayName: "GPT-5.1",
      providerId: (await api.listModelProviders()).find(
        (provider) => provider.key === "openrouter-primary",
      )!.id,
      model: "openrouter/openai/gpt-5.1",
      routing: {},
    });
    const createAgent = vi.spyOn(api, "createAgent");
    const getAgent = vi.spyOn(api, "getAgent");
    renderConsole("/agents", api);
    await user.click(
      await screen.findByRole("button", { name: "Create agent" }),
    );
    const dialog = within(screen.getByRole("dialog", { name: "Create agent" }));
    await user.type(dialog.getByLabelText("Name"), "Hosted reviewer");
    await user.click(
      dialog.getByRole("checkbox", { name: /Shipment Intake · v1/u }),
    );
    const picker = dialog.getByRole("combobox", {
      name: /^Approved model preset/u,
    });
    await user.type(picker, "gpt");
    await user.click(await dialog.findByRole("option", { name: /GPT-5\.1/u }));
    expect(await dialog.findByText(preset.model)).toBeInTheDocument();
    await user.click(dialog.getByRole("checkbox", { name: "Enable sandbox" }));
    await user.selectOptions(
      dialog.getByLabelText("Sandbox provider"),
      "daytona-primary",
    );
    await dialog.findByRole("option", { name: /daytona-small/u });
    await user.selectOptions(
      dialog.getByLabelText("Daytona snapshot"),
      "77777777-7777-4777-8777-777777777777",
    );
    await user.selectOptions(
      dialog.getByLabelText("Network policy"),
      "restricted",
    );
    await user.click(dialog.getByRole("button", { name: "Create agent" }));
    await waitFor(() => expect(createAgent).toHaveBeenCalledOnce());
    expect(createAgent.mock.calls[0]?.[0]).toMatchObject({
      name: "Hosted reviewer",
      initialConfig: {
        modelPreset: preset.key,
        skillVersionIds: ["44444444-4444-4444-8444-444444444445"],
        sandbox: {
          enabled: true,
          provider: "daytona-primary",
          snapshotId: "77777777-7777-4777-8777-777777777777",
          network: "restricted",
          capabilities: ["filesystem_read", "filesystem_write", "shell"],
        },
      },
    });
    const created = await createAgent.mock.results[0]!.value;
    await waitFor(() => expect(getAgent).toHaveBeenCalledWith(created.id));
  });

  it("only requires a sandbox provider when sandboxing is enabled", async () => {
    const user = userEvent.setup();
    const api = new DemoConsoleApi({ eventDelayMs: 60_000 });
    vi.spyOn(api, "listSandboxProviders").mockResolvedValue({
      data: [],
      credentialEncryptionConfigured: true,
    });
    const createAgent = vi.spyOn(api, "createAgent");
    renderConsole("/agents", api);
    await user.click(
      await screen.findByRole("button", { name: "Create agent" }),
    );
    const dialog = within(screen.getByRole("dialog", { name: "Create agent" }));
    await user.type(dialog.getByLabelText("Name"), "Without sandbox");

    const createButton = dialog.getByRole("button", { name: "Create agent" });
    await waitFor(() => expect(createButton).toBeEnabled());
    await user.click(dialog.getByRole("checkbox", { name: "Enable sandbox" }));
    expect(createButton).toBeDisabled();
    await user.click(dialog.getByRole("checkbox", { name: "Enable sandbox" }));
    expect(createButton).toBeEnabled();
    await user.click(createButton);

    await waitFor(() => expect(createAgent).toHaveBeenCalledOnce());
    expect(createAgent.mock.calls[0]?.[0].initialConfig.sandbox).toEqual({
      enabled: false,
      provider: "not-configured",
      network: "none",
      capabilities: ["filesystem_read", "filesystem_write", "shell"],
    });
  });

  it("disables a Skill, hides it from the agent picker, and enables it again", async () => {
    const user = userEvent.setup();
    const api = new DemoConsoleApi({ eventDelayMs: 60_000 });
    renderConsole("/skills/44444444-4444-4444-8444-444444444446", api);
    await screen.findByRole("heading", { name: "Carrier Codes" });
    await user.click(screen.getByRole("button", { name: "Disable Skill" }));
    const dialog = screen.getByRole("dialog", {
      name: "Disable “Carrier Codes”?",
    });
    expect(
      within(dialog).getByText(
        /enabling the Skill again restores it for new publications/u,
      ),
    ).toBeInTheDocument();
    await user.click(
      within(dialog).getByRole("button", { name: "Disable Skill" }),
    );
    expect(
      await screen.findByRole("button", { name: "Enable Skill" }),
    ).toBeInTheDocument();
    expect(screen.getAllByText("disabled").length).toBeGreaterThan(0);
    const listed = await api.listSkills({});
    expect(
      listed.data.find((skill) => skill.key === "carrier-codes")?.disabledAt,
    ).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Enable Skill" }));
    expect(
      await screen.findByRole("button", { name: "Disable Skill" }),
    ).toBeInTheDocument();
    expect(
      (await api.getSkill("44444444-4444-4444-8444-444444444446")).disabledAt,
    ).toBeNull();
  });

  it("disables, enables, and removes Skills from the list view", async () => {
    const user = userEvent.setup();
    const api = new DemoConsoleApi({ eventDelayMs: 60_000 });
    renderConsole("/skills", api);
    expect(await screen.findByText("Carrier Codes")).toBeInTheDocument();
    await user.click(
      screen.getByRole("button", { name: "Disable Skill Carrier Codes" }),
    );
    await user.click(
      within(
        screen.getByRole("dialog", { name: "Disable “Carrier Codes”?" }),
      ).getByRole("button", { name: "Disable Skill" }),
    );
    expect(
      await screen.findByRole("button", { name: "Enable Skill Carrier Codes" }),
    ).toBeInTheDocument();
    expect(screen.getByText("disabled")).toBeInTheDocument();
    await user.click(
      screen.getByRole("button", { name: "Enable Skill Carrier Codes" }),
    );
    expect(
      await screen.findByRole("button", {
        name: "Disable Skill Carrier Codes",
      }),
    ).toBeInTheDocument();
    expect(screen.queryByText("disabled")).not.toBeInTheDocument();
    await user.click(
      screen.getByRole("button", { name: "Remove Skill Carrier Codes" }),
    );
    await user.click(
      within(
        screen.getByRole("dialog", { name: "Remove “Carrier Codes”?" }),
      ).getByRole("button", { name: "Remove Skill" }),
    );
    await waitFor(() =>
      expect(screen.queryByText("Carrier Codes")).not.toBeInTheDocument(),
    );
    expect(screen.getByText("Shipment Intake")).toBeInTheDocument();
  });

  it("removes a Skill from its detail page and returns to the list", async () => {
    const user = userEvent.setup();
    const api = new DemoConsoleApi({ eventDelayMs: 60_000 });
    renderConsole("/skills/44444444-4444-4444-8444-444444444446", api);
    await screen.findByRole("heading", { name: "Carrier Codes" });
    await user.click(screen.getByRole("button", { name: "Remove Skill" }));
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(
      screen.queryByRole("dialog", { name: "Remove “Carrier Codes”?" }),
    ).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Remove Skill" }));
    const dialog = screen.getByRole("dialog", {
      name: "Remove “Carrier Codes”?",
    });
    expect(
      within(dialog).getByText(/the key becomes free for a new Skill/u),
    ).toBeInTheDocument();
    await user.click(
      within(dialog).getByRole("button", { name: "Remove Skill" }),
    );
    expect(
      await screen.findByRole("heading", { name: "Skills" }),
    ).toBeInTheDocument();
    expect(await screen.findByText("Shipment Intake")).toBeInTheDocument();
    expect(screen.queryByText("Carrier Codes")).not.toBeInTheDocument();
    await expect(
      api.getSkill("44444444-4444-4444-8444-444444444446"),
    ).rejects.toThrow("Skill not found");
  });

  it("downloads a Skill version as a portable bundle", async () => {
    const user = userEvent.setup();
    const blobs: Blob[] = [];
    const clicks: string[] = [];
    const originalCreate = URL.createObjectURL;
    const originalRevoke = URL.revokeObjectURL;
    const originalClick = HTMLAnchorElement.prototype.click;
    URL.createObjectURL = (blob: Blob) => {
      blobs.push(blob);
      return "blob:skill-bundle";
    };
    URL.revokeObjectURL = () => undefined;
    HTMLAnchorElement.prototype.click = function (this: HTMLAnchorElement) {
      clicks.push(this.download);
    };
    try {
      renderConsole("/skills/44444444-4444-4444-8444-444444444444");
      await screen.findByRole("heading", { name: "Shipment Intake" });
      await user.click(screen.getAllByRole("button", { name: "Download" })[0]!);
      await waitFor(() => expect(clicks).toHaveLength(1));
      expect(clicks[0]).toMatch(/^shipment-intake-v\d+\.skill\.json$/u);
      const text = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.addEventListener("load", () =>
          resolve(String(reader.result ?? "")),
        );
        reader.addEventListener("error", () => reject(reader.error));
        reader.readAsText(blobs[0]!);
      });
      const bundle = JSON.parse(text) as {
        kind: string;
        schemaVersion: number;
        skill: { displayName: string; instructions: string };
        files: readonly { path: string }[];
      };
      expect(bundle.kind).toBe("oao.skill");
      expect(bundle.schemaVersion).toBe(1);
      expect(bundle.skill.displayName).toBe("Shipment Intake");
      expect(bundle.skill.instructions.length).toBeGreaterThan(0);
      expect(Array.isArray(bundle.files)).toBe(true);
    } finally {
      URL.createObjectURL = originalCreate;
      URL.revokeObjectURL = originalRevoke;
      HTMLAnchorElement.prototype.click = originalClick;
    }
  });

  it("uploads a Skill bundle into a reviewable draft", async () => {
    const user = userEvent.setup();
    const api = new DemoConsoleApi({ eventDelayMs: 60_000 });
    renderConsole("/skills", api);
    await screen.findByRole("heading", { name: "Skills" });
    const bundle = {
      schemaVersion: 1,
      kind: "oao.skill",
      skill: {
        key: "imported-intake",
        displayName: "Imported Intake",
        name: "imported-intake",
        description: "Imported from another project.",
        instructions: "# Imported\n\nFollow the imported steps.",
      },
      files: [
        {
          path: "references/checklist.md",
          contentType: "text/markdown",
          dataBase64: btoa("# Checklist\n\n- one"),
        },
      ],
    };
    await user.upload(
      screen.getByLabelText("Upload Skill file"),
      new File([JSON.stringify(bundle)], "imported-intake-v1.skill.json", {
        type: "application/json",
      }),
    );
    const dialog = within(
      await screen.findByRole("dialog", { name: "Create Skill" }),
    );
    expect(dialog.getByDisplayValue("Imported Intake")).toBeInTheDocument();
    expect(
      dialog.getByDisplayValue("Imported from another project."),
    ).toBeInTheDocument();
    expect(
      dialog.getByRole("button", { name: "Files (1)" }),
    ).toBeInTheDocument();
    await user.click(dialog.getByRole("button", { name: "Next" }));
    await user.click(dialog.getByRole("button", { name: "Next" }));
    await user.click(dialog.getByRole("button", { name: "Publish Skill" }));
    expect(
      await screen.findByRole("heading", { name: "Imported Intake" }),
    ).toBeInTheDocument();
    const created = (await api.listSkills({})).data.find(
      (skill) => skill.name === "imported-intake",
    );
    expect(created?.fileCount).toBe(1);
  });

  it("rejects a file that is not a Skill bundle", async () => {
    const user = userEvent.setup();
    renderConsole("/skills");
    await screen.findByRole("heading", { name: "Skills" });
    await user.upload(
      screen.getByLabelText("Upload Skill file"),
      new File(["{}"], "notes.json", { type: "application/json" }),
    );
    expect(
      await screen.findByText(/not an OAO Skill bundle/u),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("dialog", { name: "Create Skill" }),
    ).not.toBeInTheDocument();
  });

  it("publishes a reusable Skill with nested Markdown resources", async () => {
    const user = userEvent.setup();
    const api = new DemoConsoleApi({ eventDelayMs: 60_000 });
    renderConsole("/skills", api);
    expect(
      await screen.findByRole("heading", { name: "Skills" }),
    ).toBeInTheDocument();
    // The explainer is a collapsed disclosure below the list.
    const explainer = screen.getByRole("button", { name: "How Skills work" });
    expect(explainer).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByText(/stays fixed for that session/u)).not.toBeVisible();
    await user.click(explainer);
    expect(screen.getByText(/stays fixed for that session/u)).toBeVisible();
    expect(screen.getByText(/\.flue\/packaged-skills\//u)).toBeVisible();
    await user.click(explainer);
    expect(await screen.findByText("Shipment Intake")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Create Skill" }));
    const dialog = within(
      await screen.findByRole("dialog", { name: "Create Skill" }),
    );
    await user.type(dialog.getByLabelText("Display name"), "Business Rules");
    expect(dialog.getByLabelText("Skill name")).toHaveValue("business-rules");
    await user.type(
      dialog.getByLabelText("Description"),
      "Apply the approved customer operating rules.",
    );
    await user.click(dialog.getByRole("button", { name: "Next" }));
    await user.type(
      dialog.getByLabelText("Instructions"),
      "Load the relevant customer reference only when a rule applies.",
    );
    await user.click(dialog.getByRole("button", { name: "Next" }));
    await user.click(dialog.getByRole("button", { name: "New folder" }));
    await user.type(dialog.getByLabelText("Folder name"), "references{Enter}");
    await waitFor(() =>
      expect(dialog.getAllByText("references").length).toBeGreaterThan(0),
    );
    await user.click(dialog.getByRole("button", { name: "New file" }));
    await user.type(dialog.getByLabelText("File name"), "rules.md{Enter}");
    const rules = await dialog.findByLabelText("Markdown content");
    await user.clear(rules);
    await user.type(rules, "# Approved rules");
    await user.click(dialog.getByRole("button", { name: "Save file" }));
    await user.click(dialog.getByRole("button", { name: "Back to files" }));
    await user.click(dialog.getByRole("button", { name: "New file" }));
    await user.type(
      dialog.getByLabelText("File name"),
      "examples/checklist.md{Enter}",
    );
    expect(
      await dialog.findByText("references/examples/checklist.md"),
    ).toBeInTheDocument();
    await user.click(dialog.getByRole("button", { name: "Back to files" }));
    await user.click(dialog.getByRole("button", { name: "Publish Skill" }));
    expect(
      await screen.findByRole("heading", { name: "Business Rules" }),
    ).toBeInTheDocument();
    expect(screen.getByText("Version 1")).toBeInTheDocument();
    const created = (await api.listSkills({})).data.find(
      (skill) => skill.name === "business-rules",
    );
    expect(created?.versionIds).toHaveLength(1);
    expect(created?.fileCount).toBe(2);
    await user.click(screen.getByRole("button", { name: "Deprecate" }));
    expect(await screen.findByText("deprecated")).toBeInTheDocument();
  });

  it("guides MCP setup from server details through an agent binding", async () => {
    const user = userEvent.setup();
    const api = new DemoConsoleApi({ eventDelayMs: 60_000 });
    renderConsole("/mcp", api);
    expect(
      await screen.findByRole("heading", { name: "MCP connections" }),
    ).toBeInTheDocument();
    await user.click(
      screen.getAllByRole("button", { name: "Add MCP server" })[0]!,
    );
    const dialog = within(
      await screen.findByRole("dialog", { name: "Add MCP server" }),
    );
    await user.type(
      dialog.getByLabelText("Display name"),
      "Trace observability",
    );
    expect(dialog.getByLabelText("Connection key")).toHaveValue(
      "trace-observability",
    );
    await user.type(
      dialog.getByLabelText("HTTPS MCP endpoint"),
      "https://mcp.example.test/rpc",
    );
    await user.click(dialog.getByRole("button", { name: "Next" }));
    await user.type(dialog.getByLabelText("Secret"), "fake-secret-value");
    await user.click(dialog.getByRole("button", { name: "Next" }));
    expect(
      dialog.getAllByText("https://mcp.example.test/rpc").length,
    ).toBeGreaterThan(0);
    await user.click(dialog.getByRole("button", { name: "Test and discover" }));
    const lookupTrace = await dialog.findByRole("checkbox", {
      name: /Look up trace/u,
    });
    // Toggling a tool more than once and changing its approval keeps the
    // wizard open.
    await user.click(lookupTrace);
    await user.click(lookupTrace);
    expect(lookupTrace).not.toBeChecked();
    await user.click(lookupTrace);
    expect(lookupTrace).toBeChecked();
    await user.selectOptions(
      dialog.getByLabelText("Approval for lookup_trace"),
      "never",
    );
    await user.selectOptions(
      dialog.getByLabelText("Approval for lookup_trace"),
      "always",
    );
    await user.click(dialog.getByRole("button", { name: "Next" }));
    await user.selectOptions(
      dialog.getByLabelText("Attach to agent"),
      "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    );
    expect(dialog.getByLabelText("Tool namespace")).toHaveValue(
      "trace_observability",
    );
    await user.click(dialog.getByRole("button", { name: "Finish setup" }));
    await waitFor(() =>
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
    );
    expect(
      await screen.findByRole("heading", { name: "Trace observability" }),
    ).toBeInTheDocument();
    const toolsets = await api.listMcpToolsets();
    expect(toolsets.data[0]?.tools.map((tool) => tool.remoteToolName)).toEqual([
      "lookup_trace",
    ]);
    const agent = await api.getAgent("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
    expect(agent.versions[0]?.config.mcpBindings).toEqual([
      expect.objectContaining({ namespace: "trace_observability" }),
    ]);
    expect((await api.listMcpCredentials()).data[0]?.destination).toEqual({
      origin: "https://mcp.example.test",
      pathPrefix: "/rpc",
    });

    // Everything about one connection opens from its card.
    await user.click(
      screen.getByRole("button", { name: "Manage Trace observability" }),
    );
    const details = within(
      await screen.findByRole("dialog", { name: "Trace observability" }),
    );
    expect(details.getByText("lookup_trace, search_runs")).toBeInTheDocument();

    // A connection an agent still uses cannot be removed.
    await user.click(details.getByRole("button", { name: "Remove" }));
    const removal = within(
      await screen.findByRole("dialog", {
        name: "Remove Trace observability",
      }),
    );
    expect(
      await removal.findByText(/These agents still use this connection/u),
    ).toBeInTheDocument();
    expect(
      removal.queryByRole("button", { name: "Remove connection" }),
    ).not.toBeInTheDocument();
    await user.click(removal.getByRole("button", { name: "Close" }));

    const reopened = within(
      await screen.findByRole("dialog", { name: "Trace observability" }),
    );
    await user.click(reopened.getByRole("button", { name: "Create toolset" }));
    const toolsetDialog = within(
      await screen.findByRole("dialog", { name: "Create MCP toolset" }),
    );
    await user.type(toolsetDialog.getByLabelText("Key"), "trace-read-only");
    await user.type(
      toolsetDialog.getByLabelText("Display name"),
      "Trace read only",
    );
    await user.selectOptions(
      toolsetDialog.getByLabelText("Approval policy"),
      "never",
    );
    await user.click(
      toolsetDialog.getByRole("checkbox", { name: /Look up trace/u }),
    );
    await user.click(toolsetDialog.getByRole("button", { name: "Save" }));
    const withToolset = within(
      await screen.findByRole("dialog", { name: "Trace observability" }),
    );
    expect(await withToolset.findByText("Trace read only")).toBeInTheDocument();
    const manualToolset = (await api.listMcpToolsets()).data.find(
      (toolset) => toolset.key === "trace-read-only",
    );
    expect(manualToolset?.tools).toEqual([
      expect.objectContaining({
        remoteToolName: "lookup_trace",
        approval: "never",
      }),
    ]);

    // A replacement credential can be added from the connection itself,
    // pinned to its endpoint.
    await user.click(
      withToolset.getByRole("button", { name: "Add credential" }),
    );
    const credentialDialog = within(
      await screen.findByRole("dialog", { name: "Add MCP credential" }),
    );
    await user.type(credentialDialog.getByLabelText("Key"), "trace-backup");
    await user.type(
      credentialDialog.getByLabelText("Display name"),
      "Trace backup",
    );
    await user.type(
      credentialDialog.getByLabelText("Secret"),
      "backup-secret-value",
    );
    await user.click(credentialDialog.getByRole("button", { name: "Save" }));
    const withCredential = within(
      await screen.findByRole("dialog", { name: "Trace observability" }),
    );
    const backup = (await api.listMcpCredentials()).data.find(
      (credential) => credential.key === "trace-backup",
    );
    expect(backup?.destination).toEqual({
      origin: "https://mcp.example.test",
      pathPrefix: "/rpc",
    });

    // A policy can never point the pinned credential at another server.
    await user.click(
      withCredential.getByRole("button", { name: "Add policy" }),
    );
    const policyDialog = within(
      await screen.findByRole("dialog", { name: "Add credential policy" }),
    );
    expect(policyDialog.getByLabelText("Exact HTTPS origin")).toHaveValue(
      "https://mcp.example.test",
    );
    await user.type(policyDialog.getByLabelText("Key"), "trace-elsewhere");
    await user.type(policyDialog.getByLabelText("Display name"), "Elsewhere");
    await user.clear(policyDialog.getByLabelText("Exact HTTPS origin"));
    await user.type(
      policyDialog.getByLabelText("Exact HTTPS origin"),
      "https://attacker.example.test",
    );
    await user.click(policyDialog.getByRole("button", { name: "Save" }));
    expect(
      await policyDialog.findByText(/path prefix must lie inside/u),
    ).toBeInTheDocument();
  });

  it("sets up an MCP server with OAuth client credentials after confirming discovery", async () => {
    const user = userEvent.setup();
    const api = new DemoConsoleApi({ eventDelayMs: 60_000 });
    renderConsole("/mcp", api);
    await user.click(
      (await screen.findAllByRole("button", { name: "Add MCP server" }))[0]!,
    );
    const dialog = within(
      await screen.findByRole("dialog", { name: "Add MCP server" }),
    );
    await user.type(dialog.getByLabelText("Display name"), "Order extraction");
    await user.type(
      dialog.getByLabelText("HTTPS MCP endpoint"),
      "https://app.example.test/api/integrations/oao/extraction/mcp",
    );
    await user.click(dialog.getByRole("button", { name: "Next" }));
    await user.selectOptions(
      dialog.getByLabelText("Authentication type"),
      "oauth_client_credentials",
    );
    // Nothing can be saved before the authorization server is confirmed.
    await user.type(
      dialog.getByLabelText("Client secret"),
      "demo-client-secret",
    );
    expect(dialog.getByRole("button", { name: "Next" })).toBeDisabled();
    await user.click(
      dialog.getByRole("button", { name: "Discover authorization" }),
    );
    expect(
      await dialog.findByText(
        "https://app.example.test/.well-known/oauth-protected-resource/api/integrations/oao/extraction/mcp",
      ),
    ).toBeInTheDocument();
    expect(dialog.getByLabelText("Authorization server")).toHaveValue(
      "https://auth.example.com",
    );
    expect(
      dialog.getByText("https://auth.example.com/oauth2/token"),
    ).toBeInTheDocument();
    expect(dialog.getByLabelText("Scope")).toHaveValue("mcp:tools");
    expect(dialog.getByLabelText("Client authentication")).toHaveValue(
      "client_secret_post",
    );
    // Changing the endpoint drops the discovery made for the old one.
    await user.click(dialog.getByRole("button", { name: "Back" }));
    await user.clear(dialog.getByLabelText("HTTPS MCP endpoint"));
    await user.type(
      dialog.getByLabelText("HTTPS MCP endpoint"),
      "https://app.example.test/api/integrations/oao/extraction/mcp-v2",
    );
    await user.click(dialog.getByRole("button", { name: "Next" }));
    expect(
      dialog.getByRole("button", { name: "Discover authorization" }),
    ).toBeInTheDocument();
    expect(dialog.queryByLabelText("Client ID")).not.toBeInTheDocument();
    await user.click(dialog.getByRole("button", { name: "Back" }));
    await user.clear(dialog.getByLabelText("HTTPS MCP endpoint"));
    await user.type(
      dialog.getByLabelText("HTTPS MCP endpoint"),
      "https://app.example.test/api/integrations/oao/extraction/mcp",
    );
    await user.click(dialog.getByRole("button", { name: "Next" }));
    // The discovery made for this endpoint applies again.
    await user.click(dialog.getByRole("button", { name: "Discover again" }));
    expect(await dialog.findByLabelText("Client ID")).toBeInTheDocument();
    await user.type(dialog.getByLabelText("Client ID"), "client_demo");
    await user.click(
      dialog.getByRole("checkbox", { name: /Forward call context/u }),
    );
    await user.click(dialog.getByRole("button", { name: "Next" }));
    expect(dialog.getByText("OAuth client credentials")).toBeInTheDocument();
    await user.click(dialog.getByRole("button", { name: "Test and discover" }));
    await user.click(
      await dialog.findByRole("checkbox", { name: /Look up trace/u }),
    );
    await user.click(dialog.getByRole("button", { name: "Next" }));
    await user.click(dialog.getByRole("button", { name: "Finish setup" }));
    await waitFor(() =>
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
    );
    expect(document.body.textContent).not.toContain("demo-client-secret");

    const credential = (await api.listMcpCredentials()).data[0]!;
    expect(credential.kind).toBe("oauth_client_credentials");
    expect(
      (await api.listMcpCredentialPolicies()).data[0]?.forwardCallContext,
    ).toBe(true);
    expect(credential.destination).toEqual({
      origin: "https://app.example.test",
      pathPrefix: "/api/integrations/oao/extraction/mcp",
    });
    expect(credential.oauth).toEqual({
      resource: "https://app.example.test/api/integrations/oao/extraction/mcp",
      resourceMetadataUrl:
        "https://app.example.test/.well-known/oauth-protected-resource/api/integrations/oao/extraction/mcp",
      issuer: "https://auth.example.com",
      tokenEndpoint: "https://auth.example.com/oauth2/token",
      clientId: "client_demo",
      tokenEndpointAuthMethod: "client_secret_post",
      scope: "mcp:tools",
      sendResource: true,
    });

    await user.click(
      screen.getByRole("button", { name: "Manage Order extraction" }),
    );
    const details = within(
      await screen.findByRole("dialog", { name: "Order extraction" }),
    );
    await user.click(
      details.getByRole("button", {
        name: "Test Order extraction credential",
      }),
    );
    expect(
      await screen.findByText("Token issued for 3600s with scope mcp:tools."),
    ).toBeInTheDocument();

    // No agent uses it, so it can be removed with its credential.
    await user.click(details.getByRole("button", { name: "Remove" }));
    const removal = within(
      await screen.findByRole("dialog", { name: "Remove Order extraction" }),
    );
    expect(
      await removal.findByRole("checkbox", {
        name: /Also revoke its credential and policy/u,
      }),
    ).toBeChecked();
    await user.click(
      removal.getByRole("button", { name: "Remove connection" }),
    );
    expect(
      await screen.findByText("Order extraction was removed."),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("heading", { name: "Order extraction" }),
    ).not.toBeInTheDocument();
    // A removed connection leaves every list.
    expect((await api.listMcpServers()).data).toEqual([]);
    expect((await api.listMcpCredentials()).data).toEqual([]);
    expect((await api.listMcpCredentialPolicies()).data).toEqual([]);
    expect((await api.listMcpToolsets()).data).toEqual([]);
  });

  it("adds a connection back after removing it but keeping its credential", async () => {
    const user = userEvent.setup();
    const api = new DemoConsoleApi({ eventDelayMs: 60_000 });
    renderConsole("/mcp", api);
    const addDocsSearch = async (secret: string) => {
      await user.click(
        (await screen.findAllByRole("button", { name: "Add MCP server" }))[0]!,
      );
      const dialog = within(
        await screen.findByRole("dialog", { name: "Add MCP server" }),
      );
      await user.type(dialog.getByLabelText("Display name"), "Docs search");
      await user.type(
        dialog.getByLabelText("HTTPS MCP endpoint"),
        "https://docs.example.test/mcp",
      );
      await user.click(dialog.getByRole("button", { name: "Next" }));
      await user.type(dialog.getByLabelText("Secret"), secret);
      await user.click(dialog.getByRole("button", { name: "Next" }));
      await user.click(
        dialog.getByRole("button", { name: "Test and discover" }),
      );
      await user.click(
        await dialog.findByRole("checkbox", { name: /Look up trace/u }),
      );
      await user.click(dialog.getByRole("button", { name: "Next" }));
      await user.click(dialog.getByRole("button", { name: "Finish setup" }));
      await waitFor(() =>
        expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
      );
    };
    await addDocsSearch("docs-secret-one");

    await user.click(
      screen.getByRole("button", { name: "Manage Docs search" }),
    );
    const details = within(
      await screen.findByRole("dialog", { name: "Docs search" }),
    );
    await user.click(details.getByRole("button", { name: "Remove" }));
    const removal = within(
      await screen.findByRole("dialog", { name: "Remove Docs search" }),
    );
    await user.click(
      await removal.findByRole("checkbox", {
        name: /Also revoke its credential and policy/u,
      }),
    );
    await user.click(
      removal.getByRole("button", { name: "Remove connection" }),
    );
    expect(
      await screen.findByText("Docs search was removed."),
    ).toBeInTheDocument();
    // The kept credential stays reachable.
    expect(
      await screen.findByRole("heading", {
        name: "Credentials not used by any connection",
      }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Revoke Docs search credential" }),
    ).toBeInTheDocument();

    // The same name works again; the kept credential's key is skipped.
    await addDocsSearch("docs-secret-two");
    expect(
      (await api.listMcpCredentials()).data.map((item) => item.key).sort(),
    ).toEqual(["docs-search-credential", "docs-search-credential-2"]);
    expect((await api.listMcpServers()).data.map((item) => item.key)).toEqual([
      "docs-search",
    ]);
    // Its kept policy covers the new connection again.
    expect(
      screen.queryByRole("heading", {
        name: "Credentials not used by any connection",
      }),
    ).not.toBeInTheDocument();
  });

  it("uploads multiple Markdown files into the selected package folder", async () => {
    const user = userEvent.setup();
    const api = new DemoConsoleApi({ eventDelayMs: 60_000 });
    renderConsole("/skills", api);
    await user.click(
      await screen.findByRole("button", { name: "Create Skill" }),
    );
    const dialog = within(
      await screen.findByRole("dialog", { name: "Create Skill" }),
    );
    await user.type(dialog.getByLabelText("Display name"), "Upload check");
    expect(dialog.getByLabelText("Skill name")).toHaveValue("upload-check");
    await user.type(
      dialog.getByLabelText("Description"),
      "Checks uploaded reference files.",
    );
    await user.click(dialog.getByRole("button", { name: "Next" }));
    await user.type(
      dialog.getByLabelText("Instructions"),
      "Read the relevant uploaded reference.",
    );
    await user.click(dialog.getByRole("button", { name: "Next" }));
    await user.click(dialog.getByRole("button", { name: "New folder" }));
    await user.type(
      dialog.getByLabelText("Folder name"),
      "references/imported{Enter}",
    );
    await waitFor(() =>
      expect(dialog.getByText("imported")).toBeInTheDocument(),
    );
    const upload = dialog.getByLabelText("Upload Markdown");
    await user.upload(upload, [
      new File(["# Alpha"], "alpha.md", { type: "text/markdown" }),
      new File(["# Beta"], "beta.md", { type: "text/markdown" }),
    ]);
    expect(await dialog.findByText("alpha.md")).toBeInTheDocument();
    expect(await dialog.findByText("beta.md")).toBeInTheDocument();
    await user.click(dialog.getByRole("button", { name: "Publish Skill" }));
    expect(
      await screen.findByRole("heading", { name: "Upload check" }),
    ).toBeInTheDocument();
    const created = (await api.listSkills({})).data.find(
      (skill) => skill.name === "upload-check",
    );
    expect(created?.fileCount).toBe(2);
  });

  it("clones all existing resources when publishing a new Skill version", async () => {
    const user = userEvent.setup();
    const api = new DemoConsoleApi({ eventDelayMs: 60_000 });
    const original = await api.createSkill({
      displayName: "Versioned references",
      name: "versioned-references",
      description: "Keeps exact reference versions.",
      instructions: "Read the appropriate customer reference.",
      files: [
        {
          path: "references/customers/acme.md",
          contentType: "text/markdown",
          dataBase64: "IyBBY21lIHYx",
        },
        {
          path: "references/customers/globex.md",
          contentType: "text/markdown",
          dataBase64: "IyBHbG9iZXggdjE=",
        },
      ],
    });
    renderConsole(`/skills/${original.id}`, api);
    await user.click(
      await screen.findByRole("button", { name: "Publish new version" }),
    );
    const dialog = within(
      await screen.findByRole("dialog", {
        name: "Publish new Skill version",
      }),
    );
    await user.click(dialog.getByRole("button", { name: "Next" }));
    await user.click(dialog.getByRole("button", { name: "Next" }));
    await user.click(dialog.getByRole("button", { name: "references" }));
    await user.click(dialog.getByRole("button", { name: "customers" }));
    expect(dialog.getByText("acme.md")).toBeInTheDocument();
    expect(dialog.getByText("globex.md")).toBeInTheDocument();
    await user.click(dialog.getByRole("button", { name: "Publish version" }));
    expect(await screen.findByText("Version 2")).toBeInTheDocument();
    const updated = await api.getSkill(original.id);
    expect(updated.versions).toHaveLength(2);
    expect(updated.versions[0]?.files).toHaveLength(2);
    expect(updated.versions[1]?.files).toHaveLength(2);
  });

  it("renders complete Skill instructions and Markdown references", async () => {
    class MarkdownSkillApi extends DemoConsoleApi {
      override async getSkill(id: string) {
        const skill = await super.getSkill(id);
        const version = skill.versions[0];
        if (!version) return skill;
        return {
          ...skill,
          fileCount: 1,
          versions: [
            {
              ...version,
              instructions:
                "# Complete instructions\n\nFollow **every step** in this procedure.",
              files: [
                {
                  path: "references/checklist.md",
                  contentType: "text/markdown",
                  sizeBytes: 55,
                  sha256: "a".repeat(64),
                },
              ],
            },
          ],
        };
      }

      override async exportSkillVersion() {
        return {
          files: [
            {
              path: "references/checklist.md",
              contentType: "text/markdown",
              dataBase64:
                "IyBSZWZlcmVuY2UgY2hlY2tsaXN0CgotIFVzZSB0aGUgZXhhY3QgcmVmZXJlbmNlIGFuc3dlci4=",
            },
          ],
        };
      }
    }

    const user = userEvent.setup();
    renderConsole(
      "/skills/44444444-4444-4444-8444-444444444444",
      new MarkdownSkillApi({ eventDelayMs: 60_000 }),
    );
    expect(
      await screen.findByRole("heading", { name: "Shipment Intake" }),
    ).toBeInTheDocument();

    await user.click(screen.getByText("Instructions"));
    expect(
      await screen.findByRole("heading", { name: "Complete instructions" }),
    ).toBeInTheDocument();
    expect(screen.getByText("every step").tagName).toBe("STRONG");

    await user.click(screen.getByText(/Reference resources/u));
    expect(
      await screen.findByRole("heading", { name: "Reference checklist" }),
    ).toBeInTheDocument();
    expect(
      screen.getByText("Use the exact reference answer."),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/\.flue\/packaged-skills\/.*references\/checklist\.md/u),
    ).toBeInTheDocument();
  });

  it("keeps the default query cache stable across app rerenders", async () => {
    class CountingApi extends DemoConsoleApi {
      calls = 0;
      override async listAgents(
        filters: Parameters<DemoConsoleApi["listAgents"]>[0],
      ) {
        this.calls += 1;
        return super.listAgents(filters);
      }
    }
    const api = new CountingApi({ eventDelayMs: 60_000 });
    const view = render(
      <MemoryRouter initialEntries={["/agents"]}>
        <ConsoleApp api={api} />
      </MemoryRouter>,
    );
    expect(await screen.findByText("Support operator")).toBeInTheDocument();
    expect(api.calls).toBe(1);
    view.rerender(
      <MemoryRouter initialEntries={["/agents"]}>
        <ConsoleApp api={api} />
      </MemoryRouter>,
    );
    await waitFor(() => expect(api.calls).toBe(1));
  });

  it("renders deterministic empty and error states", async () => {
    const empty = renderConsole(
      "/agents",
      new DemoConsoleApi({ scenario: "empty", eventDelayMs: 60_000 }),
    );
    expect(
      await screen.findByRole("heading", { name: "No agents yet" }),
    ).toBeInTheDocument();
    empty.unmount();
    renderConsole(
      "/agents",
      new DemoConsoleApi({ scenario: "error", eventDelayMs: 60_000 }),
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "demo service is temporarily unavailable",
    );
  });

  it("reads as a conversation with inline tool activity", async () => {
    const user = userEvent.setup();
    renderConsole("/sessions/session_01J5QTXE7W9M2R6C4A8K3N1P0V");
    expect(
      await screen.findByRole("heading", {
        name: "Refund request · Northwind #4831",
      }),
    ).toBeInTheDocument();
    // The prompt and the answer are messages; the work behind them is not.
    expect(screen.getByText("You")).toBeInTheDocument();
    expect(
      screen.getByText(/expedited shipment was charged twice/u),
    ).toBeInTheDocument();
    expect(screen.getAllByText("Support operator").length).toBeGreaterThan(0);
    // Tool calls show their useful transcript content without an inspector.
    const tool = screen.getByRole("button", { name: /^lookup_customer/u });
    expect(tool).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText(/customer_ref/u)).not.toBeInTheDocument();
    await user.click(tool);
    expect(tool).toHaveAttribute("aria-expanded", "true");
    // Arguments and the tool response render as highlighted JSON tokens.
    expect(screen.getByText('"customer_ref"')).toHaveClass("jt-key");
    expect(screen.getByText('"matches"')).toHaveClass("jt-key");
    expect(
      within(screen.getByLabelText("Response from lookup_customer")).getByText(
        "2",
      ),
    ).toHaveClass("jt-num");
    expect(screen.queryByRole("tab", { name: "Raw" })).not.toBeInTheDocument();
    // Tool events without arguments still open to their safe metadata.
    const skillTool = screen.getByRole("button", {
      name: /^skill\.activated/u,
    });
    expect(skillTool).toHaveAttribute("aria-expanded", "false");
    await user.click(skillTool);
    const skillDetail = skillTool.closest("article");
    expect(skillDetail).not.toBeNull();
    expect(
      within(skillDetail!).getByText("shipment-intake"),
    ).toBeInTheDocument();
    expect(within(skillDetail!).getByText("true")).toBeInTheDocument();
  });

  it("returns only the requested session sections from the demo API", async () => {
    const api = new DemoConsoleApi({ eventDelayMs: 60_000 });
    const full = await api.getSession("session_01J5QTXE7W9M2R6C4A8K3N1P0V");
    expect(full.events.length).toBeGreaterThan(0);
    const header = await api.getSession("session_01J5QTXE7W9M2R6C4A8K3N1P0V", {
      include: ["runs"],
    });
    expect(header.runId).toBe(full.runId);
    expect(header.events).toEqual([]);
    expect(header.skills).toEqual([]);
    expect(header.delegations).toEqual([]);
    expect(header.debug).toBeUndefined();
    const withSkills = await api.getSession(full.id, { include: ["skills"] });
    expect(withSkills.skills).toEqual(full.skills);
    const cancelled = await api.runSessionAction(full.id, "cancel");
    expect(cancelled.status).toBe("cancelled");
  });

  it("decodes a JSON-string tool response into readable structured data", async () => {
    const user = userEvent.setup();
    const api = new DemoConsoleApi({ eventDelayMs: 60_000 });
    const session = await api.getSession("session_01J5QTXE7W9M2R6C4A8K3N1P0V");
    vi.spyOn(api, "getSession").mockResolvedValue({
      ...session,
      events: session.events.map((event) =>
        event.id === "event-tool-1" && event.payload
          ? {
              ...event,
              payload: {
                ...event.payload,
                rendered: {
                  ...event.payload.rendered,
                  result: {
                    result: JSON.stringify({
                      attachment_tms_overrides: {},
                      created_at: "2026-08-25T20:19:43.741Z",
                      customer: null,
                    }),
                  },
                },
              },
            }
          : event,
      ),
    });

    renderConsole("/sessions/session_01J5QTXE7W9M2R6C4A8K3N1P0V", api);
    const tool = await screen.findByRole("button", {
      name: /^lookup_customer/u,
    });
    await user.click(tool);
    const response = screen.getByLabelText("Response from lookup_customer");
    expect(
      within(response).getByText('"attachment_tms_overrides"'),
    ).toHaveClass("jt-key");
    expect(within(response).queryByText('"result"')).not.toBeInTheDocument();
    expect(response.textContent).not.toContain(
      '\\"attachment_tms_overrides\\"',
    );
  });

  it("shows reasoning and sandbox contents directly in the transcript", async () => {
    const user = userEvent.setup();
    const clicked = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(() => undefined);
    globalThis.URL.createObjectURL = vi.fn(() => "blob:workspace-file");
    globalThis.URL.revokeObjectURL = vi.fn();
    class SandboxActivityApi extends DemoConsoleApi {
      readonly fileRequests: {
        readonly sessionId: string;
        readonly path: string;
      }[] = [];

      override async getSessionFile(sessionId: string, path: string) {
        this.fileRequests.push({ sessionId, path });
        return new TextEncoder().encode("id,name\n1,Alice\n");
      }

      override async getSession(id: string) {
        const session = await super.getSession(id);
        return {
          ...session,
          workspaceFiles: [
            {
              name: "input.xlsx",
              path: ".oao/attachments/run/input.xlsx",
              sizeBytes: 12,
              uploaded: true,
              backedUp: true,
              backedUpAt: "2026-08-20T19:21:49.000Z",
              storageProviderId: "88888888-8888-4888-8888-000000000001",
              objectKey: "run-files/runs/run/file-1/input.xlsx",
            },
            {
              name: "test.csv",
              path: "test.csv",
              backedUp: true,
              backedUpAt: "2026-08-20T19:21:49.000Z",
            },
          ],
          events: [
            ...session.events,
            {
              id: "debug:modelInvocations:reasoning-1",
              kind: "reasoning" as const,
              source: "activity" as const,
              title: "Reasoning",
              summary: "Checking the workbook rows before writing the result.",
              createdAt: "2026-08-20T19:21:47.000Z",
              durationMs: 5_680,
              status: "success" as const,
              tokens: { input: 832, output: 231 },
            },
            {
              id: "debug:sandboxCommands:write-1",
              kind: "tool" as const,
              source: "activity" as const,
              title: "write",
              summary: "/root/test.csv",
              createdAt: "2026-08-20T19:21:48.150Z",
              durationMs: 152,
              status: "success" as const,
              payload: {
                rendered: {
                  arguments: {
                    path: "/root/test.csv",
                    content: "id,name\n1,Alice",
                  },
                  result: {
                    content: [{ type: "text", text: "Wrote 18 bytes" }],
                  },
                },
                raw: JSON.stringify({
                  arguments: {
                    path: "/root/test.csv",
                    content: "id,name\n1,Alice",
                  },
                  result: "Wrote 18 bytes",
                }),
                redacted: false,
              },
            },
          ],
        };
      }
    }

    const api = new SandboxActivityApi({ eventDelayMs: 60_000 });
    renderConsole("/sessions/session_01J5QTXE7W9M2R6C4A8K3N1P0V", api);
    const reasoning = await screen.findByRole("button", {
      name: /^Reasoning/u,
    });
    const tool = screen.getByRole("button", { name: /^write/u });
    const row = tool.closest(".activity");
    expect(row).not.toBeNull();
    expect(reasoning).toHaveAttribute("aria-expanded", "false");
    expect(tool).toHaveAttribute("aria-expanded", "false");
    expect(
      screen.queryByText(
        "Checking the workbook rows before writing the result.",
      ),
    ).not.toBeInTheDocument();
    expect(
      within(row as HTMLElement).queryByText(/id,name/u),
    ).not.toBeInTheDocument();
    await user.click(reasoning);
    expect(reasoning).toHaveAttribute("aria-expanded", "true");
    expect(
      screen.getByText("Checking the workbook rows before writing the result."),
    ).toBeInTheDocument();
    expect(screen.getByText("5,680 ms")).toBeInTheDocument();
    expect(screen.getByText("832 in / 231 out")).toBeInTheDocument();
    await user.click(tool);
    expect(tool).toHaveAttribute("aria-expanded", "true");
    expect(
      within(row as HTMLElement).queryByText("Payload"),
    ).not.toBeInTheDocument();
    expect(
      within(row as HTMLElement).getAllByText(/root\/test.csv/u).length,
    ).toBeGreaterThan(0);
    expect(
      within(row as HTMLElement).getByText(/id,name/u),
    ).toBeInTheDocument();
    expect(
      within(row as HTMLElement).getByText(/Wrote 18 bytes/u),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /^Jump to Reasoning/u }).className,
    ).toContain("minimap-seg--reasoning");
    expect(
      screen.getAllByRole("button", { name: /^Jump to Tool/u }).at(-1)
        ?.className,
    ).toContain("minimap-seg--tool");
    const panel = screen.getByRole("complementary", {
      name: "Session details",
    });
    const uploadedFile = within(panel).getByRole("link", {
      name: "input.xlsx",
    });
    expect(uploadedFile).toHaveAttribute(
      "href",
      `${DEMO_PROJECT}/storage-providers/88888888-8888-4888-8888-000000000001?prefix=run-files%2Fruns%2Frun%2Ffile-1%2F&highlight=input.xlsx`,
    );
    expect(uploadedFile).toHaveAttribute(
      "title",
      "input.xlsx — open in storage provider",
    );
    expect(within(panel).getByText("Uploaded + backed up")).toBeInTheDocument();
    const sandboxFile = within(panel)
      .getAllByText("test.csv")
      .find((element) => element.tagName === "STRONG");
    expect(sandboxFile).toBeDefined();
    if (!sandboxFile) throw new Error("Sandbox filename was not rendered");
    expect(sandboxFile).toHaveAttribute("title", "test.csv");
    expect(sandboxFile.closest("a")).toBeNull();
    expect(within(panel).getByText("Backed up")).toBeInTheDocument();
    await user.click(
      within(panel).getByRole("button", { name: "Download test.csv" }),
    );
    await vi.waitFor(() =>
      expect(api.fileRequests).toEqual([
        {
          sessionId: "session_01J5QTXE7W9M2R6C4A8K3N1P0V",
          path: "test.csv",
        },
      ]),
    );
    expect(clicked).toHaveBeenCalled();
  });

  it("renders message Markdown without executing raw HTML", async () => {
    class MarkdownApi extends DemoConsoleApi {
      override async getSession(id: string) {
        const session = await super.getSession(id);
        return {
          ...session,
          events: session.events.map((event) =>
            event.id === "event-model-1"
              ? {
                  ...event,
                  summary: [
                    "Here is what I found:",
                    "",
                    "- **Reading files** with `src/index.ts`",
                    "- [Documentation](https://example.com)",
                    "",
                    "| File | Status |",
                    "| --- | --- |",
                    "| README.md | Ready |",
                    "",
                    '<script>alert("unsafe")</script>',
                    "[Unsafe link](javascript:alert(1))",
                  ].join("\n"),
                }
              : event,
          ),
        };
      }
    }

    renderConsole(
      "/sessions/session_01J5QTXE7W9M2R6C4A8K3N1P0V",
      new MarkdownApi({ eventDelayMs: 60_000 }),
    );
    expect(await screen.findByText("Reading files")).toHaveProperty(
      "tagName",
      "STRONG",
    );
    expect(screen.getByText("src/index.ts")).toHaveProperty("tagName", "CODE");
    expect(screen.getByRole("link", { name: "Documentation" })).toHaveAttribute(
      "href",
      "https://example.com",
    );
    expect(
      screen.getByRole("columnheader", { name: "File" }),
    ).toBeInTheDocument();
    expect(document.querySelector("script")).not.toBeInTheDocument();
    expect(screen.getByText("Unsafe link").closest("a")).toHaveAttribute(
      "href",
      "",
    );
  });

  it("keeps platform telemetry out of the transcript but in the debug tab", async () => {
    const user = userEvent.setup();
    renderConsole("/sessions/session_01J5QTXE7W9M2R6C4A8K3N1P0V");
    // The tool call reads as transcript activity; the sidebar also names the
    // tool, so this asserts on the conversation row specifically.
    expect(
      await screen.findByRole("button", { name: /^lookup_customer/u }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /dispatch admitted/u }),
    ).not.toBeInTheDocument();
    expect(screen.queryByText("run.created")).not.toBeInTheDocument();
    await user.click(screen.getByRole("tab", { name: "Debug" }));
    expect(
      screen.getByRole("button", {
        name: /^Inspect runtime\.dispatch admitted/u,
      }),
    ).toBeInTheDocument();
  });

  it("explains exact provider finish errors in the event inspector", async () => {
    const user = userEvent.setup();
    const explanation =
      "The provider stopped the response because its content filter was triggered, so OAO treated the partial response as incomplete and failed the run.";
    class FailedInvocationApi extends DemoConsoleApi {
      override async getSession(id: string) {
        const session = await super.getSession(id);
        return {
          ...session,
          status: "failed" as const,
          events: [
            {
              id: "debug:modelInvocations:filtered-1",
              kind: "error" as const,
              source: "activity" as const,
              title: "model.invocation failed",
              summary: explanation,
              createdAt: "2026-08-20T19:21:47.000Z",
              durationMs: 15_321,
              status: "error" as const,
              tokens: { input: 0, output: 0 },
              payload: {
                rendered: {
                  model: "@preset/global-medium",
                  attempt: 1,
                  finishReason: "error",
                  providerFinishReason: "content_filter",
                  errorExplanation: explanation,
                },
                raw: null,
                redacted: true,
                redactionReason:
                  "Only public, redacted metadata is available in this view.",
              },
            },
          ],
        };
      }
    }

    renderConsole(
      "/sessions/session_01J5QTXE7W9M2R6C4A8K3N1P0V?tab=debug",
      new FailedInvocationApi({ eventDelayMs: 60_000 }),
    );
    const inspector = await screen.findByRole("complementary", {
      name: "Event inspector",
    });
    expect(within(inspector).getByText("Finish reason")).toBeInTheDocument();
    expect(
      within(inspector).getByText("Provider finish reason"),
    ).toBeInTheDocument();
    expect(within(inspector).getByText("content_filter")).toBeInTheDocument();
    expect(
      within(inspector).getByText("Why this is an error"),
    ).toBeInTheDocument();
    expect(within(inspector).getAllByText(explanation)).toHaveLength(2);
    await user.click(
      within(inspector).getByRole("tab", {
        name: "Raw",
      }),
    );
    await user.click(
      within(inspector).getByRole("button", {
        name: "Reveal redaction detail",
      }),
    );
    expect(
      within(inspector).getByText(
        "Only public, redacted metadata is available in this view.",
      ),
    ).toBeInTheDocument();
  });

  it("charts the thread as states with striped idle and a hover card", async () => {
    const user = userEvent.setup();
    const scrolledTo: string[] = [];
    Element.prototype.scrollIntoView = vi.fn(function (this: Element) {
      scrolledTo.push(this.id);
    });
    renderConsole("/sessions/session_01J5QTXE7W9M2R6C4A8K3N1P0V");
    const minimap = await screen.findByRole("group", {
      name: "Session timeline",
    });
    const elapsed = screen.getByRole("group", {
      name: /^Elapsed timeline from 0 seconds to/u,
    });
    expect(elapsed).toHaveTextContent("0s");
    expect(within(elapsed).getAllByText(/s$/u)).toHaveLength(5);
    // The strip is contiguous states: user, agent, skill activation, two
    // parallel Harness calls, tool, error, retry, approval, plus idle segments.
    expect(within(minimap).getAllByRole("button")).toHaveLength(9);
    const parallelStack = within(minimap).getByRole("group", {
      name: "2 parallel Harness Operations",
    });
    expect(parallelStack).toHaveClass(
      "minimap-stack",
      "minimap-stack--parallel",
    );
    const parallelSegments = within(parallelStack).getAllByRole("button");
    expect(parallelSegments).toHaveLength(2);
    const extractSegment = within(parallelStack).getByRole("button", {
      name: /Harness · extract_shipment/u,
    });
    const verifySegment = within(parallelStack).getByRole("button", {
      name: /Harness · verify_shipment/u,
    });
    expect(extractSegment).toHaveStyle({ width: "100%" });
    expect(Number.parseFloat(verifySegment.style.width)).toBeLessThan(100);
    expect(
      within(minimap).getAllByRole("img", { name: /^Idle for/u }).length,
    ).toBeGreaterThan(0);
    const errorSeg = within(minimap).getByRole("button", {
      name: /^Jump to Error/u,
    });
    expect(errorSeg.className).toContain("minimap-seg--error");
    // Hovering names the state, its text, and how long it lasted.
    const userSeg = within(minimap).getByRole("button", {
      name: /^Jump to User/u,
    });
    await user.hover(userSeg);
    expect(document.querySelector(".minimap-tip")?.textContent).toContain(
      "Customer Northwind #4831",
    );
    await user.hover(errorSeg);
    expect(document.querySelector(".minimap-tip")?.textContent).toContain(
      "10.0s",
    );
    await user.click(userSeg);
    expect(scrolledTo).toContain("event-event-user-1");
    expect(document.getElementById("event-event-user-1")?.className).toContain(
      "is-flashed",
    );
    vi.restoreAllMocks();
  });

  it("highlights the hovered message's block on the timeline", async () => {
    const user = userEvent.setup();
    renderConsole("/sessions/session_01J5QTXE7W9M2R6C4A8K3N1P0V");
    const minimap = await screen.findByRole("group", {
      name: "Session timeline",
    });
    const userSeg = within(minimap).getByRole("button", {
      name: /^Jump to User/u,
    });
    expect(userSeg.className).not.toContain("minimap-seg--hot");
    await user.hover(
      screen.getByText(/Customer Northwind #4831 says the expedited/u),
    );
    expect(userSeg.className).toContain("minimap-seg--hot");
    // The timeline tooltip names the hovered block as if it were hovered directly.
    expect(document.querySelector(".minimap-tip")?.textContent).toContain(
      "Customer Northwind #4831",
    );
    await user.unhover(
      screen.getByText(/Customer Northwind #4831 says the expedited/u),
    );
    expect(userSeg.className).not.toContain("minimap-seg--hot");
    expect(document.querySelector(".minimap-tip")).toBeNull();
  });

  it("updates the latest run elapsed time while the agent is running", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-20T07:02:20.000Z"));
    try {
      class RunningSessionApi extends DemoConsoleApi {
        override async getSession(id: string) {
          const session = await super.getSession(id);
          return {
            ...session,
            status: "running" as const,
            startedAt: "2026-08-20T07:02:11.000Z",
            completedAt: null,
          };
        }
      }

      renderConsole(
        "/sessions/session_01J5QTXE7W9M2R6C4A8K3N1P0V",
        new RunningSessionApi({ eventDelayMs: 60_000 }),
      );
      await vi.waitFor(() => {
        const timer = screen.getByRole("timer", {
          name: /^Elapsed time 9\.\d+s$/u,
        });
        expect(timer).toHaveTextContent(/9\.\d+slive/u);
        expect(timer).toHaveClass("fact", "session-elapsed-live");
      });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
      expect(
        screen.getByRole("timer", { name: /^Elapsed time 11\.\d+s$/u }),
      ).toHaveTextContent(/11\.\d+slive/u);
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows the session panel with details, cost chart, and usage", async () => {
    const user = userEvent.setup();
    renderConsole("/sessions/session_01J5QTXE7W9M2R6C4A8K3N1P0V");
    const panel = await screen.findByRole("complementary", {
      name: "Session details",
    });
    expect(
      within(panel).getByText("session_01J5QTXE7W9M2R6C4A8K3N1P0V"),
    ).toBeInTheDocument();
    expect(
      within(panel).getByRole("link", { name: "Support operator" }),
    ).toBeInTheDocument();
    expect(within(panel).getByText("Agent version")).toBeInTheDocument();
    expect(within(panel).getByText("v3")).toBeInTheDocument();
    expect(within(panel).getByText("$0.0184")).toBeInTheDocument();
    expect(within(panel).getByText("2,841")).toBeInTheDocument();
    expect(within(panel).getByText("Cache read tokens")).toBeInTheDocument();
    expect(within(panel).getByText("1,536")).toBeInTheDocument();
    expect(within(panel).getByText("Cache write tokens")).toBeInTheDocument();
    expect(within(panel).getByText("704")).toBeInTheDocument();
    expect(screen.getByText("2 Skills")).toHaveAttribute(
      "title",
      "shipment-intake v1, carrier-codes v1",
    );
    // Bound Skills are listed with the activated ones highlighted.
    const skillsSection = within(panel).getByRole("region", { name: "Skills" });
    expect(within(skillsSection).getByText("1 of 2 used")).toBeInTheDocument();
    const usedRow = within(skillsSection)
      .getByRole("link", { name: "shipment-intake" })
      .closest("li");
    expect(usedRow?.className).toContain("usage--used");
    expect(
      within(usedRow as HTMLElement).getByText("Used"),
    ).toBeInTheDocument();
    const unusedRow = within(skillsSection)
      .getByRole("link", { name: "carrier-codes" })
      .closest("li");
    expect(unusedRow?.className).not.toContain("usage--used");
    expect(
      within(unusedRow as HTMLElement).getByText("Not used"),
    ).toBeInTheDocument();
    // The agent version's tools are listed the same way, with call counts.
    const toolsSection = within(panel).getByRole("region", { name: "Tools" });
    expect(within(toolsSection).getByText("1 of 2 used")).toBeInTheDocument();
    const calledTool = within(toolsSection)
      .getByText("lookup_customer")
      .closest("li");
    expect(calledTool?.className).toContain("usage--used");
    expect(
      within(calledTool as HTMLElement).getByText("1×"),
    ).toBeInTheDocument();
    const uncalledTool = within(toolsSection)
      .getByText("issue_refund")
      .closest("li");
    expect(uncalledTool?.className).not.toContain("usage--used");
    expect(
      within(uncalledTool as HTMLElement).getByText("Not used"),
    ).toBeInTheDocument();
    expect(
      within(panel).getByRole("img", {
        name: /Cumulative cost over the session/u,
      }),
    ).toBeInTheDocument();
    // The panel closes to give the conversation the full width, and reopens.
    await user.click(
      within(panel).getByRole("button", { name: "Close session details" }),
    );
    expect(
      screen.queryByRole("complementary", { name: "Session details" }),
    ).not.toBeInTheDocument();
    await user.click(
      screen.getByRole("button", { name: "Show session details" }),
    );
    expect(
      screen.getByRole("complementary", { name: "Session details" }),
    ).toBeInTheDocument();
  });

  it("copies and downloads the whole thread as Markdown", async () => {
    const user = userEvent.setup();
    const clicked: HTMLAnchorElement[] = [];
    const createElement = document.createElement.bind(document);
    vi.spyOn(document, "createElement").mockImplementation((tag, options) => {
      const node = createElement(tag, options);
      if (tag === "a") {
        vi.spyOn(node as HTMLAnchorElement, "click").mockImplementation(() => {
          clicked.push(node as HTMLAnchorElement);
        });
      }
      return node;
    });
    globalThis.URL.createObjectURL = vi.fn(() => "blob:thread");
    globalThis.URL.revokeObjectURL = vi.fn();

    renderConsole("/sessions/session_01J5QTXE7W9M2R6C4A8K3N1P0V");
    await user.click(
      await screen.findByRole("button", { name: "Copy thread as Markdown" }),
    );
    const copied = await navigator.clipboard.readText();
    expect(copied).toContain("# Refund request · Northwind #4831");
    expect(copied).toContain("expedited shipment was charged twice");
    expect(copied).toContain("**lookup_customer**");
    // Telemetry stays out of the export, exactly as it stays off the screen.
    expect(copied).not.toContain("dispatch admitted");

    await user.click(
      screen.getByRole("button", { name: "Download thread as Markdown" }),
    );
    expect(clicked).toHaveLength(1);
    expect(clicked[0]!.download).toBe(
      "session-session_01J5QTXE7W9M2R6C4A8K3N1P0V.md",
    );
    vi.restoreAllMocks();
  });

  it("shows the debug waterfall, the inspector, and event filters", async () => {
    const user = userEvent.setup();
    renderConsole("/sessions/session_01J5QTXE7W9M2R6C4A8K3N1P0V");
    await user.click(await screen.findByRole("tab", { name: "Debug" }));
    await user.click(
      screen.getByRole("button", { name: "Inspect Provider request failed" }),
    );
    expect(
      screen.getByRole("heading", { name: "Provider request failed" }),
    ).toBeInTheDocument();
    expect(screen.getAllByText("10,004 ms").length).toBeGreaterThan(0);
    await user.type(
      screen.getByRole("searchbox", { name: "Filter events" }),
      "does-not-exist",
    );
    expect(
      screen.getByRole("heading", { name: "No matching events" }),
    ).toBeInTheDocument();
  });

  it("creates a session with its first durable user message", async () => {
    const user = userEvent.setup();
    renderConsole("/sessions");
    await user.click(
      await screen.findByRole("button", { name: "Create session" }),
    );
    await user.selectOptions(
      screen.getByLabelText("Agent"),
      "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    );
    await user.type(screen.getByLabelText("Title"), "Local browser slice");
    await user.type(
      screen.getByLabelText("First message"),
      "Complete the deterministic local task.",
    );
    await user.upload(
      screen.getByLabelText("Files"),
      new File(
        ["From: customer@example.com\r\nSubject: Renewal\r\n\r\nSafe context"],
        "renewal.eml",
      ),
    );
    await user.click(
      screen.getAllByRole("button", { name: "Create session" }).at(-1)!,
    );
    expect(
      await screen.findByRole("heading", { name: "Local browser slice" }),
    ).toBeInTheDocument();
    expect(
      await screen.findAllByText("Complete the deterministic local task."),
    ).not.toHaveLength(0);
    expect(await screen.findByText("renewal.eml")).toBeInTheDocument();
    expect(screen.getByText(/message\/rfc822/u)).toBeInTheDocument();
  });

  it("shows live elapsed time for a running session in the overview", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-20T07:02:20.000Z"));
    try {
      class RunningSessionsApi extends DemoConsoleApi {
        override async listSessions(
          filters: Parameters<DemoConsoleApi["listSessions"]>[0],
        ) {
          const page = await super.listSessions(filters);
          return {
            ...page,
            data: page.data.map((session, index) =>
              index === 0
                ? {
                    ...session,
                    status: "running" as const,
                    startedAt: "2026-08-20T07:02:11.000Z",
                    completedAt: null,
                  }
                : session,
            ),
          };
        }
      }

      renderConsole(
        "/sessions",
        new RunningSessionsApi({ eventDelayMs: 60_000 }),
      );
      const table = await vi.waitFor(() =>
        screen.getByRole("region", { name: "Sessions table" }),
      );
      expect(
        within(table).getByRole("columnheader", { name: "Elapsed" }),
      ).toBeInTheDocument();
      const sessionLink = within(table).getByRole("link", {
        name: /Refund request · Northwind #4831/u,
      });
      const row = sessionLink.closest("tr");
      expect(row).not.toBeNull();
      if (!row) throw new Error("Running session row was not rendered");
      const timer = within(row).getByRole("timer", {
        name: /^Elapsed time 9\.\d+s$/u,
      });
      expect(timer).toHaveTextContent(/9\.\d+s live/u);
      expect(timer).toHaveClass("session-elapsed-live");
      expect(timer.firstElementChild).toHaveClass(
        "chip",
        "chip--success",
        "chip--live",
      );
      expect(timer.querySelector(".lucide-play")).toBeInTheDocument();
      expect(timer.querySelector(".dot")).not.toBeInTheDocument();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
      expect(
        within(row).getByRole("timer", { name: /^Elapsed time 11\.\d+s$/u }),
      ).toHaveTextContent(/11\.\d+s live/u);
    } finally {
      vi.useRealTimers();
    }
  });

  it("groups a delegated child session directly beneath its coordinator", async () => {
    class DelegatedSessionsApi extends DemoConsoleApi {
      override async listSessions(
        filters: Parameters<DemoConsoleApi["listSessions"]>[0],
      ) {
        const page = await super.listSessions(filters);
        const parent = page.data.find(
          (session) => session.title === "Refund request · Northwind #4831",
        );
        const child = page.data.find(
          (session) => session.title === "Q3 contract extraction",
        );
        if (!parent || !child) return page;
        const rest = page.data.filter(
          (session) => session.id !== parent.id && session.id !== child.id,
        );
        return {
          ...page,
          // Deliberately return the child first to prove the UI builds the tree.
          data: [
            {
              ...child,
              title: "Delegated: shipment extraction",
              parentSessionId: parent.id,
              delegateKey: "shipment-extraction",
            },
            parent,
            ...rest,
          ],
        };
      }
    }

    renderConsole(
      "/sessions",
      new DelegatedSessionsApi({ eventDelayMs: 60_000 }),
    );
    const parentLink = await screen.findByRole("link", {
      name: /Refund request · Northwind #4831/u,
    });
    const childLink = screen.getByRole("link", {
      name: "Delegated: shipment extraction, delegated child session as shipment-extraction",
    });
    const parentRow = parentLink.closest("tr");
    const childRow = childLink.closest("tr");
    expect(parentRow).not.toBeNull();
    expect(childRow).not.toBeNull();
    if (!parentRow || !childRow)
      throw new Error("Session rows were not rendered");
    const rows = within(
      screen.getByRole("region", { name: "Sessions table" }),
    ).getAllByRole("row");
    expect(rows.indexOf(childRow)).toBe(rows.indexOf(parentRow) + 1);
    expect(childRow).toHaveClass("session-row--child");
    expect(childRow).toHaveAttribute(
      "data-parent-session-id",
      "session_01J5QTXE7W9M2R6C4A8K3N1P0V",
    );
    expect(within(childRow).getByText("└─")).toHaveAttribute(
      "aria-hidden",
      "true",
    );
    expect(parentLink).toHaveAttribute(
      "href",
      `${DEMO_PROJECT}/sessions/session_01J5QTXE7W9M2R6C4A8K3N1P0V`,
    );
    expect(childLink).toHaveAttribute(
      "href",
      `${DEMO_PROJECT}/sessions/session_01J5PDRS7WZTP4H3F6M2A9B8CX`,
    );
  });

  it("submits a second message with Command+Enter after the latest run settles", async () => {
    const user = userEvent.setup();
    renderConsole("/sessions/session_01J5PDRS7WZTP4H3F6M2A9B8CX");
    const message = await screen.findByLabelText("Message");
    await user.type(message, "Now summarize only the renewal exceptions.");
    await user.upload(
      screen.getByLabelText("Attach files"),
      new File(['{"priority":"high"}'], "renewal.json", {
        type: "application/json",
      }),
    );
    // The attachment is listed with a size and can be removed before sending.
    expect(
      screen.getByRole("button", { name: "Remove renewal.json" }),
    ).toBeInTheDocument();
    expect(screen.getByText("19 B")).toBeInTheDocument();
    await user.click(message);
    await user.keyboard("{Enter}");
    expect(message).toHaveValue("Now summarize only the renewal exceptions.\n");
    await user.keyboard("{Meta>}{Enter}{/Meta}");
    expect(
      await screen.findByText("Now summarize only the renewal exceptions."),
    ).toBeInTheDocument();
    expect(await screen.findByText("renewal.json")).toBeInTheDocument();
    // The composer's own attachment list is cleared once the message sends,
    // and the composer stays unlocked in live delivery mode for steering, queuing, or interrupting.
    expect(
      screen.queryByRole("button", { name: "Remove renewal.json" }),
    ).not.toBeInTheDocument();
    expect(screen.getByLabelText("Message")).toBeInTheDocument();
    expect(screen.getByLabelText("Delivery mode")).toHaveValue("steer");
  });

  it("steers an active run and allows opt-in approval denial when waiting for approval", async () => {
    const user = userEvent.setup();
    renderConsole("/sessions/session_01J5QTXE7W9M2R6C4A8K3N1P0V");
    const modeSelect = await screen.findByLabelText("Delivery mode");
    expect(modeSelect).toHaveValue("steer");
    const checkbox = screen.getByRole("checkbox", {
      name: /Deny pending approvals/i,
    });
    expect(checkbox).not.toBeChecked();
    await user.click(checkbox);
    expect(checkbox).toBeChecked();

    const message = screen.getByLabelText("Message");
    await user.type(message, "Skip the refund and send a credit note instead.");
    await user.click(screen.getByRole("button", { name: "Steer" }));

    expect(
      await screen.findByText(
        "Skip the refund and send a credit note instead.",
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByLabelText("Pending steering messages"),
    ).toBeInTheDocument();
  });

  it("minimizes the composer on narrow viewports and reopens it on demand", async () => {
    const user = userEvent.setup();
    const originalMatchMedia = window.matchMedia;
    const listeners = new Set<(event: { matches: boolean }) => void>();
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: (query: string) => ({
        matches: query === "(max-width: 1024px), (max-height: 820px)",
        media: query,
        addEventListener: (
          _type: string,
          listener: (event: { matches: boolean }) => void,
        ) => listeners.add(listener),
        removeEventListener: (
          _type: string,
          listener: (event: { matches: boolean }) => void,
        ) => listeners.delete(listener),
      }),
    });
    try {
      renderConsole("/sessions/session_01J5PDRS7WZTP4H3F6M2A9B8CX");
      const open = await screen.findByRole("button", {
        name: "Send a message to the agent",
      });
      expect(open).toHaveAttribute("aria-expanded", "false");
      // The form stays mounted so a draft survives minimizing, but is hidden.
      expect(screen.getByLabelText("Message")).not.toBeVisible();
      await user.click(open);
      expect(screen.getByLabelText("Message")).toBeVisible();
      await user.type(screen.getByLabelText("Message"), "Keep this draft");
      await user.click(
        screen.getByRole("button", { name: "Minimize composer" }),
      );
      expect(screen.getByLabelText("Message")).not.toBeVisible();
      expect(screen.getByLabelText("Message")).toHaveValue("Keep this draft");
    } finally {
      Object.defineProperty(window, "matchMedia", {
        configurable: true,
        writable: true,
        value: originalMatchMedia,
      });
    }
  });

  it("claims caller work and resolves approvals", async () => {
    const user = userEvent.setup();
    renderConsole("/pending-work");
    expect(
      await screen.findByRole("heading", { name: "Pending Work" }),
    ).toBeInTheDocument();
    await user.click(
      await screen.findByRole("button", { name: "Claim request" }),
    );
    expect(
      await screen.findByRole("button", { name: "Submit result" }),
    ).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Submit result" }));
    const resultValue = screen.getByLabelText("Successful result value");
    await user.clear(resultValue);
    await user.click(resultValue);
    await user.paste('{"found":true}');
    await user.click(
      screen.getByRole("button", { name: "Submit immutable result" }),
    );
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "Submit immutable result" }),
      ).not.toBeInTheDocument(),
    );
    await user.click(screen.getByRole("button", { name: "Approve" }));
    await waitFor(() =>
      expect(
        screen.queryByText("Refund USD 84.50 to the original payment method"),
      ).not.toBeInTheDocument(),
    );
  });

  it("lists only provider-backed project model presets", async () => {
    renderConsole("/models");
    expect(
      await screen.findByRole("heading", { name: "Models" }),
    ).toBeInTheDocument();
    expect(
      await screen.findByText("Claude Sonnet 4.6 (zero retention)"),
    ).toBeInTheDocument();
    expect(screen.getByText("project")).toBeInTheDocument();
    expect(screen.queryByText("Local deterministic")).not.toBeInTheDocument();
    expect(screen.getByText(/zero data retention/u)).toBeInTheDocument();
    // Provider secrets are write-only and never rendered.
    expect(document.body.textContent).not.toMatch(/OPENROUTER_API_KEY|apiKey/u);
  });

  it("prefills a new preset's price from the catalog and keeps what was typed", async () => {
    const user = userEvent.setup();
    const api = new DemoConsoleApi({ eventDelayMs: 60_000 });
    renderConsole("/models", api);
    await user.click(
      await screen.findByRole("button", { name: "Add model preset" }),
    );
    const dialog = within(
      await screen.findByRole("dialog", { name: "Add model preset" }),
    );
    await user.click(dialog.getByRole("combobox", { name: "Model" }));
    await user.click(
      await dialog.findByRole("option", { name: /Claude Sonnet 4\.6/u }),
    );
    expect(dialog.getByRole("textbox", { name: "Input" })).toHaveValue("3");
    expect(dialog.getByRole("textbox", { name: "Output" })).toHaveValue("15");

    await user.clear(dialog.getByRole("textbox", { name: "Output" }));
    expect(dialog.getByText(/Enter all four prices/u)).toBeInTheDocument();
    await user.type(dialog.getByRole("textbox", { name: "Output" }), "12.5");
    await user.clear(dialog.getByRole("textbox", { name: "Preset key" }));
    await user.type(
      dialog.getByRole("textbox", { name: "Preset key" }),
      "sonnet-negotiated-v1",
    );
    await user.click(dialog.getByRole("button", { name: "Add model preset" }));
    await screen.findByText("sonnet-negotiated-v1");
    const created = (await api.listModelPresets()).data.find(
      (preset) => preset.key === "sonnet-negotiated-v1",
    );
    expect(created?.price?.inputUsdPerMillion).toBe(3);
    expect(created?.price?.outputUsdPerMillion).toBe(12.5);
  });

  it("prefills a new preset's limits from the catalog and keeps what was typed", async () => {
    const user = userEvent.setup();
    const api = new DemoConsoleApi({ eventDelayMs: 60_000 });
    renderConsole("/models", api);
    await user.click(
      await screen.findByRole("button", { name: "Add model preset" }),
    );
    const dialog = within(
      await screen.findByRole("dialog", { name: "Add model preset" }),
    );
    await user.click(dialog.getByRole("combobox", { name: "Model" }));
    await user.click(
      await dialog.findByRole("option", { name: /Claude Sonnet 4\.6/u }),
    );
    const window = dialog.getByRole("textbox", { name: "Context window" });
    const output = dialog.getByRole("textbox", { name: "Output limit" });
    const prefix = dialog.getByRole("textbox", {
      name: "Prompt cache prefix limit",
    });
    expect(window).toHaveValue("200000");
    expect(output).toHaveValue("64000");
    expect(prefix).toHaveValue("");

    await user.clear(output);
    await user.type(output, "300000");
    expect(
      dialog.getByText(
        /output limit cannot be larger than the context window/u,
      ),
    ).toBeInTheDocument();
    await user.clear(output);
    await user.type(output, "32000");
    await user.type(prefix, "2500000");
    expect(
      dialog.getByText(/prompt cache prefix limit must be a whole number/u),
    ).toBeInTheDocument();
    await user.clear(prefix);
    await user.type(prefix, "800000");
    const ttlSelect = dialog.getByRole("combobox", {
      name: "Prompt cache lifetime",
    });
    expect(ttlSelect).toBeEnabled();
    await user.selectOptions(ttlSelect, "1h");
    await user.clear(dialog.getByRole("textbox", { name: "Preset key" }));
    await user.type(
      dialog.getByRole("textbox", { name: "Preset key" }),
      "sonnet-limited-v1",
    );
    await user.click(dialog.getByRole("button", { name: "Add model preset" }));
    await screen.findByText("sonnet-limited-v1");
    const created = (await api.listModelPresets()).data.find(
      (preset) => preset.key === "sonnet-limited-v1",
    );
    expect(created?.limits?.contextWindow).toBe(200_000);
    expect(created?.limits?.maxOutputTokens).toBe(32_000);
    expect(created?.limits?.maxPromptCachePrefixChars).toBe(800_000);
    expect(created?.limits?.promptCacheTtl).toBe("1h");
  });

  it("auto-selects Anthropic Messages for an Anthropic OpenRouter saved preset and unlocks 1-hour caching", async () => {
    const user = userEvent.setup();
    const api = new DemoConsoleApi({ eventDelayMs: 60_000 });
    renderConsole("/models", api);
    await user.click(
      await screen.findByRole("button", { name: "Add model preset" }),
    );
    const dialog = within(
      screen.getByRole("dialog", { name: "Add model preset" }),
    );
    await user.click(dialog.getByRole("combobox", { name: "Model" }));
    await user.click(
      await screen.findByRole("option", { name: /Preset: Anthropic BYOK/u }),
    );
    const apiFormat = dialog.getByRole("combobox", { name: "API format" });
    expect(apiFormat).toHaveValue("anthropic-messages");
    const ttl = dialog.getByRole("combobox", { name: "Prompt cache lifetime" });
    expect(ttl).toBeEnabled();
    await user.selectOptions(ttl, "1h");

    // Switching back to Responses disables the dropdown and resets the lifetime.
    await user.selectOptions(apiFormat, "responses");
    expect(ttl).toBeDisabled();
    expect(ttl).toHaveValue("");

    // Switching back to Anthropic Messages lets the user pick 1h and save.
    await user.selectOptions(apiFormat, "anthropic-messages");
    expect(ttl).toBeEnabled();
    await user.selectOptions(ttl, "1h");
    await user.clear(dialog.getByRole("textbox", { name: "Preset key" }));
    await user.type(
      dialog.getByRole("textbox", { name: "Preset key" }),
      "anthropic-byok-1h-v1",
    );
    await user.click(dialog.getByRole("button", { name: "Add model preset" }));
    await screen.findByText("anthropic-byok-1h-v1");
    const created = (await api.listModelPresets()).data.find(
      (preset) => preset.key === "anthropic-byok-1h-v1",
    );
    expect(created?.settings).toEqual({ apiFormat: "anthropic-messages" });
    expect(created?.limits?.promptCacheTtl).toBe("1h");
  });

  it("changes a preset's limits from its next run and lists their history", async () => {
    const user = userEvent.setup();
    const api = new DemoConsoleApi({ eventDelayMs: 60_000 });
    renderConsole("/models", api);
    await user.click(
      await screen.findByRole("button", {
        name: /Claude Sonnet 4\.6 \(zero retention\)/u,
      }),
    );
    const detail = within(
      screen.getByRole("dialog", {
        name: "Claude Sonnet 4.6 (zero retention)",
      }),
    );
    expect(await detail.findByText(/^No custom limits\./u)).toBeInTheDocument();
    await user.click(detail.getByRole("button", { name: "Set limits" }));
    await user.type(
      detail.getByRole("textbox", { name: "Context window" }),
      "250,000",
    );
    await user.type(
      detail.getByRole("textbox", { name: "Output limit" }),
      "128000",
    );
    await user.type(
      detail.getByRole("textbox", { name: "Prompt cache prefix limit" }),
      "800,000",
    );
    await user.click(detail.getByRole("button", { name: "Save limits" }));
    expect(
      await detail.findByText(
        "250,000 token context window · 128,000 token output limit · 800,000 char cached prefix.",
      ),
    ).toBeInTheDocument();
    const preset = (await api.listModelPresets()).data.find(
      (entry) => entry.key === "claude-sonnet-4-6-zdr-v1",
    );
    expect(preset?.limits?.contextWindow).toBe(250_000);
    expect(preset?.limits?.maxOutputTokens).toBe(128_000);
    expect(preset?.limits?.maxPromptCachePrefixChars).toBe(800_000);

    // Clearing limits restores defaults.
    await user.click(detail.getByRole("button", { name: "Change limits" }));
    expect(detail.getByRole("textbox", { name: "Context window" })).toHaveValue(
      "250000",
    );
    expect(
      detail.getByRole("textbox", { name: "Prompt cache prefix limit" }),
    ).toHaveValue("800000");
    await user.clear(detail.getByRole("textbox", { name: "Output limit" }));
    await user.clear(
      detail.getByRole("textbox", { name: "Prompt cache prefix limit" }),
    );
    await user.click(detail.getByRole("button", { name: "Save limits" }));
    expect(
      await detail.findByText(
        "250,000 token context window · model's output limit · 400,000 char cached prefix (default).",
      ),
    ).toBeInTheDocument();
    expect(await api.listModelPresetLimits(preset?.id ?? "")).toHaveLength(2);
  });

  it("duplicates a preset with the limits just saved on it", async () => {
    const user = userEvent.setup();
    const api = new DemoConsoleApi({ eventDelayMs: 60_000 });
    renderConsole("/models", api);
    await user.click(
      await screen.findByRole("button", {
        name: /Claude Sonnet 4\.6 \(zero retention\)/u,
      }),
    );
    const detail = within(
      screen.getByRole("dialog", {
        name: "Claude Sonnet 4.6 (zero retention)",
      }),
    );
    await user.click(await detail.findByRole("button", { name: "Set limits" }));
    await user.type(
      detail.getByRole("textbox", { name: "Context window" }),
      "150000",
    );
    await user.type(
      detail.getByRole("textbox", { name: "Prompt cache prefix limit" }),
      "800000",
    );
    await user.click(detail.getByRole("button", { name: "Save limits" }));
    await detail.findByText(
      "150,000 token context window · model's output limit · 800,000 char cached prefix.",
    );
    await user.click(
      detail.getByRole("button", { name: "Duplicate as new preset" }),
    );
    const dialog = within(
      await screen.findByRole("dialog", {
        name: "Duplicate “Claude Sonnet 4.6 (zero retention)”",
      }),
    );
    expect(dialog.getByRole("textbox", { name: "Context window" })).toHaveValue(
      "150000",
    );
    expect(dialog.getByRole("textbox", { name: "Output limit" })).toHaveValue(
      "",
    );
    expect(
      dialog.getByRole("textbox", { name: "Prompt cache prefix limit" }),
    ).toHaveValue("800000");
  });

  it("says a preset's price failed to load rather than that it has none", async () => {
    const user = userEvent.setup();
    const api = new DemoConsoleApi({ eventDelayMs: 60_000 });
    vi.spyOn(api, "listModelPresetPrices").mockRejectedValue(
      new Error("Price read failed"),
    );
    renderConsole("/models", api);
    await user.click(
      await screen.findByRole("button", {
        name: /Claude Sonnet 4\.6 \(zero retention\)/u,
      }),
    );
    const detail = within(
      screen.getByRole("dialog", {
        name: "Claude Sonnet 4.6 (zero retention)",
      }),
    );
    expect(await detail.findByText("Price read failed")).toBeInTheDocument();
    expect(detail.queryByText(/^No price/u)).toBeNull();
    expect(detail.queryByRole("button", { name: "Set price" })).toBeNull();
  });

  it("changes a preset's price and lists its history", async () => {
    const user = userEvent.setup();
    const api = new DemoConsoleApi({ eventDelayMs: 60_000 });
    renderConsole("/models", api);
    await user.click(
      await screen.findByRole("button", {
        name: /Claude Sonnet 4\.6 \(zero retention\)/u,
      }),
    );
    const detail = within(
      screen.getByRole("dialog", {
        name: "Claude Sonnet 4.6 (zero retention)",
      }),
    );
    expect(
      await detail.findByText(/\$3\.00 input · \$0\.30 cached/u, {
        selector: "p",
      }),
    ).toBeInTheDocument();
    await user.click(detail.getByRole("button", { name: "Change price" }));
    await user.clear(detail.getByRole("textbox", { name: "Output" }));
    await user.type(detail.getByRole("textbox", { name: "Output" }), "20");
    await user.click(detail.getByRole("button", { name: "Save price" }));
    expect(
      await detail.findByText(/\$20\.00 output, per one million tokens/u),
    ).toBeInTheDocument();
    const presets = (await api.listModelPresets()).data;
    const preset = presets.find(
      (entry) => entry.key === "claude-sonnet-4-6-zdr-v1",
    );
    expect(preset?.price?.outputUsdPerMillion).toBe(20);
    expect(await api.listModelPresetPrices(preset?.id ?? "")).toHaveLength(2);
  });

  it("clears an untouched price when the provider changes, and keeps a typed one", async () => {
    const user = userEvent.setup();
    renderConsole("/models", new DemoConsoleApi({ eventDelayMs: 60_000 }));
    await user.click(
      await screen.findByRole("button", { name: "Add model preset" }),
    );
    const dialog = within(
      await screen.findByRole("dialog", { name: "Add model preset" }),
    );
    const pickModel = async () => {
      await user.click(dialog.getByRole("combobox", { name: "Model" }));
      await user.click((await dialog.findAllByRole("option"))[0]!);
    };
    const provider = dialog.getByRole("combobox", {
      name: "Provider connection",
    });
    const otherProvider = (index: number) =>
      within(provider).getAllByRole("option")[index]!;
    const input = () => dialog.getByRole("textbox", { name: "Input" });

    await user.click(dialog.getByRole("combobox", { name: "Model" }));
    await user.click(
      await dialog.findByRole("option", { name: /Claude Sonnet 4\.6/u }),
    );
    expect(input()).toHaveValue("3");
    await user.selectOptions(provider, otherProvider(1));
    expect(input()).toHaveValue("");

    await user.type(input(), "1.5");
    await user.selectOptions(provider, otherProvider(0));
    expect(input()).toHaveValue("1.5");
    await pickModel();
    expect(input()).toHaveValue("1.5");
  });

  it("shows a whole run's usage in the session panel, and no price rather than $0", async () => {
    const sessionId = "session_01J5QTXE7W9M2R6C4A8K3N1P0V";
    const api = new DemoConsoleApi({ eventDelayMs: 60_000 });
    const totals = {
      modelCalls: 3,
      inputTokens: 100,
      cacheReadTokens: 2_000,
      cacheWriteTokens: 300,
      outputTokens: 40,
    };
    const usage = await api.getSessionUsage(sessionId);
    const partly: SessionUsage = {
      ...usage,
      ...totals,
      sessionCount: 2,
      costProvenance: "unpriced",
      costMicrounits: 12_500,
      unpricedCalls: 1,
      time: { ...usage.time, wallMs: 90_000, modelMs: 30_000, toolMs: 2_500 },
      byAgent: [
        {
          agentId: "agent_coordinator",
          agentName: "Coordinator",
          costByKind: null,
          sessionCount: 1,
          modelMs: 20_000,
          ...totals,
          modelCalls: 2,
          costMicrounits: 12_500,
          unpricedCalls: 0,
        },
        {
          agentId: "agent_worker",
          agentName: "Worker",
          costByKind: null,
          sessionCount: 1,
          modelMs: 10_000,
          ...totals,
          modelCalls: 1,
          costMicrounits: 0,
          unpricedCalls: 1,
        },
      ],
    };
    const getUsage = vi.spyOn(api, "getSessionUsage").mockResolvedValue(partly);
    const { unmount } = renderConsole(`/sessions/${sessionId}`, api);
    const panel = within(
      await screen.findByRole("complementary", { name: "Session details" }),
    );
    expect(await panel.findByText("Whole run")).toBeInTheDocument();
    expect(panel.getByText("$0.0125")).toBeInTheDocument();
    expect(
      panel.getByText(/1 of 3 model calls has no price/u),
    ).toBeInTheDocument();
    expect(
      panel.getByText(/This session and its delegates, 2 sessions/u),
    ).toBeInTheDocument();
    expect(panel.getByText(/2 calls · \$0\.0125/u)).toBeInTheDocument();
    expect(panel.getByText(/1 call · no price/u)).toBeInTheDocument();
    expect(panel.getByText("1 m 30 s")).toBeInTheDocument();
    unmount();

    getUsage.mockResolvedValue({
      ...partly,
      costMicrounits: 0,
      unpricedCalls: 3,
      byAgent: [],
      byModel: [],
    });
    renderConsole(`/sessions/${sessionId}`, api);
    const unpriced = within(
      await screen.findByRole("complementary", { name: "Session details" }),
    );
    const total = await unpriced.findByText("no price");
    expect(total).toHaveClass("panel-total");
    expect(
      unpriced.queryByText(/model calls? ha(s|ve) no price/u),
    ).not.toBeInTheDocument();
  });

  it("refreshes a whole run's usage with its session while the page is open", async () => {
    const sessionId = "session_01J5QTXE7W9M2R6C4A8K3N1P0V";
    const api = new DemoConsoleApi({ eventDelayMs: 60_000 });
    const usage = await api.getSessionUsage(sessionId);
    const getUsage = vi.spyOn(api, "getSessionUsage").mockResolvedValue({
      ...usage,
      modelCalls: 0,
      costMicrounits: 0,
      unpricedCalls: 0,
      byAgent: [],
      byModel: [],
    });
    const { queryClient } = renderConsole(`/sessions/${sessionId}`, api);
    const panel = within(
      await screen.findByRole("complementary", { name: "Session details" }),
    );
    const total = () =>
      panel.getByText("Whole run").parentElement?.querySelector(".panel-total");
    await waitFor(() => expect(total()).toHaveTextContent("—"));

    getUsage.mockResolvedValue({
      ...usage,
      modelCalls: 1,
      costMicrounits: 17_454,
      unpricedCalls: 0,
      byAgent: [],
      byModel: [],
    });
    await queryClient.invalidateQueries({ queryKey: ["session", sessionId] });
    await waitFor(() => expect(total()).toHaveTextContent("$0.0175"));
  });

  it("says a whole run's usage failed to load, and that a call without usage has no known cost", async () => {
    const user = userEvent.setup();
    const sessionId = "session_01J5QTXE7W9M2R6C4A8K3N1P0V";
    const api = new DemoConsoleApi({ eventDelayMs: 60_000 });
    const usage = await api.getSessionUsage(sessionId);
    const getUsage = vi
      .spyOn(api, "getSessionUsage")
      .mockRejectedValue(new Error("Usage read failed"));
    renderConsole(`/sessions/${sessionId}`, api);
    const panel = within(
      await screen.findByRole("complementary", { name: "Session details" }),
    );
    expect(await panel.findByText("Usage read failed")).toBeInTheDocument();

    getUsage.mockResolvedValue({
      ...usage,
      modelCalls: 1,
      inputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
      costMicrounits: 0,
      unpricedCalls: 0,
      costProvenance: "unavailable",
      byAgent: [],
      byModel: [],
    });
    await user.click(panel.getByRole("button", { name: "Try again" }));
    const whole = await panel.findByText("Whole run");
    expect(
      whole.parentElement?.querySelector(".panel-total"),
    ).toHaveTextContent("—");
  });

  it("refreshes a coordinator's whole run when its delegate finishes a model call", async () => {
    const sessionId = "session_01J5QTXE7W9M2R6C4A8K3N1P0V";
    const api = new DemoConsoleApi({ eventDelayMs: 60_000 });
    const usage = await api.getSessionUsage(sessionId);
    const counted = { ...usage, byAgent: [], byModel: [], unpricedCalls: 0 };
    const getUsage = vi
      .spyOn(api, "getSessionUsage")
      .mockResolvedValue({ ...counted, modelCalls: 1, costMicrounits: 1_000 });
    const connectEvents = vi.spyOn(api, "connectEvents");
    renderConsole(`/sessions/${sessionId}`, api);
    const panel = within(
      await screen.findByRole("complementary", { name: "Session details" }),
    );
    await panel.findByText("$0.0010");
    await waitFor(() => expect(connectEvents).toHaveBeenCalled());

    getUsage.mockResolvedValue({
      ...counted,
      modelCalls: 2,
      costMicrounits: 2_000,
    });
    connectEvents.mock.lastCall?.[0].onEvent({
      kind: "model.invocation_completed",
      aggregateId: "delegate-run",
      publicPayload: { sessionId: "delegate-session" },
    } as unknown as ProductEvent);
    expect(await panel.findByText("$0.0020")).toBeInTheDocument();
  });

  it("opens a model preset, duplicates it into a prefilled new preset, and archives it", async () => {
    const user = userEvent.setup();
    const api = new DemoConsoleApi({ eventDelayMs: 60_000 });
    renderConsole("/models", api);
    await user.click(
      await screen.findByRole("button", {
        name: /Claude Sonnet 4\.6 \(zero retention\)/u,
      }),
    );
    const detail = within(
      screen.getByRole("dialog", {
        name: "Claude Sonnet 4.6 (zero retention)",
      }),
    );
    expect(detail.getByText("claude-sonnet-4-6-zdr-v1")).toBeInTheDocument();
    expect(
      detail.getByText("OpenRouter primary · openrouter"),
    ).toBeInTheDocument();
    // Usage comes from the agents that pin the key.
    expect(
      detail.getByRole("link", { name: "Support operator" }),
    ).toBeInTheDocument();

    await user.click(
      detail.getByRole("button", { name: "Duplicate as new preset" }),
    );
    const duplicate = within(
      await screen.findByRole("dialog", {
        name: "Duplicate “Claude Sonnet 4.6 (zero retention)”",
      }),
    );
    expect(
      duplicate.getByDisplayValue("Claude Sonnet 4.6 (zero retention)"),
    ).toBeInTheDocument();
    expect(
      duplicate.getByDisplayValue("claude-sonnet-4-6-zero-retention-v1"),
    ).toBeInTheDocument();
    // The catalog answers the prefilled search and the source model is pinned.
    await waitFor(() =>
      expect(
        duplicate.getByRole("button", { name: "Add model preset" }),
      ).toBeEnabled(),
    );
    await user.click(
      duplicate.getByRole("button", { name: "Add model preset" }),
    );
    expect(
      await screen.findByText("claude-sonnet-4-6-zero-retention-v1"),
    ).toBeInTheDocument();
    const created = (await api.listModelPresets()).data.find(
      (preset) => preset.key === "claude-sonnet-4-6-zero-retention-v1",
    );
    expect(created?.routing).toEqual({
      zeroDataRetention: true,
      dataCollection: "deny",
      allowFallbacks: false,
      providerAllowlist: ["anthropic"],
    });

    await user.click(
      screen.getByRole("button", { name: /claude-sonnet-4-6-zdr-v1/u }),
    );
    await user.click(screen.getByRole("button", { name: "Archive preset" }));
    const confirm = within(
      screen.getByRole("dialog", {
        name: "Archive “Claude Sonnet 4.6 (zero retention)”?",
      }),
    );
    expect(confirm.getByText(/3 agents currently pin/u)).toBeInTheDocument();
    await user.click(confirm.getByRole("button", { name: "Archive preset" }));
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: /claude-sonnet-4-6-zdr-v1/u }),
      ).not.toBeInTheDocument(),
    );
    expect(
      (await api.listModelPresets()).data.map((preset) => preset.key),
    ).toEqual(["claude-sonnet-4-6-zero-retention-v1"]);
  });

  it("refuses to remove a provider connection while presets use it, then removes it", async () => {
    const user = userEvent.setup();
    const api = new DemoConsoleApi({ eventDelayMs: 60_000 });
    renderConsole("/models", api);
    await screen.findByText("OpenRouter primary");
    const providerRow = screen.getByText("OpenRouter primary").closest("tr")!;
    await user.click(
      within(providerRow).getByRole("button", { name: "Remove" }),
    );
    let confirm = within(
      screen.getByRole("dialog", { name: "Remove “OpenRouter primary”?" }),
    );
    await user.click(
      confirm.getByRole("button", { name: "Remove connection" }),
    );
    expect(
      await confirm.findByText(
        /1 model preset still routes through this connection/u,
      ),
    ).toBeInTheDocument();
    await user.click(confirm.getByRole("button", { name: "Cancel" }));

    await api.archiveModelPreset("45454545-4545-4545-8545-454545454545");
    await user.click(
      within(providerRow).getByRole("button", { name: "Remove" }),
    );
    confirm = within(
      screen.getByRole("dialog", { name: "Remove “OpenRouter primary”?" }),
    );
    await user.click(
      confirm.getByRole("button", { name: "Remove connection" }),
    );
    await waitFor(() =>
      expect(screen.queryByText("OpenRouter primary")).not.toBeInTheDocument(),
    );
    expect(
      (await api.listModelProviders()).map((provider) => provider.key),
    ).toEqual(["anthropic-primary", "xai-primary", "bedrock-primary"]);
  });

  it("adds and rotates a project-scoped OpenAI provider without rendering its key", async () => {
    class CatalogTrackingApi extends DemoConsoleApi {
      openAICatalogLoads = 0;
      lastPresetInput:
        Parameters<DemoConsoleApi["createModelPreset"]>[0] | undefined;
      override async listModelCatalog(providerId: string, search?: string) {
        const result = await super.listModelCatalog(providerId, search);
        if (result.providerType === "openai") this.openAICatalogLoads += 1;
        return result;
      }
      override async createModelPreset(
        input: Parameters<DemoConsoleApi["createModelPreset"]>[0],
      ) {
        this.lastPresetInput = input;
        return super.createModelPreset(input);
      }
    }
    const user = userEvent.setup();
    const api = new CatalogTrackingApi({ eventDelayMs: 60_000 });
    renderConsole("/models", api);
    await user.click(
      await screen.findByRole("button", { name: "Add provider" }),
    );
    const create = within(
      screen.getByRole("dialog", { name: "Add model provider" }),
    );
    expect(
      create.getByRole("option", { name: "xAI (Grok)" }),
    ).toBeInTheDocument();
    await user.selectOptions(create.getByLabelText("Provider type"), "openai");
    await user.type(
      create.getByLabelText(/^Connection key/u),
      "openai-primary",
    );
    await user.type(create.getByLabelText("Display name"), "OpenAI primary");
    await user.type(
      create.getByLabelText(/^API key/u),
      "sk-openai-secret-value",
    );
    await user.click(create.getByRole("button", { name: "Add provider" }));
    expect(await screen.findByText("OpenAI primary")).toBeInTheDocument();
    expect(document.body.textContent).not.toContain("sk-openai-secret-value");

    await user.click(screen.getByRole("button", { name: "Add model preset" }));
    const preset = within(
      screen.getByRole("dialog", { name: "Add model preset" }),
    );
    const openAIOption = preset.getByRole("option", {
      name: "OpenAI primary — openai",
    }) as HTMLOptionElement;
    await user.selectOptions(
      preset.getByLabelText("Provider connection"),
      openAIOption.value,
    );
    await waitFor(() => expect(api.openAICatalogLoads).toBeGreaterThan(0));
    const model = preset.getByRole("combobox", { name: /^Model/u });
    await user.click(model);
    await user.type(model, "gpt");
    await user.click(
      await preset.findByRole("option", { name: /GPT-5\.6 Terra/u }),
    );
    expect(preset.getByText(/^openai\/gpt-5\.6-terra/u)).toBeInTheDocument();
    expect(preset.getByLabelText("Text format")).toHaveValue("text");
    expect(preset.getByLabelText("Reasoning mode")).toHaveValue("standard");
    expect(preset.getByLabelText("Reasoning effort")).toHaveValue("medium");
    expect(preset.getByLabelText("Verbosity")).toHaveValue("medium");
    expect(preset.getByLabelText("Summary")).toHaveValue("auto");
    await user.selectOptions(preset.getByLabelText("Reasoning effort"), "none");
    await user.click(model);
    await user.clear(model);
    await user.type(model, "future");
    const unsupportedModel = await preset.findByRole("option", {
      name: /Future model/u,
    });
    expect(unsupportedModel).toHaveAttribute("aria-disabled", "true");
    await user.click(unsupportedModel);
    expect(preset.getByLabelText(/^Preset key/u)).toHaveValue(
      "gpt-5-6-terra-v1",
    );
    await user.clear(model);
    await user.type(model, "astra");
    await user.click(
      await preset.findByRole("option", { name: /GPT-6 Astra/u }),
    );
    expect(preset.getByLabelText(/^Preset key/u)).toHaveValue("gpt-6-astra-v1");
    expect(preset.getByLabelText("Reasoning effort")).toHaveValue("medium");
    expect(
      within(preset.getByLabelText("Reasoning effort")).queryByRole("option", {
        name: "none",
      }),
    ).not.toBeInTheDocument();

    await user.selectOptions(preset.getByLabelText("Reasoning mode"), "pro");
    await user.selectOptions(preset.getByLabelText("Reasoning effort"), "high");
    await user.selectOptions(preset.getByLabelText("Verbosity"), "low");
    await user.selectOptions(preset.getByLabelText("Summary"), "detailed");
    expect(
      preset.getByText(
        /Direct provider presets use their selected connection/u,
      ),
    ).toBeInTheDocument();
    expect(
      preset.queryByText("Routing and data policy"),
    ).not.toBeInTheDocument();
    await user.click(preset.getByRole("button", { name: "Add model preset" }));
    await waitFor(() =>
      expect(api.lastPresetInput?.model).toBe("openai/gpt-6-astra"),
    );
    await waitFor(() =>
      expect(api.lastPresetInput?.settings).toEqual({
        textFormat: "text",
        mode: "pro",
        effort: "high",
        verbosity: "low",
        summary: "detailed",
      }),
    );
    expect(
      await screen.findByText(
        /pro · high reasoning · low verbosity · detailed summary · text/u,
      ),
    ).toBeInTheDocument();

    const row = screen.getByText("OpenAI primary").closest("tr");
    expect(row).not.toBeNull();
    if (!row) throw new Error("Provider row was not rendered");
    await user.click(within(row).getByRole("button", { name: "Rotate key" }));
    const rotate = within(
      screen.getByRole("dialog", { name: "Rotate OpenAI primary key" }),
    );
    await user.type(
      rotate.getByLabelText(/^New API key/u),
      "sk-openai-rotated-value",
    );
    await user.click(rotate.getByRole("button", { name: "Rotate key" }));
    expect(await screen.findByText(/v2/u)).toBeInTheDocument();
    expect(document.body.textContent).not.toContain("sk-openai-rotated-value");
  });

  it("adds an OpenRouter EU provider whose presets keep OpenRouter routing controls", async () => {
    class EuTrackingApi extends DemoConsoleApi {
      lastPresetInput:
        Parameters<DemoConsoleApi["createModelPreset"]>[0] | undefined;
      override async createModelPreset(
        input: Parameters<DemoConsoleApi["createModelPreset"]>[0],
      ) {
        this.lastPresetInput = input;
        return super.createModelPreset(input);
      }
    }
    const user = userEvent.setup();
    const api = new EuTrackingApi({ eventDelayMs: 60_000 });
    renderConsole("/models", api);
    await user.click(
      await screen.findByRole("button", { name: "Add provider" }),
    );
    const create = within(
      screen.getByRole("dialog", { name: "Add model provider" }),
    );
    await user.selectOptions(
      create.getByLabelText("Provider type"),
      "openrouter-eu",
    );
    expect(create.getByLabelText("Provider type")).toHaveDisplayValue(
      "OpenRouter EU (Europe in-region routing)",
    );
    await user.type(create.getByLabelText(/^Connection key/u), "openrouter-eu");
    await user.type(create.getByLabelText("Display name"), "OpenRouter EU");
    await user.type(
      create.getByLabelText(/^API key/u),
      "sk-or-eu-secret-value",
    );
    await user.click(create.getByRole("button", { name: "Add provider" }));
    expect(await screen.findByText("OpenRouter EU")).toBeInTheDocument();
    expect(document.body.textContent).not.toContain("sk-or-eu-secret-value");

    await user.click(screen.getByRole("button", { name: "Add model preset" }));
    const preset = within(
      screen.getByRole("dialog", { name: "Add model preset" }),
    );
    const euOption = preset.getByRole("option", {
      name: "OpenRouter EU — openrouter-eu",
    }) as HTMLOptionElement;
    await user.selectOptions(
      preset.getByLabelText("Provider connection"),
      euOption.value,
    );
    const model = preset.getByRole("combobox", { name: /^Model/u });
    await user.click(model);
    await user.type(model, "mistral");
    await user.click(
      await preset.findByRole("option", { name: /Mistral Medium 3\.1/u }),
    );
    expect(
      preset.getByText(/^openrouter-eu\/mistralai\/mistral-medium-3\.1/u),
    ).toBeInTheDocument();
    expect(
      preset.queryByText(
        /Direct provider presets use their selected connection/u,
      ),
    ).not.toBeInTheDocument();
    await user.click(preset.getByText("Routing and data policy"));
    await user.selectOptions(
      preset.getByLabelText("Zero data retention"),
      "yes",
    );
    await user.click(preset.getByRole("button", { name: "Add model preset" }));
    await waitFor(() =>
      expect(api.lastPresetInput?.model).toBe(
        "openrouter-eu/mistralai/mistral-medium-3.1",
      ),
    );
    expect(api.lastPresetInput?.routing).toEqual({ zeroDataRetention: true });
    expect(api.lastPresetInput?.settings ?? null).toBeNull();
  });

  it("adds an Anthropic provider and saves capability-aware Claude settings", async () => {
    class AnthropicTrackingApi extends DemoConsoleApi {
      anthropicCatalogLoads = 0;
      lastPresetInput:
        Parameters<DemoConsoleApi["createModelPreset"]>[0] | undefined;
      override async listModelCatalog(providerId: string, search?: string) {
        const result = await super.listModelCatalog(providerId, search);
        if (result.providerType === "anthropic")
          this.anthropicCatalogLoads += 1;
        return result;
      }
      override async createModelPreset(
        input: Parameters<DemoConsoleApi["createModelPreset"]>[0],
      ) {
        this.lastPresetInput = input;
        return super.createModelPreset(input);
      }
    }
    const user = userEvent.setup();
    const api = new AnthropicTrackingApi({ eventDelayMs: 60_000 });
    renderConsole("/models", api);
    await user.click(
      await screen.findByRole("button", { name: "Add provider" }),
    );
    const create = within(
      screen.getByRole("dialog", { name: "Add model provider" }),
    );
    await user.selectOptions(
      create.getByLabelText("Provider type"),
      "anthropic",
    );
    await user.type(
      create.getByLabelText(/^Connection key/u),
      "anthropic-testing",
    );
    await user.type(create.getByLabelText("Display name"), "Anthropic testing");
    await user.type(create.getByLabelText(/^API key/u), "sk-ant-secret-value");
    await user.click(create.getByRole("button", { name: "Add provider" }));
    expect(await screen.findByText("Anthropic testing")).toBeInTheDocument();
    expect(document.body.textContent).not.toContain("sk-ant-secret-value");

    await user.click(screen.getByRole("button", { name: "Add model preset" }));
    const preset = within(
      screen.getByRole("dialog", { name: "Add model preset" }),
    );
    const providerOption = preset.getByRole("option", {
      name: "Anthropic testing — anthropic",
    }) as HTMLOptionElement;
    await user.selectOptions(
      preset.getByLabelText("Provider connection"),
      providerOption.value,
    );
    await waitFor(() => expect(api.anthropicCatalogLoads).toBeGreaterThan(0));
    const model = preset.getByRole("combobox", { name: /^Model/u });
    await user.click(model);
    await user.type(model, "sonnet");
    await user.click(
      await preset.findByRole("option", { name: /Claude Sonnet 5/u }),
    );
    expect(
      preset.getByText(/^anthropic\/claude-sonnet-5/u),
    ).toBeInTheDocument();
    expect(preset.getByLabelText("Thinking")).toHaveValue("adaptive");
    expect(preset.getByLabelText("Max tokens")).toHaveValue(20_000);
    expect(preset.getByLabelText("Effort")).toHaveValue("high");
    await user.selectOptions(preset.getByLabelText("Effort"), "xhigh");
    await user.clear(preset.getByLabelText("Max tokens"));
    await user.type(preset.getByLabelText("Max tokens"), "128001");
    expect(
      await preset.findByText(/cannot exceed 128,000/u),
    ).toBeInTheDocument();
    await user.clear(preset.getByLabelText("Max tokens"));
    await user.type(preset.getByLabelText("Max tokens"), "64000");
    await user.click(preset.getByRole("button", { name: "Add model preset" }));
    await waitFor(() =>
      expect(api.lastPresetInput?.settings).toEqual({
        thinking: "adaptive",
        maxTokens: 64_000,
        effort: "xhigh",
      }),
    );
    expect(
      await screen.findByText(
        /adaptive thinking · xhigh effort · 64,000 max tokens/u,
      ),
    ).toBeInTheDocument();
  });

  it("saves Grok reasoning settings and shows them in the model overview", async () => {
    class XAITrackingApi extends DemoConsoleApi {
      lastPresetInput:
        Parameters<DemoConsoleApi["createModelPreset"]>[0] | undefined;
      override async createModelPreset(
        input: Parameters<DemoConsoleApi["createModelPreset"]>[0],
      ) {
        this.lastPresetInput = input;
        return super.createModelPreset(input);
      }
    }
    const user = userEvent.setup();
    const api = new XAITrackingApi({ eventDelayMs: 60_000 });
    renderConsole("/models", api);
    await user.click(
      await screen.findByRole("button", { name: "Add model preset" }),
    );
    const preset = within(
      screen.getByRole("dialog", { name: "Add model preset" }),
    );
    const providerOption = preset.getByRole("option", {
      name: "xAI primary — xai",
    }) as HTMLOptionElement;
    await user.selectOptions(
      preset.getByLabelText("Provider connection"),
      providerOption.value,
    );
    const model = preset.getByRole("combobox", { name: /^Model/u });
    await user.click(model);
    await user.type(model, "grok");
    await user.click(await preset.findByRole("option", { name: /Grok 4\.6/u }));
    expect(preset.getByLabelText("Response format")).toHaveValue("text");
    expect(preset.getByLabelText("Reasoning effort")).toHaveValue("high");
    expect(
      preset.getByText(/Tools and the system prompt are configured/u),
    ).toBeInTheDocument();
    await user.selectOptions(preset.getByLabelText("Reasoning effort"), "low");
    await user.click(preset.getByRole("button", { name: "Add model preset" }));
    await waitFor(() =>
      expect(api.lastPresetInput?.settings).toEqual({
        textFormat: "text",
        effort: "low",
      }),
    );
    expect(
      await screen.findByText(/low reasoning · text response/u),
    ).toBeInTheDocument();
  });

  it("creates an API key and shows its secret only in the acknowledgement dialog", async () => {
    const user = userEvent.setup();
    const { api } = renderConsole("/api-keys");
    const createKey = vi.spyOn(api, "createApiKey");
    await user.click(
      await screen.findByRole("button", { name: "Create API key" }),
    );
    // The page names the project's OAO MCP endpoint for external agents.
    expect(
      screen.getByText(/^http:\/\/[^ ]+\/v1\/projects\/[0-9a-f-]{36}\/mcp$/u),
    ).toBeInTheDocument();
    const create = within(
      screen.getByRole("dialog", { name: "Create API key" }),
    );
    await user.type(create.getByLabelText("Name"), "Session integration");
    // A new key works only in this project unless widened on purpose.
    expect(create.getByLabelText("Access")).toHaveValue("project");
    expect(
      create.getByRole("checkbox", { name: /^agent:write/u }),
    ).not.toBeChecked();
    expect(
      create.getByRole("checkbox", { name: /^session:write/u }),
    ).toBeChecked();
    const scopeCheckboxes = create.getAllByRole("checkbox");
    expect(scopeCheckboxes).toHaveLength(AUTHORIZATION_SCOPE_CATALOG.length);
    for (const [index, [scope]] of AUTHORIZATION_SCOPE_CATALOG.entries()) {
      const checkbox = scopeCheckboxes[index]!;
      expect(checkbox).toHaveAccessibleName(new RegExp(`^${scope}\\b`, "u"));
      if (!(checkbox as HTMLInputElement).checked) fireEvent.click(checkbox);
    }
    await user.click(create.getByRole("button", { name: "Create API key" }));
    expect(createKey).toHaveBeenCalledWith({
      name: "Session integration",
      scopes: expect.arrayContaining(
        AUTHORIZATION_SCOPE_CATALOG.map(([scope]) => scope),
      ),
      access: "project",
    });
    expect(createKey.mock.calls[0]?.[0].scopes).toHaveLength(
      AUTHORIZATION_SCOPE_CATALOG.length,
    );

    const save = within(screen.getByRole("dialog", { name: "Save API key" }));
    expect(save.getByRole("alert")).toHaveTextContent("Shown only once");
    expect(
      (save.getByLabelText("API key secret") as HTMLInputElement).value,
    ).toMatch(/^oao_/u);
    await user.click(save.getByRole("button", { name: "I’ve saved it" }));
    const row = (await screen.findByText("Session integration")).closest("tr")!;
    expect(within(row).getByText("This project")).toBeInTheDocument();
    expect(screen.queryByLabelText("API key secret")).not.toBeInTheDocument();
  });

  it("clears credentials on a provider change and checks boxd networking", async () => {
    const user = userEvent.setup();
    const { api } = renderConsole("/sandbox-providers");
    await user.click(
      await screen.findByRole("button", { name: "Add sandbox provider" }),
    );
    const dialog = within(
      screen.getByRole("dialog", { name: "Add sandbox provider" }),
    );
    await user.type(dialog.getByLabelText("Daytona API key"), "previous-key");
    await user.selectOptions(dialog.getByLabelText("Provider"), "boxd");
    expect(dialog.getByLabelText("boxd API key")).toHaveValue("");
    await user.type(dialog.getByLabelText("Connection key"), "boxd-main");
    await user.type(dialog.getByLabelText("Display name"), "boxd main");
    await user.type(dialog.getByLabelText("boxd API key"), "boxd-test-secret");
    const region = dialog.getByLabelText("Region");
    expect(region).toHaveValue("fra");
    await user.selectOptions(region, "nyc");
    const cidrs = dialog.getByLabelText("Allowed CIDRs");
    await user.type(cidrs, "10.0.0.0/8");
    const add = dialog.getByRole("button", { name: "Add provider" });
    expect(add).toBeDisabled();
    await user.clear(cidrs);
    await user.click(add);
    expect(await screen.findByText("boxd main")).toBeInTheDocument();
    expect(document.body.textContent).not.toContain("boxd-test-secret");
    expect(
      (await api.listSandboxProviders()).data.find(
        (entry) => entry.key === "boxd-main",
      ),
    ).toMatchObject({ providerType: "boxd", target: "nyc" });
    const row = within(screen.getByText("boxd main").closest("tr")!);
    expect(row.getByText("New York, United States (US)")).toBeInTheDocument();
    await user.click(row.getByRole("button", { name: "Configure" }));
    const edit = within(
      screen.getByRole("dialog", { name: "Configure boxd main" }),
    );
    expect(edit.getByLabelText("Region")).toHaveValue("nyc");
    await user.selectOptions(edit.getByLabelText("Region"), "fra");
    expect(
      edit.getByText(/Start a new thread after saving/u),
    ).toBeInTheDocument();
    await user.click(edit.getByRole("button", { name: "Save changes" }));
    expect(await row.findByText("Frankfurt, Germany (EU)")).toBeInTheDocument();
  });

  it("adds a project sandbox provider without redisplaying its secret", async () => {
    const user = userEvent.setup();
    renderConsole("/sandbox-providers");
    expect(
      await screen.findByRole("heading", { name: "Sandbox providers" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: "Sandbox providers" }),
    ).toBeInTheDocument();
    await user.click(
      screen.getByRole("button", { name: "Add sandbox provider" }),
    );
    const dialog = within(
      screen.getByRole("dialog", { name: "Add sandbox provider" }),
    );
    expect(dialog.getByLabelText("Provider")).toHaveValue("daytona");
    await user.type(dialog.getByLabelText("Connection key"), "daytona-eu");
    await user.type(dialog.getByLabelText("Display name"), "Daytona EU");
    await user.type(
      dialog.getByLabelText("Daytona API key"),
      "daytona-secret-value",
    );
    await user.type(dialog.getByLabelText("Target preference"), "eu");
    await user.type(
      dialog.getByLabelText("Allowed domains"),
      "api.example.com",
    );
    await user.click(dialog.getByRole("button", { name: "Add provider" }));
    expect(await screen.findByText("Daytona EU")).toBeInTheDocument();
    expect(document.body.textContent).not.toContain("daytona-secret-value");
  });

  it("creates an event webhook and shows its generated signing secret only once", async () => {
    const user = userEvent.setup();
    const api = new DemoConsoleApi({ eventDelayMs: 60_000 });
    const create = vi.spyOn(api, "createEventWebhook");
    renderConsole("/event-webhooks", api);
    expect(
      await screen.findByRole("heading", { name: "Webhooks" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Webhooks" })).toBeInTheDocument();
    const seeded = (await screen.findByText("Convex receiver")).closest("tr")!;
    expect(within(seeded).getByText("run.*")).toBeInTheDocument();
    expect(within(seeded).getByText("message.created")).toBeInTheDocument();
    expect(
      within(seeded).getByText("Includes message text"),
    ).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Add webhook" }));
    const dialog = within(screen.getByRole("dialog", { name: "Add webhook" }));
    const secret = (
      dialog.getByLabelText("Generated signing secret") as HTMLInputElement
    ).value;
    expect(secret).toMatch(/^whsec_[A-Za-z0-9+/]{43}=$/u);
    expect(
      dialog.getByText("Save this secret now. OAO will not show it again."),
    ).toBeInTheDocument();
    await user.click(dialog.getByRole("button", { name: "Copy secret" }));
    await expect(navigator.clipboard.readText()).resolves.toBe(secret);
    expect(dialog.getByRole("button", { name: "Copied" })).toBeInTheDocument();

    await user.click(
      dialog.getByRole("radio", { name: /^Use my own secret/u }),
    );
    await user.type(dialog.getByLabelText("Your signing secret"), "whsec_bad");
    expect(
      dialog.getByText(
        "Use whsec_ followed by the base64 encoding of 24 to 64 random bytes.",
      ),
    ).toBeInTheDocument();
    await user.click(
      dialog.getByRole("radio", { name: /^Generate a secret/u }),
    );
    expect(dialog.getByLabelText("Generated signing secret")).toHaveValue(
      secret,
    );

    await user.type(dialog.getByLabelText("Name"), "Convex staging");
    await user.type(
      dialog.getByLabelText("Endpoint URL"),
      "https://staging.convex.site/oao/events",
    );
    await user.click(dialog.getByRole("radio", { name: /^Selected events/u }));
    const submit = dialog.getByRole("button", { name: "Create webhook" });
    expect(submit).toBeDisabled();
    await user.click(dialog.getByRole("checkbox", { name: /^Tool calls/u }));
    await user.type(dialog.getByLabelText("Exact event kinds"), "run.bogus");
    expect(
      dialog.getByText(/Unknown event kind: run\.bogus/u),
    ).toBeInTheDocument();
    await user.clear(dialog.getByLabelText("Exact event kinds"));
    await user.type(
      dialog.getByLabelText("Exact event kinds"),
      "message.created",
    );
    expect(
      dialog.getByRole("checkbox", { name: /^Include message content/u }),
    ).not.toBeChecked();
    expect(
      dialog.getByText(
        "Sends message text to this endpoint. Only enable it for receivers you control.",
      ),
    ).toBeInTheDocument();
    await user.click(submit);

    const row = (await screen.findByText("Convex staging")).closest("tr")!;
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(create).toHaveBeenCalledWith({
      displayName: "Convex staging",
      endpointUrl: "https://staging.convex.site/oao/events",
      signingSecret: secret,
      eventKinds: ["tool_call.*", "message.created"],
      includeMessageContent: false,
      deliverFrom: "now",
    });
    expect(within(row).getByText("tool_call.*")).toBeInTheDocument();
    expect(within(row).getByText("No message text")).toBeInTheDocument();
    expect(within(row).getByText("version 1")).toBeInTheDocument();
    expect(within(row).getByText("active")).toBeInTheDocument();
    expect(screen.queryByDisplayValue(secret)).not.toBeInTheDocument();
    expect(document.body.innerHTML).not.toContain(secret.slice(6));
  });

  it("disables, re-enables, rotates, and deletes an event webhook", async () => {
    const user = userEvent.setup();
    const api = new DemoConsoleApi({ eventDelayMs: 60_000 });
    const rotate = vi.spyOn(api, "rotateEventWebhookCredential");
    renderConsole("/event-webhooks", api);
    const row = (await screen.findByText("Convex receiver")).closest("tr")!;
    expect(within(row).getByText("active")).toBeInTheDocument();

    await user.click(within(row).getByRole("button", { name: "Disable" }));
    expect(
      await within(row).findByText("Disabled by a user"),
    ).toBeInTheDocument();
    expect(within(row).getByText("disabled")).toBeInTheDocument();
    await user.click(within(row).getByRole("button", { name: "Enable" }));
    expect(await within(row).findByText("active")).toBeInTheDocument();
    expect(
      within(row).queryByText("Disabled by a user"),
    ).not.toBeInTheDocument();

    await user.click(
      within(row).getByRole("button", { name: "Rotate secret" }),
    );
    let dialog = within(
      screen.getByRole("dialog", { name: "Rotate secret for Convex receiver" }),
    );
    const secret = (
      dialog.getByLabelText("Generated signing secret") as HTMLInputElement
    ).value;
    expect(secret).toMatch(/^whsec_/u);
    expect(
      dialog.getByText("Save this secret now. OAO will not show it again."),
    ).toBeInTheDocument();
    expect(
      dialog.getByRole("radio", {
        name: /^Keep the previous secret valid for 24 hours/u,
      }),
    ).toBeChecked();
    await user.click(dialog.getByRole("button", { name: "Rotate secret" }));
    expect(await within(row).findByText("version 2")).toBeInTheDocument();
    expect(
      within(row).getByText(/Previous secret valid until/u),
    ).toBeInTheDocument();
    expect(rotate).toHaveBeenLastCalledWith(
      "99999999-9999-4999-8999-999999999999",
      { signingSecret: secret, previousCredentialTtlSeconds: 86_400 },
    );
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.queryByDisplayValue(secret)).not.toBeInTheDocument();
    expect(document.body.innerHTML).not.toContain(secret.slice(6));

    await user.click(
      within(row).getByRole("button", { name: "Rotate secret" }),
    );
    dialog = within(
      screen.getByRole("dialog", { name: "Rotate secret for Convex receiver" }),
    );
    const replacement = (
      dialog.getByLabelText("Generated signing secret") as HTMLInputElement
    ).value;
    expect(replacement).not.toBe(secret);
    await user.click(
      dialog.getByRole("radio", {
        name: /^Revoke the previous secret immediately/u,
      }),
    );
    await user.click(dialog.getByRole("button", { name: "Rotate secret" }));
    expect(await within(row).findByText("version 3")).toBeInTheDocument();
    expect(
      within(row).queryByText(/Previous secret valid until/u),
    ).not.toBeInTheDocument();
    expect(rotate).toHaveBeenLastCalledWith(
      "99999999-9999-4999-8999-999999999999",
      { signingSecret: replacement, previousCredentialTtlSeconds: 0 },
    );
    expect(document.body.innerHTML).not.toContain(replacement.slice(6));

    await user.click(within(row).getByRole("button", { name: "Delete" }));
    const confirm = within(
      screen.getByRole("dialog", { name: "Delete “Convex receiver”?" }),
    );
    await user.click(confirm.getByRole("button", { name: "Delete webhook" }));
    await waitFor(() =>
      expect(screen.queryByText("Convex receiver")).not.toBeInTheDocument(),
    );
    expect(await screen.findByText("No webhooks")).toBeInTheDocument();
    expect((await api.listEventWebhooks()).data).toEqual([]);
  });

  it("edits an event webhook and surfaces endpoint validation errors", async () => {
    const user = userEvent.setup();
    const api = new DemoConsoleApi({ eventDelayMs: 60_000 });
    const update = vi.spyOn(api, "updateEventWebhook");
    renderConsole("/event-webhooks", api);
    const row = (await screen.findByText("Convex receiver")).closest("tr")!;
    await user.click(within(row).getByRole("button", { name: "Edit" }));
    const dialog = within(
      screen.getByRole("dialog", { name: "Edit Convex receiver" }),
    );
    const save = dialog.getByRole("button", { name: "Save changes" });
    expect(save).toBeDisabled();
    expect(dialog.getByRole("checkbox", { name: /^Runs/u })).toBeChecked();
    expect(dialog.getByLabelText("Exact event kinds")).toHaveValue(
      "message.created",
    );
    expect(dialog.getByText("Message text leaves OAO")).toBeInTheDocument();
    expect(
      dialog.queryByLabelText("Generated signing secret"),
    ).not.toBeInTheDocument();

    const endpoint = dialog.getByLabelText("Endpoint URL");
    await user.clear(endpoint);
    await user.type(endpoint, "http://hooks.example.com/oao");
    expect(dialog.getByText("Endpoint must use HTTPS.")).toBeInTheDocument();
    expect(save).toBeDisabled();
    // A production server rejects plain HTTP even for a local receiver.
    await user.clear(endpoint);
    await user.type(endpoint, "http://127.0.0.1:3211/oao");
    expect(dialog.getByText("Endpoint must use HTTPS.")).toBeInTheDocument();
    expect(save).toBeDisabled();

    await user.clear(endpoint);
    await user.type(endpoint, "https://127.0.0.1/oao/events");
    await user.click(save);
    expect(
      await dialog.findByText(
        "Webhook endpoint must not target a private network",
      ),
    ).toBeInTheDocument();

    await user.clear(endpoint);
    await user.type(endpoint, "https://example.convex.site/oao/events/v2");
    await user.click(dialog.getByRole("radio", { name: /^All events/u }));
    await user.click(
      dialog.getByRole("checkbox", { name: /^Include message content/u }),
    );
    expect(
      dialog.queryByText("Message text leaves OAO"),
    ).not.toBeInTheDocument();
    await user.click(save);
    expect(
      await within(row).findByText("https://example.convex.site/oao/events/v2"),
    ).toBeInTheDocument();
    expect(within(row).getByText("All events")).toBeInTheDocument();
    expect(within(row).getByText("No message text")).toBeInTheDocument();
    expect(update).toHaveBeenLastCalledWith(
      "99999999-9999-4999-8999-999999999999",
      {
        endpointUrl: "https://example.convex.site/oao/events/v2",
        eventKinds: null,
        includeMessageContent: false,
      },
    );
  });

  it("accepts a plain HTTP receiver when the server allows private-network endpoints", async () => {
    const user = userEvent.setup();
    const api = new DemoConsoleApi({
      eventDelayMs: 60_000,
      privateNetworkEndpointsAllowed: true,
    });
    const update = vi.spyOn(api, "updateEventWebhook");
    renderConsole("/event-webhooks", api);
    const row = (await screen.findByText("Convex receiver")).closest("tr")!;
    await user.click(within(row).getByRole("button", { name: "Edit" }));
    const dialog = within(
      screen.getByRole("dialog", { name: "Edit Convex receiver" }),
    );
    const endpoint = dialog.getByLabelText("Endpoint URL");
    await user.clear(endpoint);
    await user.type(endpoint, "ftp://127.0.0.1/oao");
    expect(
      dialog.getByText("Endpoint must use HTTP or HTTPS."),
    ).toBeInTheDocument();
    await user.clear(endpoint);
    await user.type(endpoint, "http://127.0.0.1:3211/oao/events");
    expect(dialog.queryByText(/Endpoint must use/u)).not.toBeInTheDocument();
    await user.click(dialog.getByRole("button", { name: "Save changes" }));
    await waitFor(() =>
      expect(update).toHaveBeenCalledWith(expect.any(String), {
        endpointUrl: "http://127.0.0.1:3211/oao/events",
      }),
    );
  });

  it("edits other settings of a stored HTTP webhook on a production server", async () => {
    const user = userEvent.setup();
    const api = new DemoConsoleApi({ eventDelayMs: 60_000 });
    const [seeded] = (await api.listEventWebhooks()).data;
    const stored = {
      ...seeded!,
      endpointUrl: "http://127.0.0.1:3211/oao/events",
    };
    vi.spyOn(api, "listEventWebhooks").mockResolvedValue({
      data: [stored],
      credentialEncryptionConfigured: true,
      privateNetworkEndpointsAllowed: false,
    });
    const update = vi
      .spyOn(api, "updateEventWebhook")
      .mockResolvedValue({ ...stored, displayName: "Local receiver" });
    renderConsole("/event-webhooks", api);
    const row = (await screen.findByText("Convex receiver")).closest("tr")!;
    await user.click(within(row).getByRole("button", { name: "Edit" }));
    const dialog = within(
      screen.getByRole("dialog", { name: "Edit Convex receiver" }),
    );
    expect(dialog.queryByText(/Endpoint must use/u)).not.toBeInTheDocument();
    const name = dialog.getByLabelText("Name");
    await user.clear(name);
    await user.type(name, "Local receiver");
    await user.click(dialog.getByRole("button", { name: "Save changes" }));
    await waitFor(() =>
      expect(update).toHaveBeenCalledWith(stored.id, {
        displayName: "Local receiver",
      }),
    );
    // Changing the endpoint validates it against the server's rules again.
    await user.click(within(row).getByRole("button", { name: "Edit" }));
    const again = within(screen.getByRole("dialog", { name: /^Edit /u }));
    const endpoint = again.getByLabelText("Endpoint URL");
    await user.clear(endpoint);
    await user.type(endpoint, "http://127.0.0.1:3212/oao/events");
    expect(again.getByText("Endpoint must use HTTPS.")).toBeInTheDocument();
  });

  it("blocks webhook creation until credential encryption is configured", async () => {
    const api = new DemoConsoleApi({ eventDelayMs: 60_000 });
    vi.spyOn(api, "listEventWebhooks").mockResolvedValue({
      data: [],
      credentialEncryptionConfigured: false,
      privateNetworkEndpointsAllowed: false,
    });
    renderConsole("/event-webhooks", api);
    expect(
      await screen.findByText("Encryption key required"),
    ).toBeInTheDocument();
    expect(screen.getByText("No webhooks")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add webhook" })).toBeDisabled();
  });

  it("adds S3-compatible workspace storage without redisplaying credentials", async () => {
    const user = userEvent.setup();
    renderConsole("/storage-providers");
    expect(
      await screen.findByRole("heading", { name: "Storage providers" }),
    ).toBeInTheDocument();
    await user.click(
      screen.getByRole("button", { name: "Add storage provider" }),
    );
    const dialog = within(
      screen.getByRole("dialog", { name: "Add storage provider" }),
    );
    await user.type(dialog.getByLabelText("Connection key"), "workspace-eu");
    await user.type(dialog.getByLabelText("Display name"), "Workspace EU");
    await user.type(
      dialog.getByLabelText("S3-compatible endpoint"),
      "https://objects.example.test",
    );
    await user.clear(dialog.getByLabelText("Region"));
    await user.type(dialog.getByLabelText("Region"), "eu-test-1");
    await user.type(dialog.getByLabelText("Bucket"), "oao-workspaces");
    await user.type(dialog.getByLabelText("Access key ID"), "access-key-value");
    await user.type(
      dialog.getByLabelText("Secret access key"),
      "secret-access-key-value",
    );
    await user.click(dialog.getByRole("button", { name: "Add provider" }));
    expect(await screen.findByText("Workspace EU")).toBeInTheDocument();
    expect(screen.getByText("oao-workspaces")).toBeInTheDocument();
    expect(document.body.textContent).not.toContain("access-key-value");
    expect(document.body.textContent).not.toContain("secret-access-key-value");
  });

  it("browses a storage provider's folders and files from settings", async () => {
    const user = userEvent.setup();
    const api = new DemoConsoleApi({ eventDelayMs: 60_000 });
    await api.createStorageProvider({
      key: "workspace-eu",
      displayName: "Workspace EU",
      providerType: "s3",
      endpoint: "https://objects.example.test",
      region: "eu-test-1",
      bucket: "oao-workspaces",
      prefix: "oao",
      forcePathStyle: false,
      setDefault: true,
      accessKeyId: "access-key-value",
      secretAccessKey: "secret-access-key-value",
    });
    renderConsole("/storage-providers", api);
    await user.click(await screen.findByRole("link", { name: "Workspace EU" }));
    expect(
      await screen.findByRole("heading", { name: "Workspace EU" }),
    ).toBeInTheDocument();
    expect(
      await screen.findByRole("link", { name: "run-files/" }),
    ).toBeInTheDocument();
    await user.click(screen.getByRole("link", { name: "workspace-backups/" }));
    await user.click(await screen.findByRole("link", { name: "threads/" }));
    await user.click(
      await screen.findByRole("link", { name: "thread-demo-0001/" }),
    );
    expect(await screen.findByText("workspace.tar.gz")).toBeInTheDocument();
    expect(screen.getByText("1.1 MiB")).toBeInTheDocument();
    expect(screen.getByText("workspace.manifest.json")).toBeInTheDocument();
  });

  it("highlights the linked object when arriving from a session file", async () => {
    const api = new DemoConsoleApi({ eventDelayMs: 60_000 });
    const provider = await api.createStorageProvider({
      key: "workspace-eu",
      displayName: "Workspace EU",
      providerType: "s3",
      endpoint: null,
      region: "eu-test-1",
      bucket: "oao-workspaces",
      prefix: null,
      forcePathStyle: false,
      setDefault: true,
      accessKeyId: "access-key-value",
      secretAccessKey: "secret-access-key-value",
    });
    renderConsole(
      `/storage-providers/${provider.id}?prefix=${encodeURIComponent(
        "workspace-backups/threads/thread-demo-0001/",
      )}&highlight=workspace.tar.gz`,
      api,
    );
    expect(await screen.findByText("workspace.tar.gz")).toBeInTheDocument();
    expect(screen.getByText("selected")).toBeInTheDocument();
    const highlighted = screen
      .getByText("workspace.tar.gz")
      .closest("tr") as HTMLElement;
    expect(highlighted.className).toContain("storage-row--highlight");
  });

  it("publishes a boxd preset with the selected browser capability", async () => {
    const user = userEvent.setup();
    const api = new DemoConsoleApi({ eventDelayMs: 60000 });
    await api.createStorageProvider({
      key: "workspace-eu",
      displayName: "Workspace EU",
      providerType: "s3",
      endpoint: "https://objects.example.test",
      region: "eu-test-1",
      bucket: "oao-workspaces",
      prefix: "oao",
      forcePathStyle: false,
      setDefault: true,
      accessKeyId: "access-key-value",
      secretAccessKey: "secret-access-key-value",
    });
    const provider = await api.createSandboxProvider({
      key: "boxd-main",
      displayName: "boxd",
      providerType: "boxd",
      target: "fra",
      apiKey: "secret-test-key",
      restrictedEgress: { allowedDomains: [], allowedCidrs: [] },
    });
    const preset = (await api.listSandboxSnapshots(provider.id)).data[0]!;
    expect(preset.providerType).toBe("boxd");
    renderConsole("/agents/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", api);
    await openSection(user, "Sandbox policy");
    await user.selectOptions(
      await screen.findByLabelText("Sandbox provider"),
      provider.key,
    );
    expect(
      screen.getByRole("option", { name: /boxd · boxd · Frankfurt/u }),
    ).toBeInTheDocument();
    await screen.findByRole("option", { name: /boxd Linux · 1 CPU/u });
    await user.selectOptions(
      screen.getByLabelText("boxd machine preset"),
      preset.id,
    );
    expect(
      screen.getByRole("checkbox", { name: /^Browser session/u }),
    ).toBeChecked();
    expect(
      screen.queryByText(/Browser tools are unavailable/u),
    ).not.toBeInTheDocument();
    const retention = screen.getByLabelText("Sandbox retention (minutes)");
    expect(retention).toHaveValue("");
    await user.type(retention, "0");
    await user.click(
      screen.getByRole("button", { name: "Publish new version" }),
    );
    expect(await screen.findByText("Version 4")).toBeInTheDocument();
    const updated = await api.getAgent("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
    expect(updated.versions[0]?.config.sandbox).toMatchObject({
      provider: provider.key,
      snapshotId: preset.id,
      retentionMinutes: 0,
      capabilities: ["filesystem_read", "filesystem_write", "shell", "browser"],
    });
  });

  it("publishes the selected Daytona snapshot and exact tool capabilities", async () => {
    const user = userEvent.setup();
    const api = new DemoConsoleApi({ eventDelayMs: 60_000 });
    renderConsole("/agents/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", api);
    await openSection(user, "Sandbox policy");
    const provider = await screen.findByLabelText("Sandbox provider");
    expect(provider).toHaveValue("daytona-primary");
    const snapshot = await screen.findByLabelText("Daytona snapshot");
    await user.selectOptions(snapshot, "78787878-7878-4787-8787-787878787878");
    const shell = screen.getByRole("checkbox", {
      name: /^Shell and search/u,
    });
    expect(shell).toBeChecked();
    await user.click(shell);
    await user.click(
      screen.getByRole("button", { name: "Publish new version" }),
    );
    expect(await screen.findByText("Version 4")).toBeInTheDocument();
    const updated = await api.getAgent("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
    expect(updated.versions[0]?.config.sandbox).toMatchObject({
      provider: "daytona-primary",
      snapshotId: "78787878-7878-4787-8787-787878787878",
      capabilities: ["filesystem_read", "filesystem_write", "browser"],
    });
  });

  it("authors rich tool schemas in the immutable version editor", async () => {
    const user = userEvent.setup();
    const api = new DemoConsoleApi({ eventDelayMs: 60_000 });
    renderConsole("/agents/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", api);
    await openSection(user, "Sandbox policy");
    await screen.findByRole("option", { name: /daytona-small/u });
    await user.selectOptions(
      await screen.findByLabelText("Daytona snapshot"),
      "78787878-7878-4787-8787-787878787878",
    );
    const tools = [
      {
        schemaVersion: 1,
        name: "lookup_customer",
        description: "Look up one customer.",
        owner: "caller",
        approval: "always",
        inputSchema: {
          type: "object",
          properties: {
            customer: {
              type: "string",
              description: "Customer id or exact name.",
              minLength: 1,
            },
          },
          required: ["customer"],
          additionalProperties: false,
        },
        outputSchema: {
          type: "object",
          properties: {},
          required: [],
          additionalProperties: true,
        },
      },
    ];
    // Tool authoring lives behind modals; the bulk JSON editor takes a paste.
    await user.click(screen.getByRole("button", { name: "Edit JSON" }));
    fireEvent.change(await screen.findByLabelText("Tool definitions (JSON)"), {
      target: { value: JSON.stringify(tools, null, 2) },
    });
    await user.click(screen.getByRole("button", { name: "Apply tools" }));
    // The Tools panel is collapsed by default; the applied tool shows once
    // it is expanded, with highlighted schema JSON.
    expect(
      screen.queryByRole("button", { name: /^lookup_customer/u }),
    ).not.toBeInTheDocument();
    const toolsToggle = screen.getByRole("button", { name: "Tools" });
    expect(toolsToggle).toHaveAttribute("aria-expanded", "false");
    await user.click(toolsToggle);
    const toolRow = screen.getByRole("button", { name: /^lookup_customer/u });
    await user.click(toolRow);
    const schemaTokens = within(
      screen.getByLabelText("Input schema for lookup_customer"),
    ).getAllByText('"customer"');
    expect(
      schemaTokens.some((token) => token.classList.contains("jt-key")),
    ).toBe(true);
    await user.click(
      screen.getByRole("button", { name: "Publish new version" }),
    );
    expect(await screen.findByText("Version 4")).toBeInTheDocument();
    const updated = await api.getAgent("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
    const inputSchema = updated.versions[0]?.config.tools[0]?.inputSchema as {
      readonly properties?: unknown;
    };
    expect(inputSchema.properties).toMatchObject({
      customer: {
        description: "Customer id or exact name.",
        minLength: 1,
      },
    });
  });

  it("offers OAO's own MCP server in every project without a connection", async () => {
    const user = userEvent.setup();
    const api = new DemoConsoleApi({ eventDelayMs: 60_000 });
    renderConsole("/mcp", api);
    await user.click(await screen.findByRole("button", { name: "Manage OAO" }));
    const dialog = within(await screen.findByRole("dialog", { name: "OAO" }));
    const agentId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const agent = await api.getAgent(agentId);
    await user.click(
      dialog.getByRole("button", { name: `Use OAO for ${agent.name}` }),
    );
    const grant = within(
      await screen.findByRole("dialog", { name: `OAO for ${agent.name}` }),
    );
    expect(
      grant.getByRole("checkbox", { name: /^session:read/u }),
    ).toBeChecked();
    await user.click(grant.getByRole("button", { name: "Publish version" }));
    const listed = within(await screen.findByRole("dialog", { name: "OAO" }));
    expect(
      await listed.findByRole("button", {
        name: `Stop using OAO for ${agent.name}`,
      }),
    ).toBeInTheDocument();
    const published = await api.getAgent(agentId);
    expect(published.version).toBe((agent.version ?? 0) + 1);
    expect(published.versions[0]?.config.oaoTools).toEqual({
      scopes: ["agent:read", "session:read", "run:read", "run:create"],
      approval: "always",
    });
    // The rest of the version is unchanged.
    expect(published.versions[0]?.config.systemPrompt).toBe(
      agent.versions[0]?.config.systemPrompt,
    );

    await user.click(
      listed.getByRole("button", { name: `Stop using OAO for ${agent.name}` }),
    );
    expect(
      await listed.findByRole("button", { name: `Use OAO for ${agent.name}` }),
    ).toBeInTheDocument();
    expect(
      (await api.getAgent(agentId)).versions[0]?.config.oaoTools,
    ).toBeUndefined();
  });

  it("grants an agent OAO tools with chosen scopes and approval", async () => {
    const user = userEvent.setup();
    const api = new DemoConsoleApi({ eventDelayMs: 60_000 });
    renderConsole("/agents/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", api);
    await user.click(
      await screen.findByRole("button", { name: "OAO MCP server" }),
    );
    expect(
      screen.getByText(/The agent does not use it\./u),
    ).toBeInTheDocument();
    await user.click(
      screen.getByRole("checkbox", { name: /^Use OAO's own MCP server/u }),
    );
    // Approving tool calls and project administration are never offered.
    expect(
      screen.queryByRole("checkbox", { name: /^approval:resolve/u }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("checkbox", { name: /^project:admin/u }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("checkbox", { name: /^run:create/u }),
    ).toBeChecked();
    await user.click(screen.getByRole("checkbox", { name: /^run:create/u }));
    await user.click(screen.getByRole("checkbox", { name: /^audit:read/u }));
    await user.selectOptions(screen.getByLabelText("Changes to OAO"), "never");
    await user.click(
      screen.getByRole("button", { name: "Publish new version" }),
    );
    expect(await screen.findByText("Version 4")).toBeInTheDocument();
    const updated = await api.getAgent("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
    expect(updated.versions[0]?.config.oaoTools).toEqual({
      scopes: ["agent:read", "session:read", "run:read", "audit:read"],
      approval: "never",
    });
  });

  it("publishes an agent version that publishes its text before tool calls", async () => {
    const user = userEvent.setup();
    const api = new DemoConsoleApi({ eventDelayMs: 60_000 });
    const agentId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    renderConsole(`/agents/${agentId}`, api);
    await user.click(
      await screen.findByRole("button", { name: "Live messages" }),
    );
    expect(
      screen.getByText(
        /reaches the transcript in its reply when the run settles/u,
      ),
    ).toBeInTheDocument();
    const setting = screen.getByRole("checkbox", {
      name: /^Publish text before tool calls/u,
    });
    expect(setting).not.toBeChecked();
    await user.click(setting);
    await user.click(
      screen.getByRole("button", { name: "Publish new version" }),
    );
    expect(await screen.findByText("Version 6")).toBeInTheDocument();
    const published = await api.getAgent(agentId);
    expect(published.versions[0]?.config.publishTextBeforeToolCalls).toBe(true);
    // The previous version keeps its config without the setting.
    expect(
      published.versions[1]?.config.publishTextBeforeToolCalls,
    ).toBeUndefined();

    // Turning it off leaves the setting out of the next version.
    await user.click(screen.getByRole("button", { name: "Live messages" }));
    expect(
      screen.getByText(
        /published as its own message before the turn's tool calls run/u,
      ),
    ).toBeInTheDocument();
    await user.click(
      screen.getByRole("checkbox", {
        name: /^Publish text before tool calls/u,
      }),
    );
    await user.click(
      screen.getByRole("button", { name: "Publish new version" }),
    );
    expect(await screen.findByText("Version 7")).toBeInTheDocument();
    expect(
      (await api.getAgent(agentId)).versions[0]?.config
        .publishTextBeforeToolCalls,
    ).toBeUndefined();
  });

  it("publishes an agent version that suggests the user's next message", async () => {
    const user = userEvent.setup();
    const api = new DemoConsoleApi({ eventDelayMs: 60_000 });
    const agentId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    renderConsole(`/agents/${agentId}`, api);
    await user.click(
      await screen.findByRole("button", { name: "Prompt suggestions" }),
    );
    expect(screen.getByText(/no suggested next message/u)).toBeInTheDocument();
    const setting = screen.getByRole("checkbox", {
      name: /^Suggest the user's next message/u,
    });
    // Off unless an agent version turns it on.
    expect(setting).not.toBeChecked();
    await user.click(setting);
    await user.click(
      screen.getByRole("button", { name: "Publish new version" }),
    );
    expect(await screen.findByText("Version 4")).toBeInTheDocument();
    const published = await api.getAgent(agentId);
    expect(published.versions[0]?.config.promptSuggestions).toBe(true);
    // The previous version keeps its config without the setting.
    expect(published.versions[1]?.config.promptSuggestions).toBeUndefined();

    // Turning it off leaves the setting out of the next version.
    await user.click(
      screen.getByRole("button", { name: "Prompt suggestions" }),
    );
    expect(
      screen.getByText(/the model predicts the user's next message/u),
    ).toBeInTheDocument();
    await user.click(
      screen.getByRole("checkbox", {
        name: /^Suggest the user's next message/u,
      }),
    );
    await user.click(
      screen.getByRole("button", { name: "Publish new version" }),
    );
    expect(await screen.findByText("Version 5")).toBeInTheDocument();
    expect(
      (await api.getAgent(agentId)).versions[0]?.config.promptSuggestions,
    ).toBeUndefined();
  });

  it("offers a run's prompt suggestion in the empty composer and takes it with Tab", async () => {
    const user = userEvent.setup();
    const api = new DemoConsoleApi({ eventDelayMs: 60_000 });
    const suggestion =
      "Show me the two agreements with ambiguous renewal dates";
    renderConsole("/sessions/session_01J5PDRS7WZTP4H3F6M2A9B8CX", api);
    const message = await screen.findByLabelText("Message");
    // The suggestion stands in the empty box; it is not its value.
    expect(message).toHaveAttribute("placeholder", suggestion);
    expect(message).toHaveValue("");
    expect(
      screen.getByText(/Press Tab to use the suggestion/u),
    ).toBeInTheDocument();
    await user.click(message);
    await user.keyboard("{Tab}");
    expect(message).toHaveValue(suggestion);
    expect(message).toHaveFocus();
    // The accepted text can still be edited, and Tab now moves on as usual.
    await user.type(message, ", please");
    expect(message).toHaveValue(`${suggestion}, please`);
    await user.keyboard("{Tab}");
    expect(message).not.toHaveFocus();
    // A session whose latest run has no suggestion keeps the plain box.
    expect(
      (await api.getSession("session_01J5NZ9MZW5F2XVZ6QAYXG1C7E")).suggestion,
    ).toBeNull();
    // Sending the next message starts a newer run, which voids the suggestion.
    const sent = await api.submitMessage("session_01J5PDRS7WZTP4H3F6M2A9B8CX", {
      message: "Something else",
    });
    expect(sent.suggestion).toBeNull();
  });

  it("adds, edits, and removes one tool through the modal editor", async () => {
    const user = userEvent.setup();
    renderConsole(
      "/agents/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      new DemoConsoleApi({ eventDelayMs: 60_000 }),
    );
    await user.click(await screen.findByRole("button", { name: "Add tool" }));
    let dialog = within(screen.getByRole("dialog"));
    const editor = dialog.getByLabelText("Tool definition (JSON)");
    fireEvent.change(editor, {
      target: {
        value: JSON.stringify(
          {
            name: "notify_ops",
            description: "Page the on-call operator.",
            owner: "caller",
            approval: "always",
            inputSchema: { type: "object", properties: {} },
            outputSchema: { type: "object", properties: {} },
          },
          null,
          2,
        ),
      },
    });
    await user.click(dialog.getByRole("button", { name: "Add tool" }));
    // The new tool lands in the collapsed panel as a collapsible row.
    await user.click(screen.getByRole("button", { name: "Tools" }));
    const row = screen.getByRole("button", { name: /^notify_ops/u });
    await user.click(row);
    await user.click(screen.getByRole("button", { name: "Edit definition" }));
    dialog = within(screen.getByRole("dialog"));
    fireEvent.change(dialog.getByLabelText("Tool definition (JSON)"), {
      target: { value: "not json" },
    });
    expect(await dialog.findByRole("alert")).toHaveTextContent(
      "Invalid tool JSON",
    );
    expect(dialog.getByRole("button", { name: "Save tool" })).toBeDisabled();
    fireEvent.change(dialog.getByLabelText("Tool definition (JSON)"), {
      target: {
        value: JSON.stringify({ name: "notify_ops_v2" }, null, 2),
      },
    });
    await user.click(dialog.getByRole("button", { name: "Save tool" }));
    expect(
      screen.getByRole("button", { name: /^notify_ops_v2/u }),
    ).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /^notify_ops_v2/u }));
    await user.click(screen.getByRole("button", { name: "Remove" }));
    expect(
      screen.queryByRole("button", { name: /^notify_ops_v2/u }),
    ).not.toBeInTheDocument();
  });

  it("authors immutable Harness Operations without per-operation Skill controls", async () => {
    const user = userEvent.setup();
    const api = new DemoConsoleApi({ eventDelayMs: 60_000 });
    renderConsole("/agents/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", api);
    await user.click(
      await screen.findByRole("button", { name: "Add operation" }),
    );
    const dialog = within(
      screen.getByRole("dialog", { name: "Add Harness Operation" }),
    );
    expect(dialog.getByRole("paragraph")).toHaveTextContent("task: string");
    expect(dialog.queryByLabelText(/Skill/u)).not.toBeInTheDocument();
    expect(dialog.queryByLabelText(/Model/u)).not.toBeInTheDocument();
    await user.clear(dialog.getByLabelText("Operation key"));
    await user.type(dialog.getByLabelText("Operation key"), "verify_order");
    await user.clear(
      dialog.getByLabelText("When should the orchestrator call it?"),
    );
    await user.type(
      dialog.getByLabelText("When should the orchestrator call it?"),
      "Verify extracted order facts against all shared documents.",
    );
    fireEvent.change(dialog.getByLabelText("Required result schema (JSON)"), {
      target: {
        value: JSON.stringify({
          type: "object",
          properties: { valid: { type: "boolean" } },
          required: ["valid"],
          additionalProperties: false,
        }),
      },
    });
    await user.click(dialog.getByRole("button", { name: "Add operation" }));
    await openSection(user, "Harness Operations");
    const operation = screen.getByRole("button", { name: /^verify_order/u });
    await user.click(operation);
    expect(
      screen.getByLabelText("Result schema for verify_order"),
    ).toHaveTextContent('"valid"');
    await user.click(
      screen.getByRole("button", { name: "Publish new version" }),
    );
    expect(await screen.findByText("Version 4")).toBeInTheDocument();
    const updated = await api.getAgent("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
    expect(updated.versions[0]?.config.harnessOperations).toEqual([
      expect.objectContaining({
        key: "extract_shipment",
      }),
      expect.objectContaining({
        key: "verify_order",
        timeoutMs: 120_000,
        resultSchema: expect.objectContaining({ type: "object" }),
      }),
    ]);
  });

  it("shows Harness Operation activity without prompts, results, or documents", async () => {
    const user = userEvent.setup();
    class HarnessActivityApi extends DemoConsoleApi {
      override async getSession(id: string) {
        const session = await super.getSession(id);
        return {
          ...session,
          events: [
            ...session.events.filter((event) => !event.harness),
            {
              id: "event-harness-1",
              kind: "tool" as const,
              source: "activity" as const,
              title: "Harness · extract_shipment",
              summary:
                "Validated structured result returned to the parent Agent.",
              createdAt: "2026-08-20T07:02:15.000Z",
              durationMs: 1_211,
              status: "success" as const,
              harness: {
                operationKey: "extract_shipment",
                toolCallId: "tool-call-1",
                phase: "completed",
                startedAt: "2026-08-20T07:02:13.789Z",
                completedAt: "2026-08-20T07:02:15.000Z",
                taskCharacters: 126,
                timeoutMs: 120_000,
                resultValidated: true,
                modelTurns: 2,
                toolSteps: 2,
                attribution: "complete" as const,
                steps: [
                  {
                    id: "inner-model-1",
                    kind: "reasoning" as const,
                    title: "Model turn 1",
                    summary: "The model completed an internal turn.",
                    createdAt: "2026-08-20T07:02:14.000Z",
                    durationMs: 210,
                    status: "success" as const,
                    tokens: { input: 42, output: 9 },
                  },
                  {
                    id: "inner-skill",
                    kind: "tool" as const,
                    title: "Skill activated",
                    summary: "shipment-extraction",
                    createdAt: "2026-08-20T07:02:14.220Z",
                    durationMs: 12,
                    status: "success" as const,
                  },
                  {
                    id: "inner-read",
                    kind: "tool" as const,
                    title: "read",
                    summary: "/workspace/order.pdf",
                    createdAt: "2026-08-20T07:02:14.300Z",
                    durationMs: 35,
                    status: "success" as const,
                  },
                  {
                    id: "inner-model-2",
                    kind: "reasoning" as const,
                    title: "Model turn 2",
                    summary: "The model completed an internal turn.",
                    createdAt: "2026-08-20T07:02:14.400Z",
                    durationMs: 500,
                    status: "success" as const,
                    tokens: { input: 64, output: 14 },
                  },
                ],
              },
              payload: {
                rendered: {
                  operationKey: "extract_shipment",
                  phase: "completed",
                  taskCharacters: 126,
                  timeoutMs: 120_000,
                  durationMs: 1_211,
                  resultValidated: true,
                },
                raw: null,
                redacted: true,
                redactionReason:
                  "Harness prompts, structured results, and document contents are not copied into product events.",
              },
            },
          ],
        };
      }
    }
    renderConsole(
      "/sessions/session_01J5QTXE7W9M2R6C4A8K3N1P0V",
      new HarnessActivityApi({ eventDelayMs: 60_000 }),
    );
    const harness = (
      await screen.findAllByRole("button", {
        name: /Harness · extract_shipment/u,
      })
    ).find((button) => button.getAttribute("aria-haspopup") === "dialog")!;
    expect(harness).toBeInTheDocument();
    await user.click(harness);
    const dialog = await screen.findByRole("dialog", {
      name: "Harness · extract_shipment",
    });
    expect(within(dialog).getAllByText("2", { selector: "dd" })).toHaveLength(
      2,
    );
    expect(within(dialog).getByText("Model turn 1")).toBeInTheDocument();
    expect(within(dialog).getByText("Skill activated")).toBeInTheDocument();
    expect(
      within(dialog).getByText("/workspace/order.pdf"),
    ).toBeInTheDocument();
    expect(within(dialog).getByText("Model turn 2")).toBeInTheDocument();
    expect(within(dialog).getByText("Result validated")).toBeInTheDocument();
    expect(document.body.textContent).not.toContain(
      "Read the materialized shipment documents",
    );
    await user.click(within(dialog).getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("draws one shared rail before concurrently overlapping Harness rows", async () => {
    const user = userEvent.setup();
    renderConsole(
      "/sessions/session_01J5QTXE7W9M2R6C4A8K3N1P0V",
      new DemoConsoleApi({ eventDelayMs: 60_000 }),
    );
    // jsdom does not blockify flex items, so the row's parts can run together.
    const extract = await screen.findByRole("button", {
      name: /Harness · extract_shipment\s*3 model turns/u,
    });
    const verify = screen.getByRole("button", {
      name: /Harness · verify_shipment\s*2 model turns/u,
    });
    expect(extract.closest("article")).toHaveClass(
      "activity--harness-parallel",
      "activity--harness-parallel-first",
    );
    expect(verify.closest("article")).toHaveClass(
      "activity--harness-parallel",
      "activity--harness-parallel-last",
    );
    expect(screen.getAllByText("2 parallel")).toHaveLength(2);

    await user.click(verify);
    const dialog = await screen.findByRole("dialog", {
      name: "Harness · verify_shipment",
    });
    expect(within(dialog).getByText("Parallel batch")).toBeInTheDocument();
    expect(within(dialog).getByText("2 of 2")).toBeInTheDocument();
    expect(
      within(dialog).getByText(/overlapped another parallel/u),
    ).toBeInTheDocument();
  });

  it("can remove delegates made incompatible by a snapshot change and publish", async () => {
    class CoordinatorApi extends DemoConsoleApi {
      override async getAgent(id: string) {
        const agent = await super.getAgent(id);
        if (
          id !== "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" ||
          agent.version !== 3
        )
          return agent;
        return {
          ...agent,
          versions: agent.versions.map((version, index) =>
            index === 0
              ? {
                  ...version,
                  config: {
                    ...version.config,
                    delegates: [
                      {
                        key: "document-analyst",
                        description: "Extract facts from documents.",
                        agentVersionId: "bbbbbbb5-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
                        maxParallel: 1,
                      },
                    ],
                  },
                }
              : version,
          ),
        };
      }
    }

    const user = userEvent.setup();
    const api = new CoordinatorApi({ eventDelayMs: 60_000 });
    renderConsole("/agents/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", api);
    await openSection(user, "Sandbox policy");
    await screen.findByRole("option", { name: /daytona-small/u });
    await user.selectOptions(
      await screen.findByLabelText("Daytona snapshot"),
      "78787878-7878-4787-8787-787878787878",
    );
    expect(
      screen.getByText(/Selected delegates do not match the draft sandbox/u),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Publish new version" }),
    ).toBeDisabled();
    await openSection(user, "Delegates");
    await user.click(
      screen.getByRole("button", { name: "Remove incompatible delegate" }),
    );
    const publish = screen.getByRole("button", {
      name: "Publish new version",
    });
    expect(publish).toBeEnabled();
    await user.click(publish);
    expect(await screen.findByText("Version 4")).toBeInTheDocument();
    const updated = await api.getAgent("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
    expect(updated.versions[0]?.config.sandbox.snapshotId).toBe(
      "78787878-7878-4787-8787-787878787878",
    );
    expect(updated.versions[0]?.config.delegates).toEqual([]);
  });

  it("blocks sandbox-incompatible delegates before publication", async () => {
    class IncompatibleDelegateApi extends DemoConsoleApi {
      override async listAgents(
        filters: Parameters<DemoConsoleApi["listAgents"]>[0],
      ) {
        const result = await super.listAgents(filters);
        return {
          ...result,
          data: result.data.map((candidate) =>
            candidate.id === "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
              ? {
                  ...candidate,
                  sandbox: candidate.sandbox
                    ? { ...candidate.sandbox, enabled: false }
                    : null,
                }
              : candidate,
          ),
        };
      }
    }
    const user = userEvent.setup();
    renderConsole(
      "/agents/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      new IncompatibleDelegateApi({ eventDelayMs: 60_000 }),
    );
    await user.click(
      await screen.findByRole("button", { name: "Add delegate" }),
    );
    const dialog = screen.getByRole("dialog", { name: "Add delegates" });
    const delegate = within(dialog).getByRole("checkbox", {
      name: /Document analyst · v5/u,
    });
    expect(delegate).toBeDisabled();
    expect(
      within(dialog).getByText(
        /Unavailable — sandbox is disabled for this child, so it cannot share the coordinator workspace/u,
      ),
    ).toBeInTheDocument();
  });

  it("renders draft delegate candidates without a published sandbox policy", async () => {
    class DraftDelegateApi extends DemoConsoleApi {
      override async listAgents(
        filters: Parameters<DemoConsoleApi["listAgents"]>[0],
      ) {
        const result = await super.listAgents(filters);
        return {
          ...result,
          data: result.data.map((candidate) =>
            candidate.id === "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
              ? {
                  ...candidate,
                  status: "draft" as const,
                  version: null,
                  latestVersionId: null,
                  sandbox: null,
                }
              : candidate,
          ),
        };
      }
    }
    const user = userEvent.setup();
    renderConsole(
      "/agents/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      new DraftDelegateApi({ eventDelayMs: 60_000 }),
    );
    await user.click(
      await screen.findByRole("button", { name: "Add delegate" }),
    );
    const dialog = screen.getByRole("dialog", { name: "Add delegates" });
    const delegate = within(dialog).getByRole("checkbox", {
      name: /Document analyst · draft/u,
    });
    expect(delegate).toBeDisabled();
    expect(
      within(dialog).getByText(
        /Unavailable — this child does not have a published sandbox policy/u,
      ),
    ).toBeInTheDocument();
    expect(
      within(dialog).getByText(/No published version is available/u),
    ).toBeInTheDocument();
  });

  it("lists only linked delegates and adds more through a searchable dialog", async () => {
    const user = userEvent.setup();
    const api = new DemoConsoleApi({ eventDelayMs: 60_000 });
    renderConsole("/agents/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", api);
    await screen.findByRole("button", { name: "Add delegate" });
    // The panel no longer enumerates every candidate as a checkbox.
    expect(
      screen.queryByRole("checkbox", { name: /Document analyst · v5/u }),
    ).not.toBeInTheDocument();
    expect(screen.getByText("No delegates linked")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Add delegate" }));
    const dialog = screen.getByRole("dialog", { name: "Add delegates" });
    expect(
      within(dialog).getByRole("button", { name: "Add delegate" }),
    ).toBeDisabled();
    await user.type(
      within(dialog).getByLabelText("Search agents"),
      "zzz-no-such-agent",
    );
    expect(within(dialog).getByText("No matching agents")).toBeInTheDocument();
    await user.clear(within(dialog).getByLabelText("Search agents"));
    await user.type(within(dialog).getByLabelText("Search agents"), "analyst");
    await user.click(
      within(dialog).getByRole("checkbox", { name: /Document analyst · v5/u }),
    );
    await user.click(
      within(dialog).getByRole("button", { name: "Add delegate" }),
    );
    expect(
      screen.queryByRole("dialog", { name: "Add delegates" }),
    ).not.toBeInTheDocument();

    await openSection(user, "Delegates");
    const linked = screen.getByRole("list", { name: "Linked delegates" });
    expect(within(linked).getByText("Document analyst")).toBeInTheDocument();
    expect(
      within(linked).getByText(/Sandbox-compatible with this coordinator/u),
    ).toBeInTheDocument();
    // Already-linked agents are not offered again.
    await user.click(screen.getByRole("button", { name: "Add delegate" }));
    expect(
      within(screen.getByRole("dialog", { name: "Add delegates" })).queryByRole(
        "checkbox",
        { name: /Document analyst · v5/u },
      ),
    ).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Close dialog" }));

    await user.click(
      within(linked).getByRole("button", {
        name: "Remove delegate Document analyst",
      }),
    );
    expect(screen.getByText("No delegates linked")).toBeInTheDocument();
  });

  it("publishes a delegate and a Skill that follow their latest version", async () => {
    const user = userEvent.setup();
    const api = new DemoConsoleApi({ eventDelayMs: 60_000 });
    renderConsole("/agents/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", api);
    await user.click(
      await screen.findByRole("button", { name: "Add delegate" }),
    );
    const dialog = screen.getByRole("dialog", { name: "Add delegates" });
    await user.click(
      within(dialog).getByRole("checkbox", { name: /Document analyst · v5/u }),
    );
    await user.click(
      within(dialog).getByRole("button", { name: "Add delegate" }),
    );

    await openSection(user, "Delegates");
    const linked = screen.getByRole("list", { name: "Linked delegates" });
    // A new link pins the agent's current version by default.
    const delegateVersion = within(linked).getByRole("combobox", {
      name: "Version of delegate Document analyst",
    });
    expect(delegateVersion).toHaveValue("pinned");
    expect(
      within(delegateVersion).getByRole("option", { name: "Pinned v5" }),
    ).toBeInTheDocument();
    expect(within(linked).queryByText("Latest")).not.toBeInTheDocument();
    await user.selectOptions(delegateVersion, "latest");
    expect(within(linked).getByText("Latest")).toBeInTheDocument();
    expect(within(linked).getByText(/now v5/u)).toBeInTheDocument();
    expect(
      within(linked).getByText(/Sandbox-compatible with this coordinator/u),
    ).toBeInTheDocument();

    await openSection(user, "Skills");
    await user.click(
      screen.getByRole("checkbox", { name: /Shipment Intake · v1/u }),
    );
    await user.click(
      screen.getByRole("checkbox", { name: /Carrier Codes · v1/u }),
    );
    await user.selectOptions(
      screen.getByRole("combobox", {
        name: "Version of Skill Shipment Intake",
      }),
      "latest",
    );
    expect(
      screen.getByRole("checkbox", {
        name: /Shipment Intake · latest version, now v1/u,
      }),
    ).toBeChecked();
    expect(
      screen.getByRole("combobox", { name: "Version of Skill Carrier Codes" }),
    ).toHaveValue("pinned");

    await user.click(
      screen.getByRole("button", { name: "Publish new version" }),
    );
    expect(await screen.findByText("Version 4")).toBeInTheDocument();
    const config = (await api.getAgent("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"))
      .versions[0]?.config;
    expect(config?.delegates).toEqual([
      {
        key: "document-analyst",
        description: "Extracts structured facts from uploaded documents.",
        agentId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        maxParallel: 1,
      },
    ]);
    expect(config?.skillIds).toEqual(["44444444-4444-4444-8444-444444444444"]);
    expect(config?.skillVersionIds).toEqual([
      "44444444-4444-4444-8444-444444444447",
    ]);

    // The published version reads back with both modes.
    await openSection(user, "Delegates");
    expect(
      await screen.findByRole("combobox", {
        name: "Version of delegate Document analyst",
      }),
    ).toHaveValue("latest");
    expect(
      screen.getByText(
        /1 child agent is linked: 0 pinned, 1 following the latest version/u,
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        /2 Skills are bound to this version: 1 pinned, 1 following the latest version/u,
      ),
    ).toBeInTheDocument();
    // Pinning again records the exact version and drops the followed link.
    await openSection(user, "Skills");
    await user.selectOptions(
      screen.getByRole("combobox", {
        name: "Version of Skill Shipment Intake",
      }),
      "pinned",
    );
    await user.click(
      screen.getByRole("button", { name: "Publish new version" }),
    );
    expect(await screen.findByText("Version 5")).toBeInTheDocument();
    const repinned = (
      await api.getAgent("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
    ).versions[0]?.config;
    expect(repinned?.skillIds).toBeUndefined();
    expect(repinned?.skillVersionIds).toEqual([
      "44444444-4444-4444-8444-444444444447",
      "44444444-4444-4444-8444-444444444445",
    ]);
  });

  it("lets a removed followed Skill be dropped before publishing", async () => {
    const user = userEvent.setup();
    const api = new DemoConsoleApi({ eventDelayMs: 60_000 });
    const coordinatorId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const base = (await api.getAgent(coordinatorId)).versions[0]!.config;
    await api.publishAgentVersion(coordinatorId, {
      ...base,
      skillVersionIds: [],
      skillIds: ["44444444-4444-4444-8444-444444444444"],
    });
    await api.deleteSkill("44444444-4444-4444-8444-444444444444");
    renderConsole(`/agents/${coordinatorId}`, api);

    await openSection(user, "Skills");
    const unavailable = await screen.findByRole("list", {
      name: "Unavailable Skill bindings",
    });
    expect(
      within(unavailable).getByText("Followed Skill unavailable"),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/A followed Skill is no longer available/u),
    ).toBeInTheDocument();
    await user.click(
      within(unavailable).getByRole("button", {
        name: "Remove unavailable Skill binding 44444444-4444-4444-8444-444444444444",
      }),
    );
    expect(
      screen.queryByRole("list", { name: "Unavailable Skill bindings" }),
    ).not.toBeInTheDocument();
    await user.click(
      screen.getByRole("button", { name: "Publish new version" }),
    );
    expect(await screen.findByText("Version 5")).toBeInTheDocument();
    const config = (await api.getAgent(coordinatorId)).versions[0]?.config;
    expect(config?.skillIds).toBeUndefined();
  });

  it("follows an older pinned delegate only when its agent owns that version", async () => {
    const user = userEvent.setup();
    const api = new DemoConsoleApi({ eventDelayMs: 60_000 });
    const coordinatorId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const analystId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const analyst = await api.getAgent(analystId);
    const analystV5 = analyst.versions[0]!;
    // The analyst moves on to v6, so the coordinator's pin is an older one.
    await api.publishAgentVersion(analystId, {
      ...analystV5.config,
      systemPrompt: `${analystV5.config.systemPrompt} Version 6.`,
    });
    const base = (await api.getAgent(coordinatorId)).versions[0]!.config;
    await api.publishAgentVersion(coordinatorId, {
      ...base,
      delegates: [
        {
          key: "document-analyst",
          description: "Extracts structured facts from uploaded documents.",
          agentVersionId: analystV5.id,
          maxParallel: 1,
        },
      ],
    });
    renderConsole(`/agents/${coordinatorId}`, api);
    await openSection(user, "Delegates");
    const own = await screen.findByRole("combobox", {
      name: "Version of delegate Document analyst",
    });
    await waitFor(() =>
      expect(
        within(own).getByRole("option", { name: "Latest version" }),
      ).toBeEnabled(),
    );
    await user.selectOptions(own, "latest");
    expect(own).toHaveValue("latest");
  });

  it("does not let a reused delegate key redirect an older pin", async () => {
    const user = userEvent.setup();
    const api = new DemoConsoleApi({ eventDelayMs: 60_000 });
    const coordinatorId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const base = (await api.getAgent(coordinatorId)).versions[0]!.config;
    // The pinned version belonged to an agent that is gone; the analyst
    // now carries the same key.
    await api.publishAgentVersion(coordinatorId, {
      ...base,
      delegates: [
        {
          key: "document-analyst",
          description: "Extracts structured facts from uploaded documents.",
          agentVersionId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
          maxParallel: 1,
        },
      ],
    });
    renderConsole(`/agents/${coordinatorId}`, api);
    await openSection(user, "Delegates");
    const pin = await screen.findByRole("combobox", {
      name: "Version of delegate Document analyst",
    });
    await waitFor(() =>
      expect(
        within(pin).getByRole("option", { name: "Latest version" }),
      ).toBeDisabled(),
    );
    expect(pin).toHaveValue("pinned");
  });

  it("finds bound Skills past the first page of the Skill list", async () => {
    const user = userEvent.setup();
    // One Skill per page, as a large project would page them.
    class PagedSkillsApi extends DemoConsoleApi {
      override async listSkills(
        filters: Parameters<DemoConsoleApi["listSkills"]>[0],
      ) {
        const all = await super.listSkills({});
        const page = filters.page ?? 1;
        return {
          ...all,
          data: all.data.slice(page - 1, page),
          page,
          pageSize: 1,
          total: all.data.length,
        };
      }
    }
    const api = new PagedSkillsApi({ eventDelayMs: 60_000 });
    const coordinatorId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const base = (await api.getAgent(coordinatorId)).versions[0]!.config;
    await api.publishAgentVersion(coordinatorId, {
      ...base,
      skillVersionIds: ["44444444-4444-4444-8444-444444444447"],
      skillIds: ["44444444-4444-4444-8444-444444444444"],
    });
    renderConsole(`/agents/${coordinatorId}`, api);
    await openSection(user, "Skills");
    expect(
      await screen.findByRole("checkbox", {
        name: /Shipment Intake · latest version/u,
      }),
    ).toBeChecked();
    expect(
      screen.getByRole("checkbox", { name: /Carrier Codes · v1/u }),
    ).toBeChecked();
    expect(
      screen.queryByRole("list", { name: "Unavailable Skill bindings" }),
    ).not.toBeInTheDocument();
  });

  it("lets a followed Skill whose latest version was deprecated be removed", async () => {
    const user = userEvent.setup();
    const api = new DemoConsoleApi({ eventDelayMs: 60_000 });
    const coordinatorId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const base = (await api.getAgent(coordinatorId)).versions[0]!.config;
    await api.publishAgentVersion(coordinatorId, {
      ...base,
      skillVersionIds: [],
      skillIds: ["44444444-4444-4444-8444-444444444444"],
    });
    await api.updateSkillVersionLifecycle(
      "44444444-4444-4444-8444-444444444444",
      "44444444-4444-4444-8444-444444444445",
      "deprecated",
    );
    renderConsole(`/agents/${coordinatorId}`, api);
    await openSection(user, "Skills");
    const bound = await screen.findByRole("checkbox", {
      name: /Shipment Intake · latest version/u,
    });
    expect(bound).toBeEnabled();
    // Pinning would take the deprecated latest version, so only removal
    // repairs the binding.
    expect(
      within(
        screen.getByRole("combobox", {
          name: "Version of Skill Shipment Intake",
        }),
      ).getByRole("option", { name: "Pinned v1" }),
    ).toBeDisabled();
    await user.click(bound);
    await user.click(
      screen.getByRole("button", { name: "Publish new version" }),
    );
    expect(await screen.findByText("Version 5")).toBeInTheDocument();
    const config = (await api.getAgent(coordinatorId)).versions[0]?.config;
    expect(config?.skillIds).toBeUndefined();
    expect(config?.skillVersionIds).toEqual([]);
  });

  it("edits and removes one delegate row when two share a target", async () => {
    const user = userEvent.setup();
    const api = new DemoConsoleApi({ eventDelayMs: 60_000 });
    const coordinatorId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const base = (await api.getAgent(coordinatorId)).versions[0]!.config;
    await api.publishAgentVersion(coordinatorId, {
      ...base,
      delegates: [
        {
          key: "pinned-analyst",
          description: "Analyses with one exact version.",
          agentVersionId: "bbbbbbb5-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
          maxParallel: 1,
        },
        {
          key: "latest-analyst",
          description: "Analyses with the latest version.",
          agentId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
          maxParallel: 1,
        },
      ],
    });
    renderConsole(`/agents/${coordinatorId}`, api);
    await openSection(user, "Delegates");
    const linked = await screen.findByRole("list", {
      name: "Linked delegates",
    });
    const selectors = within(linked).getAllByRole("combobox", {
      name: "Version of delegate Document analyst",
    });
    // Pinning the followed row gives both rows the same target.
    await user.selectOptions(selectors[1]!, "pinned");
    expect(
      screen.getByText(/Document analyst is linked twice the same way/u),
    ).toBeInTheDocument();
    await user.click(
      within(linked).getAllByRole("button", {
        name: "Remove delegate Document analyst",
      })[1]!,
    );
    const rows = within(
      screen.getByRole("list", { name: "Linked delegates" }),
    ).getAllByRole("listitem");
    expect(rows).toHaveLength(1);
    expect(within(rows[0]!).getByText("pinned-analyst")).toBeInTheDocument();
  });

  it("follows an older pin with a custom key once its owner is found", async () => {
    const user = userEvent.setup();
    const api = new DemoConsoleApi({ eventDelayMs: 60_000 });
    const coordinatorId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const analystId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const analystV5 = (await api.getAgent(analystId)).versions[0]!;
    await api.publishAgentVersion(analystId, {
      ...analystV5.config,
      systemPrompt: `${analystV5.config.systemPrompt} Version 6.`,
    });
    const base = (await api.getAgent(coordinatorId)).versions[0]!.config;
    await api.publishAgentVersion(coordinatorId, {
      ...base,
      delegates: [
        {
          // A key of its own, matching no agent's key.
          key: "extract",
          description: "Extracts structured facts from uploaded documents.",
          agentVersionId: analystV5.id,
          maxParallel: 1,
        },
      ],
    });
    renderConsole(`/agents/${coordinatorId}`, api);
    await openSection(user, "Delegates");
    const pin = await screen.findByRole("combobox", {
      name: "Version of delegate Document analyst",
    });
    await waitFor(() =>
      expect(
        within(pin).getByRole("option", { name: "Latest version" }),
      ).toBeEnabled(),
    );
    await user.selectOptions(pin, "latest");
    await user.click(
      screen.getByRole("button", { name: "Publish new version" }),
    );
    expect(await screen.findByText("Version 5")).toBeInTheDocument();
    expect(
      (await api.getAgent(coordinatorId)).versions[0]?.config.delegates,
    ).toEqual([
      {
        key: "extract",
        description: "Extracts structured facts from uploaded documents.",
        agentId: analystId,
        maxParallel: 1,
      },
    ]);
  });

  it("keeps a pinned delegate usable after its agent is deleted", async () => {
    const api = new DemoConsoleApi({ eventDelayMs: 60_000 });
    const coordinatorId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const analystId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const analystV5 = (await api.getAgent(analystId)).versions[0]!;
    const base = (await api.getAgent(coordinatorId)).versions[0]!.config;
    await api.publishAgentVersion(coordinatorId, {
      ...base,
      delegates: [
        {
          key: "document-analyst",
          description: "Extracts structured facts from uploaded documents.",
          agentVersionId: analystV5.id,
          maxParallel: 1,
        },
      ],
    });
    await api.deleteAgent(analystId);
    const session = await api.createSession({
      agentId: coordinatorId,
      title: "Pinned after delete",
      initialMessage: "Check the shipment.",
    });
    const detail = await api.getSession(session.id);
    expect(detail.resolvedVersions?.agentVersions[0]?.delegates).toEqual([
      {
        key: "document-analyst",
        agentId: analystId,
        agentVersionId: analystV5.id,
        version: 5,
        followsLatest: false,
      },
    ]);
  });

  it("refuses followed links the demo API cannot resolve", async () => {
    const api = new DemoConsoleApi({ eventDelayMs: 60_000 });
    const coordinator = await api.getAgent(
      "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    );
    const base = coordinator.versions[0]!.config;
    await expect(
      api.publishAgentVersion(coordinator.id, {
        ...base,
        delegates: [
          {
            key: "order-triage",
            description: "Route exceptions.",
            agentId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
            maxParallel: 1,
          },
        ],
      }),
    ).rejects.toThrow(/follows agent Order triage, which has no published/u);
    await expect(
      api.publishAgentVersion(coordinator.id, {
        ...base,
        skillVersionIds: ["44444444-4444-4444-8444-444444444445"],
        skillIds: ["44444444-4444-4444-8444-444444444444"],
      }),
    ).rejects.toThrow(/both pinned and followed/u);
    await api.setSkillEnabled("44444444-4444-4444-8444-444444444446", false);
    await expect(
      api.publishAgentVersion(coordinator.id, {
        ...base,
        skillIds: ["44444444-4444-4444-8444-444444444446"],
      }),
    ).rejects.toThrow(/Carrier Codes is disabled and cannot be followed/u);

    // A followed agent deleted after publication refuses the next session.
    await api.publishAgentVersion(coordinator.id, {
      ...base,
      delegates: [
        {
          key: "document-analyst",
          description: "Extract facts.",
          agentId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
          maxParallel: 1,
        },
      ],
    });
    await api.deleteAgent("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb");
    await expect(
      api.createSession({
        agentId: coordinator.id,
        title: "Unavailable delegate",
        initialMessage: "Start.",
      }),
    ).rejects.toThrow(
      /delegate document-analyst follows an agent that was deleted/u,
    );
  });

  it("shows the versions a session resolved, fixed when it started", async () => {
    const api = new DemoConsoleApi({ eventDelayMs: 60_000 });
    const coordinator = await api.getAgent(
      "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    );
    await api.publishAgentVersion(coordinator.id, {
      ...coordinator.versions[0]!.config,
      skillVersionIds: ["44444444-4444-4444-8444-444444444447"],
      skillIds: ["44444444-4444-4444-8444-444444444444"],
      delegates: [
        {
          key: "document-analyst",
          description: "Extract facts.",
          agentId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
          maxParallel: 1,
        },
      ],
    });
    const session = await api.createSession({
      agentId: coordinator.id,
      title: "Resolved tree",
      initialMessage: "Extract the shipment.",
    });
    // A later publication of the followed agent does not change this session.
    const analyst = await api.getAgent("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb");
    await api.publishAgentVersion(analyst.id, analyst.versions[0]!.config);

    renderConsole(`/sessions/${session.id}`, api);
    const region = await screen.findByRole("region", {
      name: "Resolved versions",
    });
    expect(
      within(region).getByText("Fixed at session start"),
    ).toBeInTheDocument();
    const root = within(region).getByRole("list", {
      name: "Support operator v4 Skills and delegates",
    });
    const followedSkill = within(root)
      .getByRole("link", { name: "shipment-intake" })
      .closest("li") as HTMLElement;
    expect(within(followedSkill).getByText("Skill · v1")).toBeInTheDocument();
    expect(within(followedSkill).getByText("Latest")).toBeInTheDocument();
    const pinnedSkill = within(root)
      .getByRole("link", { name: "carrier-codes" })
      .closest("li") as HTMLElement;
    expect(within(pinnedSkill).getByText("Pinned")).toBeInTheDocument();
    const delegate = within(root)
      .getByText("document-analyst")
      .closest("li") as HTMLElement;
    expect(
      await within(delegate).findByText("Delegate → Document analyst · v5"),
    ).toBeInTheDocument();
    expect(within(delegate).getByText("Latest")).toBeInTheDocument();
    expect(
      within(region).getByRole("link", { name: "Document analyst" }),
    ).toHaveAttribute(
      "href",
      `${DEMO_PROJECT}/agents/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb`,
    );
    expect(
      within(region).getByText("No Skills or delegates."),
    ).toBeInTheDocument();
    // The session's own Skill list includes the followed Skill too.
    expect(
      within(
        screen.getByRole("complementary", { name: "Session details" }),
      ).getByRole("region", { name: "Skills" }),
    ).toHaveTextContent(/shipment-intake/u);
  });

  it("hides resolved versions for sessions that predate them", async () => {
    renderConsole("/sessions/session_01J5QTXE7W9M2R6C4A8K3N1P0V");
    await screen.findByRole("complementary", { name: "Session details" });
    expect(
      screen.queryByRole("region", { name: "Resolved versions" }),
    ).not.toBeInTheDocument();
  });

  it("creates a model preset from the provider catalog and links it to a new agent version", async () => {
    const user = userEvent.setup();
    const api = new DemoConsoleApi({ eventDelayMs: 60_000 });
    const view = renderConsole("/models", api);
    await user.click(
      await screen.findByRole("button", { name: "Add model preset" }),
    );
    const dialog = within(
      screen.getByRole("dialog", { name: "Add model preset" }),
    );

    // Searching the catalog fills the preset key and display name.
    const model = dialog.getByRole("combobox", { name: /^Model/u });
    await user.click(model);
    await user.type(model, "gpt");
    await user.click(await dialog.findByRole("option", { name: /GPT-5\.1/u }));
    expect(dialog.getByLabelText(/^Preset key/u)).toHaveValue("gpt-5-1-v1");
    expect(dialog.getByLabelText(/^Display name/u)).toHaveValue("GPT-5.1");

    await user.clear(dialog.getByLabelText(/^Preset key/u));
    await user.type(dialog.getByLabelText(/^Preset key/u), "no-version");
    expect(
      await dialog.findByText(/must be lowercase, hyphen separated/u),
    ).toBeInTheDocument();
    await user.clear(dialog.getByLabelText(/^Preset key/u));
    await user.type(dialog.getByLabelText(/^Preset key/u), "gpt-5-1-fast-v1");
    await user.clear(dialog.getByLabelText(/^Display name/u));
    await user.type(dialog.getByLabelText(/^Display name/u), "GPT-5.1 fast");

    // Routing controls stay folded away until they are needed.
    await user.click(dialog.getByText("Routing and data policy"));
    await user.selectOptions(
      dialog.getByLabelText(/^Route preference/u),
      "latency",
    );
    await user.type(dialog.getByLabelText(/^Provider allowlist/u), "openai");
    await user.click(
      screen.getAllByRole("button", { name: "Add model preset" }).at(-1)!,
    );
    expect(await screen.findByText("GPT-5.1 fast")).toBeInTheDocument();
    view.unmount();

    renderConsole("/agents/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", api);
    const preset = await screen.findByRole("combobox", {
      name: /Approved model preset/u,
    });
    await user.click(preset);
    await user.type(preset, "gpt-5-1-fast");
    await user.click(
      await screen.findByRole("option", { name: /GPT-5\.1 fast/u }),
    );
    expect(
      await screen.findByText("openrouter/openai/gpt-5.1"),
    ).toBeInTheDocument();
    await user.click(
      screen.getByRole("button", { name: "Publish new version" }),
    );
    expect(await screen.findByText("Version 4")).toBeInTheDocument();
  });

  it("shows and searches model providers in the Approved model preset picker", async () => {
    const api = new DemoConsoleApi({ eventDelayMs: 60_000 });
    const user = userEvent.setup();
    const providers = await api.listModelProviders();
    const anthropicProvider = providers.find(
      (provider) => provider.key === "anthropic-primary",
    )!;
    const secondAnthropic = await api.createModelProvider({
      key: "anthropic-eu",
      displayName: "Anthropic EU",
      providerType: "anthropic",
      apiKey: "sk-ant-eu-demo-credential",
    });
    await api.createModelPreset({
      key: "claude-sonnet-5-direct-v1",
      displayName: "Claude Sonnet 5",
      providerId: anthropicProvider.id,
      model: "anthropic/claude-sonnet-5",
      routing: {},
    });
    await api.createModelPreset({
      key: "claude-sonnet-5-eu-v1",
      displayName: "Claude Sonnet 5",
      providerId: secondAnthropic.id,
      model: "anthropic/claude-sonnet-5",
      routing: {},
    });

    renderConsole("/agents/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", api);
    const picker = await screen.findByRole("combobox", {
      name: /^Approved model preset/u,
    });
    await user.click(picker);
    expect(
      await screen.findByRole("option", {
        name: /Claude Sonnet 4\.6 \(zero retention\).*OpenRouter primary · openrouter/u,
      }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("option", {
        name: /Claude Sonnet 5.*claude-sonnet-5-direct-v1.*Anthropic primary · anthropic/u,
      }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("option", {
        name: /Claude Sonnet 5.*claude-sonnet-5-eu-v1.*Anthropic EU · anthropic/u,
      }),
    ).toBeInTheDocument();

    await user.type(picker, "Anthropic EU");
    const euOption = await screen.findByRole("option", {
      name: /Claude Sonnet 5.*Anthropic EU · anthropic/u,
    });
    expect(
      screen.queryByRole("option", { name: /Anthropic primary · anthropic/u }),
    ).not.toBeInTheDocument();
    await user.click(euOption);
    expect(await screen.findByText("Anthropic EU · anthropic")).toBeVisible();
  });

  it("edits and publishes a bounded model turn limit without changing older versions", async () => {
    const api = new DemoConsoleApi({ eventDelayMs: 60_000 });
    const user = userEvent.setup();
    const id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    renderConsole(`/agents/${id}`, api);
    const turns = await screen.findByRole("spinbutton", {
      name: "Maximum model turns",
    });
    expect(turns).toHaveValue(32);
    await user.clear(turns);
    await user.type(turns, "257");
    expect(
      screen.getByRole("button", { name: "Publish new version" }),
    ).toBeDisabled();
    await user.clear(turns);
    await user.type(turns, "128");
    await user.click(
      screen.getByRole("button", { name: "Publish new version" }),
    );
    expect(await screen.findByText("Version 4")).toBeInTheDocument();
    const agent = await api.getAgent(id);
    expect(agent.versions[0]?.config.limits.maxTurns).toBe(128);
    expect(agent.versions[1]?.config.limits.maxTurns).toBe(32);
  });

  it("blocks publishing an agent version against an unapproved preset", async () => {
    const api = new DemoConsoleApi({ eventDelayMs: 60_000 });
    await expect(
      api.publishAgentVersion("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", {
        systemPrompt: "Answer support questions carefully.",
        modelPreset: "never-approved-v1",
        tools: [],
        sandbox: {
          enabled: false,
          provider: "local-fake",
          network: "none",
          capabilities: ["filesystem_read", "filesystem_write", "shell"],
        },
        limits: { maxTurns: 32, timeoutMs: 60_000 },
      }),
    ).rejects.toThrow(/not an approved model preset/u);
  });

  it("revalidates session queries after a resumable product event", async () => {
    class CountingApi extends DemoConsoleApi {
      calls = 0;
      override async listSessions(
        filters: Parameters<DemoConsoleApi["listSessions"]>[0],
      ) {
        this.calls += 1;
        return super.listSessions(filters);
      }
    }
    const api = new CountingApi({ eventDelayMs: 5 });
    renderConsole("/sessions", api);
    expect(
      await screen.findByText("Q3 contract extraction"),
    ).toBeInTheDocument();
    await waitFor(() => expect(api.calls).toBeGreaterThan(1));
    expect(
      sessionStorage.getItem(
        "oao:event-cursor:22222222-2222-4222-8222-222222222222",
      ),
    ).toBe("djE6NDI");
  });

  it("starts live SSE from 'now' on a fresh tab, refreshes once on open, and coalesces event bursts", async () => {
    const sessionId = "session_01J5QTXE7W9M2R6C4A8K3N1P0V";
    const api = new DemoConsoleApi({ eventDelayMs: 60_000 });
    const getUsage = vi.spyOn(api, "getSessionUsage");
    const listPending = vi.spyOn(api, "listPendingWork");
    let eventCallbacks:
      Parameters<DemoConsoleApi["connectEvents"]>[0] | undefined;
    const connectEvents = vi
      .spyOn(api, "connectEvents")
      .mockImplementation((input) => {
        eventCallbacks = input;
        return { close: () => undefined };
      });

    renderConsole(`/sessions/${sessionId}`, api);
    await screen.findByRole("complementary", { name: "Session details" });
    await waitFor(() => expect(connectEvents).toHaveBeenCalled());

    expect(eventCallbacks?.from).toBe("now");
    expect(eventCallbacks?.after).toBeUndefined();
    expect(eventCallbacks?.projectId).toBe(
      "22222222-2222-4222-8222-222222222222",
    );

    await waitFor(() => {
      expect(getUsage).toHaveBeenCalled();
      expect(listPending).toHaveBeenCalled();
    });
    const usageBeforeOpen = getUsage.mock.calls.length;
    const pendingBeforeOpen = listPending.mock.calls.length;

    // First onOpen triggers one catch-up refresh to close the gap between
    // initial REST reads and the server's from=now head lookup.
    eventCallbacks?.onOpen?.();
    await waitFor(() => {
      expect(getUsage.mock.calls.length).toBe(usageBeforeOpen + 1);
      expect(listPending.mock.calls.length).toBe(pendingBeforeOpen + 1);
    });

    // A subsequent onOpen (reconnect) does not trigger another refresh.
    const usageAfterOpen = getUsage.mock.calls.length;
    const pendingAfterOpen = listPending.mock.calls.length;
    eventCallbacks?.onOpen?.();
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(getUsage.mock.calls.length).toBe(usageAfterOpen);
    expect(listPending.mock.calls.length).toBe(pendingAfterOpen);

    for (let index = 0; index < 50; index += 1) {
      eventCallbacks?.onEvent({
        kind:
          index % 2 === 0
            ? "model.invocation_completed"
            : "tool_call.requested",
        aggregateId: `run-${index}`,
        publicPayload: { sessionId: `other-session-${index}` },
      } as unknown as ProductEvent);
    }

    await waitFor(() => {
      expect(getUsage.mock.calls.length).toBeGreaterThan(usageAfterOpen);
      expect(listPending.mock.calls.length).toBeGreaterThan(pendingAfterOpen);
    });
    expect(getUsage.mock.calls.length - usageAfterOpen).toBe(1);
    expect(listPending.mock.calls.length - pendingAfterOpen).toBe(1);
  });

  it("issues a fresh post-cursor read when the initial query is still pending on from=now open", async () => {
    const api = new DemoConsoleApi({ eventDelayMs: 60_000 });
    const initialPage = await api.listSessions({});
    const updatedPage = {
      ...initialPage,
      data: initialPage.data.map((session, index) =>
        index === 0 ? { ...session, title: "Updated during connect" } : session,
      ),
    };
    let resolveInitial: ((value: typeof initialPage) => void) | undefined;
    const listSessions = vi
      .spyOn(api, "listSessions")
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveInitial = resolve;
          }),
      )
      .mockResolvedValue(updatedPage);

    let eventCallbacks:
      Parameters<DemoConsoleApi["connectEvents"]>[0] | undefined;
    vi.spyOn(api, "connectEvents").mockImplementation((input) => {
      eventCallbacks = input;
      return { close: () => undefined };
    });

    renderConsole("/sessions", api);
    await waitFor(() => expect(listSessions).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(eventCallbacks).toBeDefined());

    // Stream opens and the coalesced flush runs while listSessions is still
    // pending with no cached data.
    eventCallbacks?.onOpen?.();
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(listSessions).toHaveBeenCalledTimes(1);

    // Once the pre-cursor initial request resolves, a fresh post-cursor read
    // runs and brings the view up to date.
    resolveInitial?.(initialPage);
    expect(
      await screen.findByText("Updated during connect"),
    ).toBeInTheDocument();
    expect(listSessions).toHaveBeenCalledTimes(2);
  });

  it("serializes overlapping SSE refreshes and flushes events that arrive mid-refresh", async () => {
    const api = new DemoConsoleApi({ eventDelayMs: 60_000 });
    const initialPage = await api.listSessions({});
    const finalPage = {
      ...initialPage,
      data: initialPage.data.map((session, index) =>
        index === 0 ? { ...session, title: "Picked up after flush" } : session,
      ),
    };

    let eventCallbacks:
      Parameters<DemoConsoleApi["connectEvents"]>[0] | undefined;
    vi.spyOn(api, "connectEvents").mockImplementation((input) => {
      eventCallbacks = input;
      return { close: () => undefined };
    });

    let inFlight = 0;
    let maxInFlight = 0;
    let callCount = 0;
    let resolveHeldRefresh: ((value: typeof initialPage) => void) | undefined;
    const listSessions = vi
      .spyOn(api, "listSessions")
      .mockImplementation(async () => {
        callCount += 1;
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
          if (callCount === 1) return initialPage;
          if (callCount === 2) {
            return await new Promise<typeof initialPage>((resolve) => {
              resolveHeldRefresh = resolve;
            });
          }
          return finalPage;
        } finally {
          inFlight -= 1;
        }
      });

    renderConsole("/sessions", api);
    expect(
      await screen.findByText("Q3 contract extraction"),
    ).toBeInTheDocument();
    await waitFor(() => expect(eventCallbacks).toBeDefined());
    expect(listSessions).toHaveBeenCalledTimes(1);

    // First event triggers refresh #1, which we hold open.
    eventCallbacks?.onEvent({
      kind: "run.state_changed",
      aggregateId: "run-1",
      publicPayload: { sessionId: "session-1", state: "running" },
    } as unknown as ProductEvent);
    await waitFor(() => expect(listSessions).toHaveBeenCalledTimes(2));
    expect(inFlight).toBe(1);

    // Another event arrives while refresh #1 is still in flight: it must not
    // start an overlapping request even after the 250ms coalesce window passes.
    eventCallbacks?.onEvent({
      kind: "run.state_changed",
      aggregateId: "run-2",
      publicPayload: { sessionId: "session-2", state: "completed" },
    } as unknown as ProductEvent);
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(listSessions).toHaveBeenCalledTimes(2);
    expect(maxInFlight).toBe(1);

    // Releasing refresh #1 schedules one follow-up flush that picks up event #2.
    resolveHeldRefresh?.(initialPage);
    expect(
      await screen.findByText("Picked up after flush"),
    ).toBeInTheDocument();
    expect(listSessions).toHaveBeenCalledTimes(3);
    expect(maxInFlight).toBe(1);
  });

  it("reconnects SSE to the new project from 'now' on A -> B -> A even with a saved cursor", async () => {
    const user = userEvent.setup();
    const projectA = "22222222-2222-4222-8222-222222222222";
    const projectB = "23232323-2323-4232-8232-232323232323";
    sessionStorage.setItem(`oao:event-cursor:${projectA}`, "djE6MTA");
    sessionStorage.setItem(`oao:event-cursor:${projectB}`, "djE6MjA");

    const api = new DemoConsoleApi({ eventDelayMs: 60_000 });
    const closed: string[] = [];
    const opened: Array<{ projectId?: string; from?: string; after?: string }> =
      [];
    vi.spyOn(api, "connectEvents").mockImplementation((input) => {
      opened.push({
        ...(input.projectId ? { projectId: input.projectId } : {}),
        ...(input.from ? { from: input.from } : {}),
        ...(input.after ? { after: input.after } : {}),
      });
      return {
        close: () => {
          closed.push(input.projectId ?? "");
        },
      };
    });

    renderConsole("/sessions", api);
    await waitFor(() => expect(opened).toHaveLength(1));
    expect(opened[0]).toEqual({
      projectId: projectA,
      after: "djE6MTA",
    });

    const projectSelect = await screen.findByRole("combobox", {
      name: "Project",
    });
    await user.selectOptions(projectSelect, projectB);
    await waitFor(() => expect(opened).toHaveLength(2));
    expect(closed).toContain(projectA);
    expect(opened[1]).toEqual({
      projectId: projectB,
      from: "now",
    });

    // A project switch opens the same section in the other project, so the
    // top bar is rendered again.
    await user.selectOptions(
      await screen.findByRole("combobox", { name: "Project" }),
      projectA,
    );
    await waitFor(() => expect(opened).toHaveLength(3));
    expect(closed).toContain(projectB);
    expect(opened[2]).toEqual({
      projectId: projectA,
      from: "now",
    });
  });

  it("renders the project usage and prompt cache dashboard with period, chart mode, and filters", async () => {
    const user = userEvent.setup();
    const api = new DemoConsoleApi({ eventDelayMs: 60_000 });
    renderConsole("/usage", api);

    expect(
      await screen.findByRole("heading", { name: "Usage & prompt cache" }),
    ).toBeInTheDocument();
    const kpis = await screen.findByRole("region", { name: "Key metrics" });
    expect(within(kpis).getByText("Total cost")).toBeInTheDocument();
    expect(within(kpis).getByText("Cache hit rate")).toBeInTheDocument();
    expect(within(kpis).getByText("Net cache savings")).toBeInTheDocument();
    expect(within(kpis).getByText("Throughput")).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { name: "Prompt cache lifetime comparison" }),
    ).toBeInTheDocument();
    expect(screen.getByText("1 hour")).toBeInTheDocument();
    expect(screen.getByText("12 hours")).toBeInTheDocument();
    expect(screen.getByText("Provider default")).toBeInTheDocument();

    // Each KPI breaks its headline down into label/value rows
    expect(within(kpis).getByText("Uncached input")).toBeInTheDocument();
    expect(within(kpis).getByText("Long hits (>5m)")).toBeInTheDocument();
    expect(within(kpis).getByText("Runs started")).toBeInTheDocument();

    // The three tables scroll inside their panels and right-align figures
    for (const name of [
      "Cache lifetime table",
      "Usage by agent",
      "Usage by model",
    ]) {
      const table = screen.getByRole("region", { name });
      expect(table.className).toContain("table-scroll");
      expect(
        within(table).getByRole("columnheader", { name: "Net savings" })
          .className,
      ).toContain("numeric");
      expect(
        within(table).getByRole("columnheader", { name: "Long hits (>5m)" })
          .className,
      ).toContain("numeric");
    }
    const cacheLifetimeTable = screen.getByRole("region", {
      name: "Cache lifetime table",
    });
    expect(
      within(cacheLifetimeTable).getByRole("columnheader", {
        name: "5m / 1h writes",
      }).className,
    ).toContain("numeric");
    // A model row names its full key in a tooltip, since the cell truncates
    const byModel = screen.getByRole("region", { name: "Usage by model" });
    expect(
      within(byModel).getByTitle("anthropic/claude-sonnet-4.6"),
    ).toBeInTheDocument();
    expect(
      within(byModel).getAllByRole("button", { name: "Filter" }).length,
    ).toBeGreaterThan(0);

    // The axis starts at zero, and no tick label is drawn twice
    const cacheChart = screen.getByRole("img", {
      name: "Project prompt cache tokens over time",
    });
    const tickLabels = [...cacheChart.querySelectorAll("text")].map(
      (node) => node.textContent,
    );
    expect(tickLabels[0]).toBe("0");
    expect(new Set(tickLabels).size).toBe(tickLabels.length);

    // Switch chart mode to Cost
    await user.click(screen.getByRole("button", { name: "Cost" }));
    expect(
      screen.getByRole("img", { name: "Project model cost over time" }),
    ).toBeInTheDocument();

    // Switch period to 30 days (daily buckets)
    await user.click(screen.getByRole("button", { name: "30 days" }));
    expect(
      await screen.findByText(/Cost over time \(daily UTC\)/u),
    ).toBeInTheDocument();

    // Filter to a single agent and confirm only that agent and its models remain
    await user.selectOptions(
      screen.getByRole("combobox", { name: "Filter by agent" }),
      "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    );
    await waitFor(() => {
      expect(screen.queryByText("12 hours")).not.toBeInTheDocument();
    });
    expect(screen.getByText("1 hour")).toBeInTheDocument();
    const modelSelect = screen.getByRole("combobox", {
      name: "Filter by model",
    });
    expect(
      within(modelSelect).queryByRole("option", { name: "openai/gpt-6.1-sol" }),
    ).not.toBeInTheDocument();
    expect(
      within(modelSelect).getByRole("option", {
        name: "anthropic/claude-sonnet-4.6",
      }),
    ).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(await screen.findByText("12 hours")).toBeInTheDocument();

    // Selecting one model keeps other active models selectable in the picker
    await user.selectOptions(modelSelect, "anthropic/claude-sonnet-4.6");
    await waitFor(() => {
      expect(screen.queryByText("12 hours")).not.toBeInTheDocument();
    });
    await user.selectOptions(modelSelect, "openai/gpt-6.1-sol");
    expect(await screen.findByText("12 hours")).toBeInTheDocument();

    // Switching projects resets agent and model filters and never leaks the prior project's filter
    const dashboardSpy = vi.spyOn(api, "getProjectUsageDashboard");
    const projectSelect = await screen.findByRole("combobox", {
      name: "Project",
    });
    await user.selectOptions(
      projectSelect,
      "23232323-2323-4232-8232-232323232323",
    );
    await waitFor(() => {
      expect(
        (
          screen.getByRole("combobox", {
            name: "Filter by model",
          }) as HTMLSelectElement
        ).value,
      ).toBe("");
      expect(dashboardSpy).toHaveBeenCalled();
    });
    for (const [query] of dashboardSpy.mock.calls) {
      expect(query?.model).toBeUndefined();
      expect(query?.agentId).toBeUndefined();
    }
  });

  it("labels partial cache savings coverage when some cached calls lack itemized rates", async () => {
    const api = new DemoConsoleApi({ eventDelayMs: 60_000 });
    const base = await api.getProjectUsageDashboard({ bucket: "hour" });
    vi.spyOn(api, "getProjectUsageDashboard").mockResolvedValue({
      ...base,
      summary: {
        ...base.summary,
        cachedCalls: 10,
        cacheSavingsCalls: 4,
      },
      byCacheTtl: base.byCacheTtl.map((row, index) =>
        index === 0
          ? { ...row, cachedCalls: 10, cacheSavingsCalls: 4 }
          : index === 1
            ? {
                ...row,
                cachedCalls: 6,
                cacheSavingsCalls: 0,
                estimatedCacheSavingsMicrounits: null,
              }
            : row,
      ),
    });
    renderConsole("/usage", api);
    const kpis = await screen.findByRole("region", { name: "Key metrics" });
    expect(within(kpis).getByText("Partial (40.0%)")).toBeInTheDocument();
    expect(
      within(kpis).getByText(
        /Estimated from 4 of 10 cached calls with itemized pricing\./u,
      ),
    ).toBeInTheDocument();
    expect(screen.getByText("4/10 calls")).toBeInTheDocument();
    expect(screen.getByText("0/6 calls")).toBeInTheDocument();

    // Demo throughput does not inflate when `to` extends into future buckets
    const fixedNow = Date.parse("2026-11-04T15:30:00.000Z");
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(fixedNow);
    try {
      const fromIso = new Date(fixedNow - 6 * 3_600_000).toISOString();
      const demoApi = new DemoConsoleApi({ eventDelayMs: 60_000 });
      const toNow = await demoApi.getProjectUsageDashboard({
        from: fromIso,
        to: new Date(fixedNow).toISOString(),
        bucket: "hour",
      });
      const toFuture = await demoApi.getProjectUsageDashboard({
        from: fromIso,
        to: new Date(fixedNow + 12 * 3_600_000).toISOString(),
        bucket: "hour",
      });
      expect(toFuture.summary.modelCalls).toBe(toNow.summary.modelCalls);
      expect(toFuture.summary.callsPerHour).toBeCloseTo(
        toNow.summary.callsPerHour,
        6,
      );
    } finally {
      nowSpy.mockRestore();
    }
  });
});
it("finishes a Sentry callback in its original project and saves the selected destination", async () => {
  const user = userEvent.setup();
  const api: ConsoleApi = new DemoConsoleApi({ eventDelayMs: 60000 });
  const status = { configured: true, oauthAvailable: true, connection: null };
  vi.spyOn(api, "getSentry").mockResolvedValue(status);
  const exchange = vi
    .spyOn(api, "exchangeSentryCode")
    .mockResolvedValue({ choices: ["team"] });
  const projects = vi
    .spyOn(api, "listSentryProjects")
    .mockResolvedValue({ choices: ["agents"] });
  const save = vi.spyOn(api, "saveSentry").mockResolvedValue(status);
  sessionStorage.setItem(
    "oao.sentry.authorization.state1",
    DEMO_PROJECT.slice(1),
  );
  render(
    <MemoryRouter
      initialEntries={["/sentry/callback?state=state1&code=test-code"]}
    >
      <ConsoleApp api={api} />
    </MemoryRouter>,
  );
  await user.selectOptions(
    await screen.findByLabelText("Sentry organization"),
    "team",
  );
  expect(exchange).toHaveBeenCalledExactlyOnceWith({
    state: "state1",
    code: "test-code",
  });
  expect(sessionStorage.getItem("oao.sentry.authorization.state1")).toBeNull();
  const option = await screen.findByRole("option", { name: "agents" });
  expect(projects).toHaveBeenCalledWith("team");
  await user.selectOptions(screen.getByLabelText("Sentry project"), option);
  await user.click(screen.getByRole("button", { name: "Save connection" }));
  await waitFor(() =>
    expect(save).toHaveBeenCalledWith({
      destination: { organization: "team", project: "agents" },
      environment: "production",
      minimumLevel: "error",
      eventTypes: null,
    }),
  );
});

it("connects a Sentry DSN and lets an admin filter, test and disconnect it", async () => {
  const user = userEvent.setup();
  const api = new DemoConsoleApi({ eventDelayMs: 60000 });
  const { queryClient } = renderConsole("/integrations", api);
  const secret = "https://fakepublickey@ingest.example.org/1";
  await user.type(await screen.findByLabelText("Sentry DSN"), secret);
  await user.click(screen.getByRole("checkbox", { name: /All event types/u }));
  await user.click(screen.getByRole("checkbox", { name: /sandbox\.\*/u }));
  vi.spyOn(api, "getSentry").mockRejectedValueOnce(new Error("offline"));
  await act(() => queryClient.refetchQueries({ queryKey: ["sentry"] }));
  await screen.findByText(/Couldn’t refresh Sentry status/u);
  expect(screen.getByLabelText("Sentry DSN")).toHaveValue(secret);
  await user.click(screen.getByRole("button", { name: "Save connection" }));
  await screen.findByText("Connected");
  expect(JSON.stringify(await api.getSentry())).not.toContain(secret);
  expect((await api.getSentry()).connection?.eventTypes).toEqual(["sandbox.*"]);
  await user.click(screen.getByRole("button", { name: "Send test event" }));
  await screen.findByText("Demo test complete.");
  await user.click(screen.getByRole("button", { name: "Disconnect" }));
  await user.click(
    within(screen.getByRole("dialog")).getByRole("button", {
      name: "Disconnect",
    }),
  );
  await screen.findByText("Disconnected");
});

it("opens completion logs from usage and names each call by its prompt", async () => {
  const user = userEvent.setup();
  const { api } = renderConsole("/usage");
  const table = await screen.findByRole("region", { name: "Usage by agent" });
  const link = within(table).getByRole("link", { name: "Completions" });
  expect(link).toHaveAttribute("href", DEMO_PROJECT + "/completions");
  expect(
    screen.getByRole("option", { name: "Completions (no agent)" }),
  ).toBeInTheDocument();
  await user.click(link);
  expect(
    await screen.findByRole("heading", { name: "Completions" }),
  ).toBeInTheDocument();
  expect(screen.getByRole("link", { name: "Completions" })).toHaveAttribute(
    "aria-current",
    "page",
  );
  expect(await screen.findByText("Content not stored")).toBeInTheDocument();
  const status = screen.getByRole("combobox", { name: "Status" });
  await user.selectOptions(status, "interrupted");
  expect(
    await screen.findByText("interrupted", { selector: "span" }),
  ).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Clear filters" }));
  const rows = await api.listCompletions({ limit: 1 });
  expect(rows.pageInfo.hasMore).toBe(true);
  expect(rows.data[0]).not.toHaveProperty("messages");
  await user.click(
    (await screen.findAllByRole("link", { name: rows.data[0]!.preview! }))[0]!,
  );
  expect(
    await screen.findByRole("heading", {
      name: "The order arrives on 12 May.",
    }),
  ).toBeInTheDocument();
  expect(screen.getByText("API key “Backend”")).toBeInTheDocument();
  expect(screen.getByText("Response format")).toBeInTheDocument();
  expect(screen.getByText("Request settings")).toBeInTheDocument();
});
