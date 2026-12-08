/**
 * Project-scoped navigation. Every console page lives under `/<projectId>/…`,
 * so pages write app paths as before (`/sessions/<id>`) and these wrappers
 * put the URL's project in front. Relative paths, query-only links and
 * history steps pass through unchanged.
 */
import { forwardRef, useCallback } from "react";
import {
  Link as RouterLink,
  Navigate as RouterNavigate,
  NavLink as RouterNavLink,
  useNavigate as useRouterNavigate,
  useParams,
  type LinkProps,
  type NavigateOptions,
  type NavigateProps,
  type NavLinkProps,
  type To,
} from "react-router";

/** The project the console URL names, or undefined outside a project. */
export function useUrlProjectId(): string | undefined {
  return useParams().projectId;
}

function scoped(projectId: string | undefined, to: To): To {
  if (!projectId) return to;
  if (typeof to === "string")
    return to.startsWith("/") ? `/${projectId}${to}` : to;
  return to.pathname?.startsWith("/")
    ? { ...to, pathname: `/${projectId}${to.pathname}` }
    : to;
}

/** Puts the URL's project in front of an app path such as `/sessions`. */
export function useProjectPath(): (to: To) => To {
  const projectId = useUrlProjectId();
  return useCallback((to: To) => scoped(projectId, to), [projectId]);
}

export const Link = forwardRef<HTMLAnchorElement, LinkProps>(
  function ProjectLink({ to, ...props }, ref) {
    return <RouterLink ref={ref} to={useProjectPath()(to)} {...props} />;
  },
);

export const NavLink = forwardRef<HTMLAnchorElement, NavLinkProps>(
  function ProjectNavLink({ to, ...props }, ref) {
    return <RouterNavLink ref={ref} to={useProjectPath()(to)} {...props} />;
  },
);

export function Navigate({ to, ...props }: NavigateProps) {
  return <RouterNavigate to={useProjectPath()(to)} {...props} />;
}

export function useNavigate(): {
  (to: To, options?: NavigateOptions): void | Promise<void>;
  (delta: number): void | Promise<void>;
} {
  const navigate = useRouterNavigate();
  const projectPath = useProjectPath();
  return useCallback(
    (to: To | number, options?: NavigateOptions) =>
      typeof to === "number"
        ? navigate(to)
        : navigate(projectPath(to), options),
    [navigate, projectPath],
  ) as ReturnType<typeof useNavigate>;
}
