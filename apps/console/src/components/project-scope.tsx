import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useLayoutEffect, useState } from "react";
import { Navigate, Outlet, useLocation, useParams } from "react-router";
import { useApi } from "../api/context";
import { Page } from "./page";
import { ErrorState, LoadingState } from "./states";

const PROJECT_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/**
 * `/:projectId/…`: binds the API to the project the URL names, so every view
 * below reads that project, and two tabs can show two projects. Switching
 * projects drops everything cached for the previous one. A first segment
 * that is not a project ID is an older link without a project.
 */
export function ProjectScope() {
  const { projectId = "" } = useParams();
  if (!PROJECT_ID.test(projectId)) return <HomeProjectRedirect />;
  return <ProjectScopeFor projectId={projectId.toLowerCase()} />;
}

function ProjectScopeFor({ projectId }: { readonly projectId: string }) {
  const api = useApi();
  const queryClient = useQueryClient();
  const [boundProject, setBoundProject] = useState<string | null>(null);
  useLayoutEffect(() => {
    api.setProjectId(projectId);
    setBoundProject((previous) => {
      if (previous !== null && previous !== projectId)
        queryClient.removeQueries();
      return projectId;
    });
  }, [api, projectId, queryClient]);
  useLayoutEffect(() => () => api.setProjectId(null), [api]);
  if (boundProject !== projectId) return null;
  return <Outlet key={projectId} />;
}

/**
 * A link without a project (`/`, `/sessions/<id>`, a bookmark from before
 * project URLs) opens in the project the user last opened.
 */
export function HomeProjectRedirect() {
  const api = useApi();
  const location = useLocation();
  const home = useQuery({
    queryKey: ["home-context"],
    queryFn: () => api.getHomeContext(),
  });
  if (home.isPending)
    return (
      <Page>
        <LoadingState label="Opening your project" />
      </Page>
    );
  if (home.isError)
    return (
      <Page>
        <ErrorState error={home.error} retry={() => void home.refetch()} />
      </Page>
    );
  const path =
    location.pathname === "/" || location.pathname === ""
      ? "/agents"
      : location.pathname;
  return (
    <Navigate
      to={`/${home.data.project.id}${path}${location.search}${location.hash}`}
      replace
    />
  );
}
