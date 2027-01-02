import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useState } from "react";
import { Route, Routes } from "react-router";
import type { ConsoleApi } from "./api/types";
import { ConsoleApiProvider } from "./api/context";
import { AppLayout } from "./components/layout";
import { Navigate } from "./components/project-link";
import { HomeProjectRedirect, ProjectScope } from "./components/project-scope";
import { ToastProvider } from "./components/feedback";
import { AgentDetailPage, AgentsPage } from "./pages/agents";
import { ModelsPage } from "./pages/models";
import { PendingWorkPage } from "./pages/pending-work";
import { CompletionDetailPage, CompletionsPage } from "./pages/completions";
import { SessionDetailPage, SessionsPage } from "./pages/sessions";
import { SkillDetailPage, SkillsPage } from "./pages/skills";
import { IntegrationsPage, SentryCallback } from "./pages/integrations";
import { SettingsPage } from "./pages/settings";
import { StorageBrowserPage } from "./pages/storage-browser";
import { McpPage } from "./pages/mcp";
import { UsageDashboardPage } from "./pages/usage";

export function ConsoleApp({
  api,
  queryClient,
}: {
  readonly api?: ConsoleApi;
  readonly queryClient?: QueryClient;
}) {
  const [defaultClient] = useState(
    () =>
      new QueryClient({
        defaultOptions: { queries: { staleTime: 15_000, retry: false } },
      }),
  );
  const client = queryClient ?? defaultClient;
  const routes = (
    // Every page belongs to a project: `/<projectId>/sessions/<id>`. A path
    // without a project opens in the project the user last opened.
    <Routes>
      <Route index element={<HomeProjectRedirect />} />
      <Route path="sentry/callback" element={<SentryCallback />} />
      <Route path=":projectId" element={<ProjectScope />}>
        <Route element={<AppLayout />}>
          <Route index element={<Navigate to="/agents" replace />} />
          <Route path="agents" element={<AgentsPage />} />
          <Route path="agents/:agentId" element={<AgentDetailPage />} />
          <Route path="skills" element={<SkillsPage />} />
          <Route path="skills/:skillId" element={<SkillDetailPage />} />
          <Route path="models" element={<ModelsPage />} />
          <Route path="usage" element={<UsageDashboardPage />} />
          <Route path="completions" element={<CompletionsPage />} />
          <Route
            path="completions/:completionId"
            element={<CompletionDetailPage />}
          />
          <Route path="sessions" element={<SessionsPage />} />
          <Route path="sessions/:sessionId" element={<SessionDetailPage />} />
          <Route path="pending-work" element={<PendingWorkPage />} />
          <Route path="organization" element={<SettingsPage />} />
          <Route path="projects" element={<SettingsPage />} />
          <Route path="members" element={<SettingsPage />} />
          <Route path="api-keys" element={<SettingsPage />} />
          <Route path="sandbox-providers" element={<SettingsPage />} />
          <Route path="storage-providers" element={<SettingsPage />} />
          <Route path="integrations" element={<IntegrationsPage />} />
          <Route path="event-webhooks" element={<SettingsPage />} />
          <Route path="mcp" element={<McpPage />} />
          <Route
            path="storage-providers/:providerId"
            element={<StorageBrowserPage />}
          />
          <Route path="settings" element={<SettingsPage />} />
          <Route path="settings/hosting" element={<SettingsPage />} />
          <Route path="*" element={<Navigate to="/agents" replace />} />
        </Route>
      </Route>
      <Route path="*" element={<HomeProjectRedirect />} />
    </Routes>
  );
  const shell = <ToastProvider>{routes}</ToastProvider>;
  return (
    <QueryClientProvider client={client}>
      {api ? (
        <ConsoleApiProvider api={api}>{shell}</ConsoleApiProvider>
      ) : (
        <ConsoleApiProvider>{shell}</ConsoleApiProvider>
      )}
    </QueryClientProvider>
  );
}
