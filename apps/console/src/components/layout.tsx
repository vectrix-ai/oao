import {
  Activity,
  BarChart3,
  Box,
  BookOpen,
  Bot,
  Boxes,
  CircleHelp,
  Clock3,
  MessagesSquare,
  Cpu,
  Database,
  KeyRound,
  Layers3,
  LogOut,
  Menu,
  Settings,
  Server,
  Plug,
  Users,
  Webhook,
  X,
  type LucideIcon,
} from "lucide-react";
import { useMutation, useQuery } from "@tanstack/react-query";
import {
  Link as RouterLink,
  Outlet,
  useLocation,
  useNavigate as useRouterNavigate,
} from "react-router";
import { useEffect, useRef, useState } from "react";
import { requestStatus } from "../api/errors";
import { useApi, useProjectEvents } from "../api/context";
import { Button, IconButton } from "./button";
import { BadgeCount, Chip } from "./chip";
import { useToast } from "./feedback";
import { initials } from "./format";
import { Page } from "./page";
import { projectAccessTitle, projectOpenFailure } from "./project-access";
import { NavLink, useUrlProjectId } from "./project-link";
import { ErrorState, LoadingState, ProjectAccessState } from "./states";

interface NavItem {
  readonly to: string;
  readonly label: string;
  readonly icon: LucideIcon;
  /** Queue key whose outstanding count is surfaced as a badge. */
  readonly queue?: "pending-work";
}

/**
 * Navigation is grouped by intent, matching the console design system:
 * build the thing, observe it running, configure the tenancy around it.
 */
const navGroups: readonly {
  readonly label: string;
  readonly items: readonly NavItem[];
}[] = [
  {
    label: "Build",
    items: [
      { to: "/agents", label: "Agents", icon: Bot },
      { to: "/skills", label: "Skills", icon: BookOpen },
      { to: "/models", label: "Models", icon: Cpu },
    ],
  },
  {
    label: "Observe",
    items: [
      { to: "/usage", label: "Usage", icon: BarChart3 },
      { to: "/sessions", label: "Sessions", icon: Clock3 },
      { to: "/completions", label: "Completions", icon: MessagesSquare },
      {
        to: "/pending-work",
        label: "Pending Work",
        icon: Activity,
        queue: "pending-work",
      },
    ],
  },
  {
    label: "Configure",
    items: [
      { to: "/organization", label: "Organization", icon: Boxes },
      { to: "/projects", label: "Projects", icon: Layers3 },
      { to: "/members", label: "Members", icon: Users },
      { to: "/api-keys", label: "API keys", icon: KeyRound },
      { to: "/sandbox-providers", label: "Sandbox providers", icon: Box },
      { to: "/storage-providers", label: "Storage providers", icon: Database },
      { to: "/mcp", label: "MCP connections", icon: Server },
      { to: "/integrations", label: "Integrations", icon: Plug },
      { to: "/event-webhooks", label: "Webhooks", icon: Webhook },
      { to: "/settings", label: "Settings", icon: Settings },
    ],
  },
];

