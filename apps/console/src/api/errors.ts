/**
 * A request the API refused, with its HTTP status and error code, so a view
 * can tell "you have no access" (403) apart from "it does not exist" (404).
 */
export class ConsoleRequestError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
  ) {
    super(message);
    this.name = "ConsoleRequestError";
  }
}

/** The HTTP status of a refused request, or undefined for any other failure. */
export function requestStatus(error: unknown): number | undefined {
  return error instanceof ConsoleRequestError ? error.status : undefined;
}
