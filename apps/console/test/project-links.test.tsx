import { QueryClient } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, useLocation } from "react-router";
import { describe, expect, it, vi } from "vitest";
import { ConsoleApp } from "../src/app";
import { DemoConsoleApi } from "../src/api/context";

const SESSION_ID = "session_01J5QTXE7W9M2R6C4A8K3N1P0V";
const HOME_PROJECT_ID = "22222222-2222-4222-8222-222222222222";
const OTHER_PROJECT_ID = "23232323-2323-4232-8232-232323232323";
const UNKNOWN_PROJECT_ID = "99999999-9999-4999-8999-999999999999";

const location = { current: "" };

function LocationProbe() {
  const { pathname, search } = useLocation();
  location.current = `${pathname}${search}`;
  return null;
}

function renderConsole(path: string, api: DemoConsoleApi) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
  return render(
    <MemoryRouter initialEntries={[path]}>
      <ConsoleApp api={api} queryClient={queryClient} />
      <LocationProbe />
    </MemoryRouter>,
  );
}

function demoApi(): DemoConsoleApi {
  return new DemoConsoleApi({ eventDelayMs: 60_000 });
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

describe("project URLs", () => {
  it("opens the project the user last opened from /", async () => {
    renderConsole("/", demoApi());

    await waitFor(() =>
      expect(location.current).toBe(`/${HOME_PROJECT_ID}/agents`),
    );
    expect(
      await screen.findByRole("combobox", { name: "Project" }),
    ).toHaveValue(HOME_PROJECT_ID);
  });

  it("moves a link without a project into the home project", async () => {
    renderConsole(`/sessions/${SESSION_ID}?tab=debug`, demoApi());

    await waitFor(() =>
      expect(location.current).toBe(
        `/${HOME_PROJECT_ID}/sessions/${SESSION_ID}?tab=debug`,
      ),
    );
  });

  it("reads a session in the project its URL names", async () => {
    const api = demoApi();
    const getContext = vi.spyOn(api, "getContext");
    const openProject = vi.spyOn(api, "openProject");

    renderConsole(`/${OTHER_PROJECT_ID}/sessions/${SESSION_ID}`, api);

    expect(await findSessionTranscript()).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Project" })).toHaveValue(
      OTHER_PROJECT_ID,
    );
    expect((await getContext.mock.results[0]?.value)?.project.id).toBe(
      OTHER_PROJECT_ID,
    );
    // Links inside the page stay in the same project.
    for (const link of screen.getAllByRole("link", { name: "Sessions" }))
      expect(link).toHaveAttribute("href", `/${OTHER_PROJECT_ID}/sessions`);
    // The project becomes the one `/` opens next time.
    await waitFor(() =>
      expect(openProject).toHaveBeenCalledWith(OTHER_PROJECT_ID),
    );
  });

  it("names the project and the access it needs when the user is not a member", async () => {
    const user = userEvent.setup();
    const api = demoApi();
    api.deniedProjectIds.add(OTHER_PROJECT_ID);
    const getSession = vi.spyOn(api, "getSession");

    renderConsole(`/${OTHER_PROJECT_ID}/sessions/${SESSION_ID}`, api);

    // The title names the project once the project list is loaded.
    const heading = await screen.findByRole("heading", {
      name: "Can’t open “Evaluation lab”",
    });
    const panel = screen.getByRole("alert");
    expect(panel).toContainElement(heading);
    expect(panel).toHaveTextContent(
      "You don’t have access to the project “Evaluation lab”. Your account is not a member of it.",
    );
    expect(screen.queryByText("Session not found")).not.toBeInTheDocument();
    expect(getSession).not.toHaveBeenCalled();
    expect(
      within(panel).getByRole("link", { name: "Open Managed agents" }),
    ).toHaveAttribute("href", `/${HOME_PROJECT_ID}/agents`);

    api.deniedProjectIds.delete(OTHER_PROJECT_ID);
    await user.click(within(panel).getByRole("button", { name: "Try again" }));
    expect(await findSessionTranscript()).toBeInTheDocument();
  });

  it("says when a project ID is unknown to the organization", async () => {
    renderConsole(`/${UNKNOWN_PROJECT_ID}/sessions/${SESSION_ID}`, demoApi());

    const panel = await screen.findByRole("alert");
    expect(
      within(panel).getByRole("heading", {
        name: `Can’t open project ${UNKNOWN_PROJECT_ID}`,
      }),
    ).toBeInTheDocument();
    expect(panel).toHaveTextContent(
      `The project ${UNKNOWN_PROJECT_ID} doesn’t exist in this organization, or you don’t have access to it.`,
    );
  });

  it("keeps “Session not found” for a session missing from the project", async () => {
    renderConsole(`/${HOME_PROJECT_ID}/sessions/session_missing`, demoApi());

    expect(
      await screen.findByRole(
        "heading",
        { name: "Session not found" },
        { timeout: 10_000 },
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        /No session with ID session_missing exists in the project “Managed agents”/u,
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: "Back to sessions" }),
    ).toHaveAttribute("href", `/${HOME_PROJECT_ID}/sessions`);
  });

  it("keeps a late Sentry save in the project that started it", async () => {
    const user = userEvent.setup();
    const api = demoApi();
    const pending = Promise.withResolvers<void>();
    const save = api.saveSentry.bind(api);
    const request = vi
      .spyOn(api, "saveSentry")
      .mockImplementationOnce(async (input) => {
        const result = await save(input);
        await pending.promise;
        return result;
      });

    renderConsole(`/${HOME_PROJECT_ID}/integrations`, api);
    await user.type(
      await screen.findByLabelText("Sentry DSN"),
      "https://fakepublickey@ingest.example.org/1",
    );
    await user.click(screen.getByRole("button", { name: "Save connection" }));
    expect(request).toHaveBeenCalledOnce();
    await user.selectOptions(
      screen.getByRole("combobox", { name: "Project" }),
      OTHER_PROJECT_ID,
    );
    await waitFor(() =>
      expect(location.current).toBe(`/${OTHER_PROJECT_ID}/integrations`),
    );
    await screen.findByText("Disconnected");
    await act(async () => {
      pending.resolve();
      await request.mock.results[0]!.value;
    });
    expect(screen.getByText("Disconnected")).toBeInTheDocument();
    await user.selectOptions(
      screen.getByRole("combobox", { name: "Project" }),
      HOME_PROJECT_ID,
    );
    await screen.findByText("Connected");
  });

  it("switches projects in the top bar by opening the same section there", async () => {
    const user = userEvent.setup();
    renderConsole(`/${HOME_PROJECT_ID}/sessions/${SESSION_ID}`, demoApi());
    expect(await findSessionTranscript()).toBeInTheDocument();

    await user.selectOptions(
      screen.getByRole("combobox", { name: "Project" }),
      OTHER_PROJECT_ID,
    );

    await waitFor(() =>
      expect(location.current).toBe(`/${OTHER_PROJECT_ID}/sessions`),
    );
    expect(
      await screen.findByRole("combobox", { name: "Project" }),
    ).toHaveValue(OTHER_PROJECT_ID);
  });
});