export function AppLayout() {
  const api = useApi();
  const notify = useToast();
  const navigate = useRouterNavigate();
  const location = useLocation();
  const projectId = useUrlProjectId() ?? "";
  const context = useQuery({
    queryKey: ["context"],
    queryFn: () => api.getContext(),
  });
  const accessRefused = requestStatus(context.error) === 403;
  // The project list and names for a project the user may not open.
  const home = useQuery({
    queryKey: ["home-context"],
    queryFn: () => api.getHomeContext(),
    enabled: accessRefused,
  });
  const listing = context.data ?? home.data;
  const pendingWork = useQuery({
    queryKey: ["pending-work"],
    queryFn: () => api.listPendingWork(),
    enabled: context.isSuccess,
  });
  const events = useProjectEvents();
  const [mobileOpen, setMobileOpen] = useState(false);
  const principal = listing?.currentPrincipal;
  const logout = useMutation({
    mutationFn: () => api.logout(),
    onError: () => notify("Logout failed. Please try again.", "danger"),
  });
  // `/` opens the project the user last opened.
  const openedProject = context.data?.project.id;
  const rememberedProject = useRef<string | null>(null);
  useEffect(() => {
    if (!openedProject || rememberedProject.current === openedProject) return;
    rememberedProject.current = openedProject;
    api.openProject(openedProject).catch(() => undefined);
  }, [api, openedProject]);
  /** The same section of another project; a detail page has no twin there. */
  const openProject = (nextProjectId: string) => {
    const section = location.pathname.split("/").filter(Boolean)[1] ?? "agents";
    navigate(`/${nextProjectId}/${section}`);
  };
  const queueCounts = { "pending-work": pendingWork.data?.length ?? 0 };

  return (
    <div className="app">
      <a className="skip-link" href="#main-content">
        Skip to content
      </a>
      <header className="topbar">
        <IconButton
          className="topbar-menu"
          label="Open navigation"
          onClick={() => setMobileOpen(true)}
        >
          <Menu size={18} />
        </IconButton>
        <NavLink className="topbar-brand" to="/agents">
          <img src="/brand/oao-wordmark-black.png" alt="OAO" />
          <span className="product">Console</span>
        </NavLink>
        <div className="context-switcher">
          <select
            className="select context-select"
            aria-label="Organization"
            value={listing?.organization.id ?? ""}
            onChange={() => undefined}
          >
            {listing ? (
              <option value={listing.organization.id}>
                {listing.organization.name}
              </option>
            ) : (
              <option value="">Loading…</option>
            )}
          </select>
          <span className="sep" aria-hidden="true">
            /
          </span>
          <select
            className="select context-select"
            aria-label="Project"
            value={projectId}
            onChange={(event) => {
              if (event.target.value && event.target.value !== projectId)
                openProject(event.target.value);
            }}
          >
            {listing?.projects.some((project) => project.id === projectId) ===
            false ? (
              <option value={projectId}>{projectId}</option>
            ) : null}
            {listing?.projects.map((project) => (
              <option key={project.id} value={project.id}>
                {project.name}
              </option>
            ))}
          </select>
        </div>
        <span className="topbar-spacer" />
        <div className="topbar-actions">
          <ConnectionChip
            connected={events.connected}
            error={events.error !== null}
          />
          {principal ? (
            <div className="user-chip">
              <span className="avatar" aria-hidden="true">
                {initials(principal.displayName)}
              </span>
              <span className="who">
                <strong>{principal.displayName}</strong>
                <span>{principal.role}</span>
              </span>
            </div>
          ) : null}
          {principal && listing?.authProvider === "workos" ? (
            <Button
              size="sm"
              variant="ghost"
              aria-label="Log out"
              loading={logout.isPending}
              icon={<LogOut size={14} />}
              onClick={() => logout.mutate()}
            >
              <span className="hide-sm">Log out</span>
            </Button>
          ) : null}
        </div>
      </header>
      <div className="app-body">
        <nav
          className={`sidenav${mobileOpen ? " sidenav--open" : ""}`}
          aria-label="Primary navigation"
        >
          <div className="sidenav-head">
            <img src="/brand/oao-wordmark-black.png" alt="OAO" height={14} />
            <IconButton
              className="sidenav-close"
              label="Close navigation"
              onClick={() => setMobileOpen(false)}
            >
              <X size={18} />
            </IconButton>
          </div>
          {navGroups.map((group) => (
            <div key={group.label}>
              <span className="nav-group">{group.label}</span>
              {group.items.map(({ to, label, icon: Icon, queue }) => {
                const count = queue ? queueCounts[queue] : 0;
                return (
                  <NavLink
                    key={to}
                    to={to}
                    onClick={() => setMobileOpen(false)}
                  >
                    <Icon size={16} aria-hidden="true" />
                    {label}
                    {count > 0 ? <BadgeCount value={count} /> : null}
                  </NavLink>
                );
              })}
            </div>
          ))}
          <div className="sidenav-foot">
            <NavLink
              to="/settings/hosting"
              onClick={() => setMobileOpen(false)}
            >
              <CircleHelp size={16} aria-hidden="true" />
              Hosting diagnostics
            </NavLink>
          </div>
        </nav>
        {mobileOpen ? (
          <button
            className="sidenav-scrim"
            aria-label="Close navigation"
            onClick={() => setMobileOpen(false)}
          />
        ) : null}
        <main className="app-main" id="main-content">
          {accessRefused ? (
            <Page>
              <ProjectAccessState
                title={projectAccessTitle(listing, projectId)}
                message={projectOpenFailure(context.error, listing, projectId)}
                retry={() => void context.refetch()}
                {...(home.data && home.data.project.id !== projectId
                  ? {
                      action: (
                        <RouterLink
                          className="btn btn--sm"
                          to={`/${home.data.project.id}/agents`}
                        >
                          Open {home.data.project.name}
                        </RouterLink>
                      ),
                    }
                  : {})}
              />
            </Page>
          ) : context.isSuccess ? (
            // Pages read the project only once the console may open it.
            <Outlet />
          ) : context.isError ? (
            <Page>
              <ErrorState
                error={context.error}
                retry={() => void context.refetch()}
              />
            </Page>
          ) : (
            <Page>
              <LoadingState label="Opening project" />
            </Page>
          )}
        </main>
      </div>
    </div>
  );
}

function ConnectionChip({
  connected,
  error,
}: {
  readonly connected: boolean;
  readonly error: boolean;
}) {
  const tone = error ? "warning" : connected ? "success" : "neutral";
  const short = error
    ? "Events reconnecting"
    : connected
      ? "Live events"
      : "Connecting events";
  const full = error
    ? "Events reconnecting"
    : connected
      ? "Live events connected"
      : "Connecting events";
  return (
    <Chip tone={tone} live={connected && !error}>
      {/* The chip shrinks to a dot on narrow viewports, so the full status
          stays available to assistive technology either way. */}
      <span className="hide-sm" aria-hidden="true">
        {short}
      </span>
      <span className="sr-only">{full}</span>
    </Chip>
  );
}
