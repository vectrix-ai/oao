import {
  OBSERVABILITY_LEVELS,
  OBSERVABILITY_TYPES,
  type SentryStatus,
  type SentryInput,
  type SentryExchange,
} from "@oao/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, useRef, useEffect } from "react";
import { Navigate, useLocation, useNavigate } from "react-router";
import { useApi } from "../api/context";
import { requestStatus } from "../api/errors";
import { useUrlProjectId } from "../components/project-link";
import {
  Page,
  PageHeader,
  Panel,
  Alert,
  Button,
  Field,
  FieldRow,
  Select,
  Input,
  LoadingState,
  ErrorState,
  Chip,
  CheckboxRow,
  ConfirmDialog,
  MetaGrid,
  formatDate,
  humanize,
  useToast,
  FormError,
} from "../components/ui";

const flowKey = "oao.sentry.authorization";
export function SentryCallback() {
  const params = new URLSearchParams(useLocation().search);
  const state = params.get("state");
  const code = params.get("code");
  const project = sessionStorage.getItem(flowKey + "." + state);
  if (!project || !state || !code || !/^[a-f0-9-]{36}$/iu.test(project))
    return (
      <Page>
        <Alert tone="danger">
          Sentry authorization was cancelled or expired. Open Integrations to
          reconnect.
        </Alert>
      </Page>
    );
  return (
    <Navigate
      replace
      to={"/" + project + "/integrations"}
      state={{ state, code }}
    />
  );
}

export function IntegrationsPage() {
  const api = useApi();
  const projectId = useUrlProjectId();
  const query = useQuery({
    queryKey: ["sentry", projectId],
    queryFn: () => api.getSentry(),
    refetchInterval: 10000,
  });
  return (
    <Page>
      <PageHeader
        eyebrow="Configure"
        title="Integrations"
        description="Connect this project to external services."
      />
      {query.isPending ? (
        <LoadingState label="Loading integrations" />
      ) : query.isLoadingError ||
        (query.isRefetchError &&
          [401, 403, 404].includes(requestStatus(query.error) ?? 0)) ? (
        <ErrorState error={query.error} retry={() => void query.refetch()} />
      ) : (
        <>
          {query.isRefetchError && (
            <Alert tone="warning" role="status">
              Couldn’t refresh Sentry status. Your edits are still here. OAO
              will retry automatically.
            </Alert>
          )}
          <SentryPanel status={query.data} />
        </>
      )}
    </Page>
  );
}

