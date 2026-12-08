import { requestStatus } from "../api/errors";
import type { ProjectContext } from "../api/types";

/** The project's name as the console lists it, or its ID when it is not listed. */
export function projectLabel(
  context: Pick<ProjectContext, "projects"> | undefined,
  projectId: string,
): string {
  const id = projectId.toLowerCase();
  return (
    context?.projects.find((project) => project.id.toLowerCase() === id)
      ?.name ?? projectId
  );
}

/** The heading for a project the console could not open. */
export function projectAccessTitle(
  context: Pick<ProjectContext, "projects"> | undefined,
  projectId: string,
): string {
  const label = projectLabel(context, projectId);
  return label === projectId
    ? `Can’t open project ${projectId}`
    : `Can’t open “${label}”`;
}

/**
 * Why the console could not open a project, naming it, in words the reader
 * can act on. The API refuses a project the signed-in user is not a member of
 * with 403, and answers the same way for an ID it does not know, so a project
 * the console does not list reads as "unknown or no access".
 */
export function projectOpenFailure(
  error: unknown,
  context: Pick<ProjectContext, "projects"> | undefined,
  projectId: string,
): string {
  const label = projectLabel(context, projectId);
  const listed = label !== projectId;
  const status = requestStatus(error);
  if (status === 403 || status === 404)
    return listed
      ? `You don’t have access to the project “${label}”. Your account is not a member of it. Ask an owner or admin of that project to add you under Members, then try again.`
      : `The project ${projectId} doesn’t exist in this organization, or you don’t have access to it. Ask an owner or admin of that project to add you under Members, then try again.`;
  const reason = error instanceof Error ? error.message : String(error);
  return `The project “${label}” could not be opened: ${reason}`;
}
