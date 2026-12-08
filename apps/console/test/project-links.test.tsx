import { QueryClient } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";
import { ConsoleApp } from "../src/app";
import { DemoConsoleApi } from "../src/api/context";
import { ConsoleRequestError } from "../src/api/errors";

const SESSION_ID = "session_01J5QTXE7W9M2R6C4A8K3N1P0V";
const CURRENT_PROJECT_ID = "22222222-2222-4222-8222-222222222222";
const OTHER_PROJECT_ID = "23232323-2323-4232-8232-232323232323";

function renderConsole(path: string, api: DemoConsoleApi) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
  return render(
    <MemoryRouter initialEntries={[path]}>
      <ConsoleApp api={api} queryClient={queryClient} />
    </MemoryRouter>,
  );
}

/**
 * The session page is the console's heaviest view; its first render in a
 * cold CI worker can take longer than Testing Library's one-second default.
 */
function findSessionTranscript(): Promise<HTMLElement> {
  return screen.findByRole(
    "button",
    { name: /^lookup_customer/u },
    { timeout: 10_000 },
  );
}

function notProvisioned(): ConsoleRequestError {
  return new ConsoleRequestError(
    403,
    "The signed-in principal is not provisioned in that project",
    "forbidden",
  );
}

describe("project links to a session", () => {
  it("opens the linked project before reading the session", async () => {
    const api = new DemoConsoleApi({ eventDelayMs: 60_000 });
    const currentProject = (await api.getContext()).project.id;
    expect(currentProject).toBe(CURRENT_PROJECT_ID);
    const openProject = vi.spyOn(api, "openProject");
    const getSession = vi.spyOn(api, "getSession");

    renderConsole(`/sessions/${SESSION_ID}?project=${OTHER_PROJECT_ID}`, api);

    expect(await findSessionTranscript()).toBeInTheDocument();
    expect(openProject).toHaveBeenCalledExactlyOnceWith(OTHER_PROJECT_ID);
    // The session is only read once the linked project is the open one.
    expect(openProject.mock.invocationCallOrder[0]).toBeLessThan(
      getSession.mock.invocationCallOrder[0] ?? 0,
    );
    expect(screen.getByRole("combobox", { name: "Project" })).toHaveValue(
      OTHER_PROJECT_ID,
    );
  });

  it("does not undo a project the user picks in the top bar after following a link", async () => {
    const user = userEvent.setup();
    const api = new DemoConsoleApi({ eventDelayMs: 60_000 });
    const openProject = vi.spyOn(api, "openProject");

    renderConsole(`/sessions/${SESSION_ID}?project=${OTHER_PROJECT_ID}`, api);
    expect(await findSessionTranscript()).toBeInTheDocument();
    const select = screen.getByRole("combobox", { name: "Project" });
    await user.selectOptions(select, CURRENT_PROJECT_ID);

    await waitFor(() => expect(select).toHaveValue(CURRENT_PROJECT_ID));
    expect(openProject.mock.calls).toEqual([
      [OTHER_PROJECT_ID],
      [CURRENT_PROJECT_ID],
    ]);
  });

  it("does not undo a top-bar switch when the link named the project already open", async () => {
    const user = userEvent.setup();
    const api = new DemoConsoleApi({ eventDelayMs: 60_000 });
    const openProject = vi.spyOn(api, "openProject");

    renderConsole(`/sessions/${SESSION_ID}?project=${CURRENT_PROJECT_ID}`, api);
    expect(await findSessionTranscript()).toBeInTheDocument();
    const select = screen.getByRole("combobox", { name: "Project" });
    await user.selectOptions(select, OTHER_PROJECT_ID);

    await waitFor(() => expect(select).toHaveValue(OTHER_PROJECT_ID));
    expect(await findSessionTranscript()).toBeInTheDocument();
    expect(openProject.mock.calls).toEqual([[OTHER_PROJECT_ID]]);
  });

  it("reads the session straight away when the linked project is already open", async () => {
    const api = new DemoConsoleApi({ eventDelayMs: 60_000 });
    const openProject = vi.spyOn(api, "openProject");

    renderConsole(`/sessions/${SESSION_ID}?project=${CURRENT_PROJECT_ID}`, api);

    expect(await findSessionTranscript()).toBeInTheDocument();
    expect(openProject).not.toHaveBeenCalled();
  });

  it("names the project and the access it needs when the user is not a member", async () => {
    const user = userEvent.setup();
    const api = new DemoConsoleApi({ eventDelayMs: 60_000 });
    const openProject = vi
      .spyOn(api, "openProject")
      .mockRejectedValue(notProvisioned());
    const getSession = vi.spyOn(api, "getSession");

    renderConsole(`/sessions/${SESSION_ID}?project=${OTHER_PROJECT_ID}`, api);

    const panel = await screen.findByRole("alert");
    expect(
      within(panel).getByRole("heading", {
        name: "Can’t open “Evaluation lab”",
      }),
    ).toBeInTheDocument();
    expect(panel).toHaveTextContent(
      "You don’t have access to the project “Evaluation lab”. Your account is not a member of it.",
    );
    expect(panel).toHaveTextContent(
      `Session ${SESSION_ID} belongs to that project`,
    );
    expect(screen.queryByText("Session not found")).not.toBeInTheDocument();
    expect(getSession).not.toHaveBeenCalled();

    openProject.mockResolvedValue(undefined);
    await user.click(within(panel).getByRole("button", { name: "Try again" }));
    expect(await findSessionTranscript()).toBeInTheDocument();
    expect(openProject).toHaveBeenCalledTimes(2);
  });

  it("says when a linked project is unknown to the organization", async () => {
    const api = new DemoConsoleApi({ eventDelayMs: 60_000 });
    const unknown = "99999999-9999-4999-8999-999999999999";

    renderConsole(`/sessions/${SESSION_ID}?project=${unknown}`, api);

    const panel = await screen.findByRole("alert");
    expect(panel).toHaveTextContent(
      `The project ${unknown} doesn’t exist in this organization, or you don’t have access to it.`,
    );
  });

  it("keeps “Session not found” for a session missing from the open project", async () => {
    const api = new DemoConsoleApi({ eventDelayMs: 60_000 });

    renderConsole("/sessions/session_missing", api);

    expect(
      await screen.findByRole("heading", { name: "Session not found" }),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        /No session with ID session_missing exists in the project “Managed agents”/u,
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: "Back to sessions" }),
    ).toHaveAttribute("href", "/sessions");
  });

  it("explains a refused project switch in the top bar and keeps it on screen", async () => {
    const user = userEvent.setup();
    const api = new DemoConsoleApi({ eventDelayMs: 60_000 });
    vi.spyOn(api, "openProject").mockRejectedValue(notProvisioned());

    renderConsole("/agents", api);

    const select = await screen.findByRole("combobox", { name: "Project" });
    await waitFor(() => expect(select).toHaveValue(CURRENT_PROJECT_ID));
    await user.selectOptions(select, OTHER_PROJECT_ID);

    const notifications = screen.getByRole("status", { name: "Notifications" });
    expect(
      await within(notifications).findByText(
        /You don’t have access to the project “Evaluation lab”/u,
      ),
    ).toBeInTheDocument();
    expect(select).toHaveValue(CURRENT_PROJECT_ID);
  });
});