const families = [
  ...new Set(OBSERVABILITY_TYPES.map((type) => type.split(".")[0] + ".*")),
].filter((f) => f !== "integration.*");
function SentryPanel({ status }: { status: SentryStatus }) {
  const api = useApi();
  const projectId = useUrlProjectId();
  const cache = useQueryClient();
  const notify = useToast();
  const navigate = useNavigate();
  const location = useLocation();
  const exchanged = useRef(false);
  const saved = status.connection;
  const [dsn, setDsn] = useState("");
  const [environment, setEnvironment] = useState(
    saved?.environment ?? "production",
  );
  const [minimumLevel, setLevel] = useState<SentryInput["minimumLevel"]>(
    saved?.minimumLevel ?? "error",
  );
  const [patterns, setPatterns] = useState<string[] | null>(
    saved?.eventTypes ?? null,
  );
  const [organization, setOrg] = useState("");
  const [project, setProject] = useState("");
  const [confirm, setConfirm] = useState(false);
  const start = useMutation({
    mutationFn: () => api.startSentryAuthorization(),
    onSuccess: ({ state, url }) => {
      sessionStorage.setItem(flowKey + "." + state, projectId!);
      window.location.assign(url);
    },
  });
  const exchange = useMutation({
    mutationFn: (input: SentryExchange) => api.exchangeSentryCode(input),
  });
  useEffect(() => {
    const input = location.state as SentryExchange | null;
    if (
      !input?.code ||
      !input.state ||
      exchanged.current ||
      sessionStorage.getItem(flowKey + "." + input.state) !== projectId
    )
      return;
    exchanged.current = true;
    sessionStorage.removeItem(flowKey + "." + input.state);
    navigate(location.pathname, { replace: true, state: null });
    exchange.mutate(input);
  }, [location, exchange, projectId, navigate]);
  const projects = useQuery({
    queryKey: [
      "sentry-projects",
      projectId,
      organization,
      exchange.submittedAt,
    ],
    queryFn: () => api.listSentryProjects(organization),
    enabled: !!organization,
  });
  const save = useMutation({
    mutationFn: () =>
      api.saveSentry({
        environment,
        minimumLevel,
        eventTypes: patterns,
        ...(dsn
          ? { dsn }
          : project
            ? { destination: { organization, project } }
            : {}),
      }),
    onSuccess: (data) => {
      setDsn("");
      setOrg("");
      setProject("");
      exchange.reset();
      cache.setQueryData(["sentry", projectId], data);
      notify("Sentry settings saved.");
    },
  });
  const test = useMutation({
    mutationFn: () => api.testSentry(),
    onSuccess: ({ eventId }) => {
      void cache.invalidateQueries({ queryKey: ["sentry", projectId] });
      notify(
        eventId === "demo"
          ? "Demo test complete."
          : "Test queued. Search Sentry for " + eventId,
      );
    },
  });
  const disconnect = useMutation({
    mutationFn: () => api.disconnectSentry(),
    onSuccess: () => {
      setConfirm(false);
      setDsn("");
      setProject("");
      setOrg("");
      exchange.reset();
      test.reset();
      cache.setQueryData(["sentry", projectId], {
        ...status,
        connection: null,
      });
      notify("Sentry disconnected.");
    },
  });
  const error =
    start.error ?? exchange.error ?? projects.error ?? save.error ?? test.error;
  const exact = patterns?.filter((p) => !p.endsWith(".*")) ?? [];
  return (
    <Panel
      title="Sentry"
      description="Send errors to Sentry Issues and optional activity to Logs. Prompts, files and tool contents stay in OAO."
      actions={
        <Chip
          tone={saved?.lastError ? "warning" : saved ? "success" : "neutral"}
        >
          {saved?.lastError
            ? "Delivery failed"
            : saved
              ? "Connected"
              : "Disconnected"}
        </Chip>
      }
    >
      {!status.configured ? (
        <Alert>
          Configure credential encryption on the API and worker before
          connecting Sentry.
        </Alert>
      ) : (
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault();
            save.mutate();
          }}
        >
          {saved ? (
            <>
              <MetaGrid
                columns={3}
                items={[
                  {
                    label: "Destination",
                    value: saved.destination
                      ? saved.destination.organization +
                        " / " +
                        saved.destination.project
                      : "Manual DSN",
                  },
                  {
                    label: "Credential",
                    value:
                      saved.fingerprint.slice(0, 12) + " · v" + saved.version,
                  },
                  {
                    label: "Last delivery",
                    value: saved.lastDeliveredAt
                      ? formatDate(saved.lastDeliveredAt)
                      : "No deliveries yet",
                  },
                ]}
              />
              {saved.lastError ? (
                <Alert tone="danger">
                  Last delivery failed ({saved.lastError}). Check the DSN and
                  your Sentry project.
                </Alert>
              ) : null}
            </>
          ) : null}
          {status.oauthAvailable ? (
            <div className="row">
              <Button
                onClick={() => start.mutate()}
                loading={start.isPending || exchange.isPending}
              >
                {saved ? "Change Sentry project" : "Connect Sentry"}
              </Button>
              {exchange.data ? (
                <Button
                  onClick={() => {
                    exchange.reset();
                    setOrg("");
                    setProject("");
                  }}
                >
                  Use DSN instead
                </Button>
              ) : null}
            </div>
          ) : null}
          {exchange.data ? (
            <FieldRow>
              <Field label="Sentry organization">
                <Select
                  required
                  value={organization}
                  onChange={(e) => {
                    setOrg(e.target.value);
                    setProject("");
                    setDsn("");
                  }}
                >
                  <option value="">Select an organization</option>
                  {exchange.data.choices.map((name) => (
                    <option key={name}>{name}</option>
                  ))}
                </Select>
              </Field>
              <Field label="Sentry project">
                <Select
                  required
                  value={project}
                  onChange={(e) => setProject(e.target.value)}
                  disabled={!organization || projects.isPending}
                >
                  <option value="">Select a project</option>
                  {projects.data?.choices.map((name) => (
                    <option key={name}>{name}</option>
                  ))}
                </Select>
              </Field>
            </FieldRow>
          ) : (
            <Field
              label={saved ? "Replace DSN" : "Sentry DSN"}
              hint={
                saved
                  ? "Leave blank to keep the current destination."
                  : "Copy the public HTTPS DSN from your Sentry project’s Client Keys settings."
              }
            >
              <Input
                type="password"
                placeholder="https://…@…/123"
                autoComplete="new-password"
                value={dsn}
                required={!saved}
                onChange={(e) => setDsn(e.target.value.trim())}
              />
            </Field>
          )}
          <FieldRow>
            <Field label="Environment">
              <Input
                required
                maxLength={64}
                value={environment}
                onChange={(e) => setEnvironment(e.target.value)}
              />
            </Field>
            <Field label="Minimum severity">
              <Select
                value={minimumLevel}
                onChange={(e) =>
                  setLevel(e.target.value as SentryInput["minimumLevel"])
                }
              >
                {OBSERVABILITY_LEVELS.map((value) => (
                  <option key={value} value={value}>
                    {humanize(value)}
                  </option>
                ))}
              </Select>
            </Field>
          </FieldRow>
          <fieldset className="scope-picker">
            <legend>Event subscriptions</legend>
            <div className="choice-stack">
              <CheckboxRow
                label="All event types"
                description="Only events at or above the selected severity are delivered."
                checked={patterns === null}
                onChange={(e) => setPatterns(e.target.checked ? null : [])}
              />
              {patterns !== null ? (
                <>
                  <div className="scope-picker-grid">
                    {families.map((f) => (
                      <CheckboxRow
                        key={f}
                        label={humanize(f.slice(0, -2))}
                        description={f}
                        checked={patterns.includes(f)}
                        onChange={(e) =>
                          setPatterns(
                            e.target.checked
                              ? [...patterns, f]
                              : patterns.filter((p) => p !== f),
                          )
                        }
                      />
                    ))}
                  </div>
                  <Field label="Add a specific type">
                    <Select
                      value=""
                      onChange={(e) =>
                        setPatterns([...patterns, e.target.value])
                      }
                    >
                      <option value="" disabled>
                        Choose an event
                      </option>
                      {OBSERVABILITY_TYPES.filter(
                        (t) =>
                          t !== "integration.test" && !patterns.includes(t),
                      ).map((t) => (
                        <option key={t}>{t}</option>
                      ))}
                    </Select>
                  </Field>
                  {exact.map((t) => (
                    <CheckboxRow
                      key={t}
                      label={t}
                      checked
                      onChange={() =>
                        setPatterns(patterns.filter((p) => p !== t))
                      }
                    />
                  ))}
                </>
              ) : null}
            </div>
          </fieldset>
          {error ? <FormError>{error.message}</FormError> : null}
          {test.data && test.data.eventId !== "demo" ? (
            <Alert>
              Test queued. Search Sentry for <code>{test.data.eventId}</code>.
            </Alert>
          ) : null}
          <div className="row">
            <Button
              type="submit"
              variant="primary"
              loading={save.isPending}
              disabled={patterns?.length === 0 || (!!exchange.data && !project)}
            >
              {saved ? "Save changes" : "Save connection"}
            </Button>
            {saved ? (
              <>
                <Button loading={test.isPending} onClick={() => test.mutate()}>
                  Send test event
                </Button>
                <Button variant="ghost" onClick={() => setConfirm(true)}>
                  Disconnect
                </Button>
              </>
            ) : null}
          </div>
        </form>
      )}
      {confirm ? (
        <ConfirmDialog
          title="Disconnect Sentry?"
          description="This removes the stored credential and pending events. Deliveries already in flight may finish."
          confirmLabel="Disconnect"
          pending={disconnect.isPending}
          error={disconnect.error?.message ?? null}
          onConfirm={() => disconnect.mutate()}
          onClose={() => setConfirm(false)}
        />
      ) : null}
    </Panel>
  );
}
