# OAO

**Managed agents, on your own infrastructure, with any model.**

OAO is an open-source (Apache-2.0), self-hostable managed-agent platform built
around Flue and PostgreSQL. Define versioned agents, start durable sessions,
and stream their progress into your application.

[Website](https://oao.sh) · [Documentation](https://docs.oao.sh) ·
[Quickstart](docs/getting-started/quickstart.mdx) ·
[Changelog](CHANGELOG.md)

## Why OAO?

- **Durable runs that survive crashes.** Every run is a PostgreSQL obligation
  guarded by leases and fencing tokens. If a worker crashes or redeploys
  mid-run, a healthy worker reclaims the run once its lease expires, and
  idempotency keys keep retried work from being applied twice.
- **Self-hosted, with no phone-home.** OAO runs on your PostgreSQL, your object
  storage, and your provider keys. The API and runtime send no usage telemetry
  and need no license check; they only call the services you configure, such
  as model, sandbox, storage, identity, MCP, and webhook endpoints.
  OpenTelemetry trace export stays off until you set an endpoint.
- **EU friendly.** Deploy in the region you choose, including the EU, and keep
  agent state, transcripts, and files in your own database and buckets. See the
  [current limitations](docs/reference/mvp-limitations.mdx) for sandbox
  residency caveats.
- **Any model provider, per agent.** Connect **OpenRouter** (including
  open-weight models, and **OpenRouter EU** for inference routed inside Europe), **OpenAI**, **Anthropic**, **xAI (Grok)**, or **Amazon Bedrock**, then give
  each agent the model preset that fits its job. A coordinator on one provider
  can delegate to agents on another.
- **Plain HTTP + SSE API.** Create sessions, submit turns, and resume live event
  streams from any HTTP client, or use the typed JavaScript SDK in this
  repository.

A Daytona or boxd connection is required only for agents that enable a sandbox. Deterministic
provider doubles are confined to automated tests; a real model provider
connection is required to run an agent.

## Project maturity and support

OAO is currently **early beta**. It is suitable for evaluation and local
development, without production-readiness, long-term-support, or service-level
guarantees. See the [current MVP limitations](docs/reference/mvp-limitations.mdx)
for the implemented boundaries.

Breaking changes are not expected as routine behavior, but they remain possible
before 1.0. The project will minimize them and communicate unavoidable changes
through GitHub Releases and `CHANGELOG.md`, with migration guidance where
applicable, and through the release-updates mailing list on
[oao.sh](https://oao.sh).

- **Local environments:** macOS and Linux are the officially tested and
  supported environments for the initial public release. Windows is currently
  untested and best-effort; official Windows support may be added later.
- **Deployment:** [Railway](docs/getting-started/railway.mdx) and
  [Google Cloud](docs/getting-started/gcp.mdx) deployments are documented.
- **Community support:** GitHub Issues are the best-effort support channel, with
  no guaranteed response time.
- **Contributing:** Read [CONTRIBUTING.md](CONTRIBUTING.md) before opening an
  issue or pull request.

## Get started locally

The guided setup takes a fresh checkout to a running OAO console, starter agent,
and first session. It checks the machine before changing configuration or
starting a container.

### 1. Install the prerequisites

You need:

| Requirement        | Version                                                              | Notes                                                       |
| ------------------ | -------------------------------------------------------------------- | ----------------------------------------------------------- |
| Git                | Current release                                                      | Used to clone this repository                               |
| Node.js            | 22.22.2+ (24.15.0+ on Node 24, or 26+)                               | Runs the workspace and setup CLI                            |
| pnpm               | Exactly 10.27.0                                                      | The version pinned by this repository                       |
| Docker             | Current release                                                      | The CLI and a running Docker-compatible daemon are required |
| Model provider key | OpenRouter (global or EU), OpenAI, Anthropic, xAI, or Amazon Bedrock | Entered securely during setup; it is not stored in `.env`   |

Docker Desktop, Colima, and other Docker-compatible runtimes are supported.
Docker Compose is optional. If pnpm is unavailable or has the wrong version,
activate the pinned version with Corepack:

```sh
corepack enable
corepack prepare pnpm@10.27.0 --activate
```

Allow at least 2 GiB of free space and make sure ports `3000`, `5432`, `8080`,
and `8788` are available. The doctor command below checks the exact requirements
and suggests a repair for every blocking failure.

### 2. Clone OAO and check the machine

```sh
git clone https://github.com/vectrix-ai/oao.git
cd oao
pnpm oao doctor
```

`doctor` is read-only. It checks the repository, Node and pnpm versions, Docker
CLI and daemon, writable workspace, disk space, required ports, local settings,
workspace dependencies, and the PostgreSQL image. Missing dependencies and the
image are expected on a fresh checkout; guided setup installs them after every
required system check passes.

### 3. Run the guided setup

```sh
pnpm oao setup
```

The wizard will:

1. Install the exact dependencies from `pnpm-lock.yaml` and download the pinned
   PostgreSQL image when needed.
2. Create safe local settings, start PostgreSQL, apply migrations, and wait for
   the API, runtime worker, and console.
3. Let you choose OpenRouter, OpenRouter EU, OpenAI, Anthropic, xAI, or Amazon Bedrock with the arrow keys,
   then securely enter the provider API key.
4. Open a searchable model picker. Type part of the model name or ID, use the
   arrow keys to select a result, and press Enter.
5. Create a model preset and sandbox-disabled `oao-starter` agent, run its first
   session, and print the assistant response and console URL.

Provider credentials are encrypted through OAO's write-only credential API.
They are never written to `.env`, setup state, logs, or shell history.

Leave the setup terminal open while using OAO. The local console is available
at <http://127.0.0.1:8080>. Press Ctrl-C when you want to stop the processes
started by the wizard; the PostgreSQL data is preserved.

### 4. Use OAO again

Run setup again to resume an interrupted setup or start the existing local
environment on a later day:

```sh
pnpm oao setup
```

Completed resources are reused instead of duplicated. While the stack is
running, use these commands from another terminal:

```sh
pnpm oao status  # Check API, runtime, and console readiness
pnpm oao open    # Open the console in the default browser
```

For the complete walkthrough and troubleshooting, see the
[guided quickstart](docs/getting-started/quickstart.mdx).

### Reset everything and start over

First stop the terminal running OAO with Ctrl-C, then run:

```sh
pnpm oao reset
```

Reset shows its deletion scope and requires you to type `RESET`. It permanently
deletes the local PostgreSQL volume—including agents, sessions, runs, and
provider connections—plus `.env` and `.oao` setup state. Dependencies and cached
Docker images are kept. The command refuses to proceed while OAO services are
running or when the active Docker context differs from the one used during
setup.

After a reset, run `pnpm oao doctor` and `pnpm oao setup` again. Do not use reset
for ordinary troubleshooting when you need to preserve local data.

## Workspace overview

- `@oao/contracts`: public Valibot schemas and wire types
- `@oao/domain`: branded IDs, authorization, run/admission rules, provider ports, and redaction
- `@oao/db-postgres`: executable migrations, RLS tenant transactions, typed repositories, ledgers, and audit/event storage
- `@oao/events`: atomic append contracts, resumable cursors, and wake-only notification boundaries
- `@oao/event-webhooks`: signed, ordered outbound event webhooks with durable cursors
- `@oao/testkit`: deterministic identities, clocks, providers, and crash barriers
- `@oao/cli`: dependency preflight and resumable guided local onboarding
- `infra/compose`: local PostgreSQL 17, the owned-process development launcher,
  and disposable fresh-database verification harnesses

The implemented local profile runs:

- React/Vite management and debugging console
- Hono REST/SSE API
- Flue runtime worker, which also delivers outbound event webhooks
- PostgreSQL canonical/control/read-model storage and wake queue
- Configurable development or WorkOS identity plus real project-scoped model
  providers, with optional Daytona or boxd sandboxes

See [docs/architecture.md](docs/architecture.md) for boundaries and implementation order.

## Manual development

```sh
pnpm install
cp .env.example .env
# Set OAO_CREDENTIAL_ENCRYPTION_KEY, then add a model connection in the console.
pnpm dev:local
```

`dev:local` requires a running Docker-compatible daemon. It does not start
Docker Desktop or Colima. The command starts PostgreSQL if necessary, builds the
workspace packages needed by the source watchers, applies migrations, seeds the
development tenant when `AUTH_PROVIDER=development`, and launches the API on
port 3000, runtime worker on 8788, and console on 8080. Set
`AUTH_PROVIDER=workos` with the required WorkOS values to disable deterministic
development login. Open <http://127.0.0.1:8080>. Ctrl-C stops every child and
stops the PostgreSQL container only when this invocation started it.

### Local authentication

The local launcher selects one authentication provider at process startup.
Change `.env`, stop the current `pnpm dev:local` process, and start it again
after switching modes.

To enable WorkOS AuthKit and disable the deterministic development user:

```dotenv
AUTH_PROVIDER=workos
NODE_ENV=development
APP_ORIGIN=http://127.0.0.1:8080
API_KEY_PEPPER=generate-a-random-secret
WORKOS_API_KEY=sk_test_...
WORKOS_CLIENT_ID=client_...
WORKOS_COOKIE_PASSWORD=at-least-32-random-characters
WORKOS_WEBHOOK_SECRET=whsec_...
WORKOS_CALLBACK_URL=http://127.0.0.1:8080/v1/auth/callback
```

Register the exact callback and `http://127.0.0.1:8080` sign-out URI in the
WorkOS Staging application. A WorkOS identity must also be explicitly linked to
an existing OAO organization, project, principal, and membership using the
`provision:workos` command documented in
[`apps/api/README.md`](apps/api/README.md).

To disable WorkOS and restore credential-free development authentication:

```dotenv
AUTH_PROVIDER=development
NODE_ENV=development
```

WorkOS variables may remain in the ignored local `.env`; the API does not read
them while the development provider is selected. Never commit `.env` or real
provider credentials.

There is no runnable fake model or sandbox profile. `.env.example` documents
the platform encryption key used for encrypted project-scoped credentials. A
model connection is required to run an agent. A Daytona or boxd connection is required only when an
agent enables a sandbox, and S3-compatible storage is required only for run
files and workspace backups.

## Verification

```sh
pnpm check
pnpm test:postgres:fresh
pnpm test:stack:fresh
```

The fresh-PostgreSQL command runs the database and runtime integration/race
suites. The fresh-stack command additionally starts the real API and runtime
processes and verifies that the runnable stack fails closed when no real model
provider is configured. Both commands use a PostgreSQL container on a random
host port and always remove it. See
[infra/compose/README.md](infra/compose/README.md) for lifecycle details.

See [apps/api/README.md](apps/api/README.md) for the runnable API commands,
development/Vite proxy setup, exact authentication environment contract, WorkOS
callback/webhook URLs, and operator identity provisioning.

## Releases

`main` accepts changes only through pull requests. Every merge to `main` runs
Release Please, which creates or updates one rolling release pull request from
the Conventional Commits merged since the previous release.

Use a Conventional Commit pull request title (checked on PRs targeting `main`)
and squash-merge with that title as the commit subject so each merged PR is
releasable on its own and contributes to the rolling release proposal:

- `fix:`, `perf:`, `revert:`, `deps:`, `chore:`, `docs:`, `build:`, `ci:`,
  `refactor:`, `test:`, and `style:` trigger at least a patch increment
  (including package-only updates such as `chore(deps):`).
- `feat:` triggers a minor increment.
- `feat!:` or a `BREAKING CHANGE:` footer triggers a minor increment while on
  `0.x` and a major increment from `1.0.0` onward.

Merging the `chore: release x.y.z` pull request synchronizes the root and
workspace package versions, updates `CHANGELOG.md`, and publishes the matching
`vx.y.z` tag and GitHub release. See the
[release guide](docs/reference/releases.mdx) for the complete workflow.

## Railway deployment

The minimal hosted topology is one public service that serves the compiled
console and API from the same origin, one private runtime worker, and Railway
PostgreSQL. The web service opts into static console hosting with
`OAO_SERVE_CONSOLE=true`. See the
[Railway deployment guide](docs/getting-started/railway.mdx) for commands,
variables, first-identity provisioning, and verification.

## Documentation

The Mintlify source lives in [`docs`](docs). From that directory, run
`mint dev --port 3333` to preview it alongside the local OAO API, or use
`mint validate`, `mint broken-links`, and `mint a11y` before publishing. Start at
[`docs/index.mdx`](docs/index.mdx) for the local setup, agent configuration,
model preset, API, SSE, event webhook, and codebase-integration guides.
