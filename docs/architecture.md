---
title: Architecture
description: Detailed PostgreSQL-only local MVP architecture, boundaries, state machines, and implementation order.
---

# OAO MVP architecture

## Outcome

The local MVP lets an operator define a versioned managed agent, open a session, submit a run, observe the durable model/tool loop, respond to caller-owned tool requests and approvals, and inspect historical runs in a management console after process restarts.

PostgreSQL is the only application database. Runnable environments require a model provider and, for sandbox-enabled agents, Daytona or boxd. Deterministic provider doubles are confined to automated tests.

## Runtime topology

```text
React/Vite console
        |
        | HTTPS/JSON + resumable SSE
        v
Hono API --------------------------------------+
  auth, tenancy, config, read models           |
        |                                       | private runtime commands/stream proxy
        v                                       v
PostgreSQL <---------------------------- Flue runtime worker
  control + audit + product events        one active owner
  session summaries + wake/lease queue     ManagedAgent + durable tools
  @flue/postgres canonical state                 |
        |                                         +--> OpenRouter(+EU)/OpenAI/Anthropic/xAI/Bedrock adapters
        |                                         +--> Daytona or boxd adapter
        +--> S3-compatible artifacts/workspaces   +--> caller tool/approval ledger

OTel SDK -> optional Collector -> configured OTLP backend
```

The API also serves one-shot Chat Completions directly through the project model adapters. A short tenant transaction records the request, the provider streams outside the transaction, and a second transaction records the outcome and one model invocation. Calls have no session or run. With storage disabled the record excludes caller content.

## Non-negotiable invariants

1. At most one Flue submission is admitted and unsettled per thread. Later runs remain queued in platform PostgreSQL.
2. Run creation returns only after a durable PostgreSQL obligation exists; no HTTP request remains open for the run lifetime.
3. Caller-owned tool requests, claims, approvals, results, and claim fences are durable PostgreSQL records. A submitted result is distinct from a result committed into Flue history.
4. Process work is at least once. Canonical commits use idempotency keys, leases, fencing tokens, immutable results, and downstream idempotency.
5. PostgreSQL product events use durable per-aggregate sequences and a serialized project position. SSE resumes from committed positions; LISTEN/NOTIFY is only a wake hint. Each API process shares one dedicated LISTEN connection outside the query pool, so open streams never hold pooled connections between reads.
6. Browser clients never receive database credentials and never query Flue tables directly.
7. Raw sensitive payloads are encrypted or retained only inside the explicitly documented Flue storage boundary. List views, events, logs, and telemetry are redacted.
8. Cancellation of an unreserved queued run is database-only. Once admission becomes ambiguous or succeeds, cancellation completes keyed admission reconciliation, performs Flue abort, and waits for canonical settlement.
9. A sandbox workspace is keyed by organization, project, and platform thread. Successive submissions in that thread reuse the same workspace; Flue callback identifiers are correlation metadata, not lifecycle identity.
10. An awaited at-least-once finish hook overwrites the thread's latest tenant-scoped workspace archive. A replacement sandbox is not exposed until the recorded object passes tenant metadata, length, checksum, and archive validation.
11. Run attachment bytes live only in the S3-compatible object store reached
    through an organization-shared storage connection, under tenant-scoped
    object keys. PostgreSQL keeps the immutable run manifest and
    provider/object binding, never attachment bytes or extracted text. Runtime admission
    downloads the bound object and revalidates content type, byte length, and
    SHA-256 before copying it unchanged into the sandbox. When the agent's model
    accepts image input, image attachments are also resized and delivered as a
    Flue `user` message with image attachments, so those copies live only in
    Flue's canonical attachment store; the admission request hash covers the
    run manifest and image policy version rather than the encoded bytes.
    Product events, audit details, transcript responses, and the sandbox tool
    log contain safe metadata only, with image data omitted.
12. Skill definitions, version contents, lifecycle, agent-version bindings,
    and session bindings are tenant-scoped PostgreSQL records. Agent versions
    pin exact active Skill version IDs or follow a Skill's latest published
    version; root session creation resolves followed Skills to exact versions
    and records the session's bindings, which never change afterwards.
    Runtime admission revalidates lifecycle and canonical/file SHA-256 values,
    exposes only discovery metadata initially, and lets Flue load instructions
    and resources progressively. Mutable `.agents/skills` workspace discovery
    is excluded from the authoritative runtime path.
13. Agent versions name each delegate by key and either pin an exact child
    version or follow a child agent's latest published version. Root session
    creation resolves every followed link the session tree can reach, from one
    database snapshot, into an immutable per-session record; delegated child
    sessions copy the root's record, so a publication during a session never
    mixes versions in its tree. A followed link that is no longer usable
    (deleted, disabled, unpublished, deprecated or revoked,
    sandbox-incompatible, or cyclic) fails session creation instead of being
    skipped. Every delegation creates
    a separate thread, session, Flue identity, and ordered child-run ledger,
    while an immutable thread binding points coordinator and child threads at
    one PostgreSQL-authoritative workspace identity. Tool replay is keyed and
    hashed; parent cancellation cascades to unsettled child runs.
14. Remote MCP access is pinned by immutable server, toolset, and credential
    policy versions. Session bindings copy those exact IDs. Each credential
    version is pinned to one destination origin and path prefix, and a policy
    may use it only inside that destination. The runtime performs live
    authorization/lifecycle checks before decrypting a credential, and the
    egress broker injects it only for the policy's exact HTTPS origin and path
    prefix inside the credential's destination. An OAuth client-credentials
    version also pins its issuer, token endpoint, and resource: a separate
    token broker sends the client secret only to that token endpoint, and the
    resulting access token, cached per process and credential version, is
    injected like a static bearer. The API process decrypts credentials for
    discovery and credential tests as well. A policy version may opt in to
    forwarding call identity as `X-OAO-*` headers; the broker strips inbound
    ones and sets them only from trusted execution context. MCP secrets and
    tokens never enter Flue state, prompts, events, logs, or the sandbox.
    A live file reference identifies a session-scoped, immutable PostgreSQL snapshot.
    The MCP receiver can read it only with a grant bound to an active, authorized
    tool attempt. Expiry cleanup deletes the bytes and grants together.
15. API keys, model provider connections, storage provider connections,
    sandbox provider connections, and MCP servers/credentials/credential
    policies are organization-scoped rows shared by every project; their
    row-level security widens to the organization and their encrypted
    credentials bind to organization and provider identity, never a project.
    MCP toolsets, model presets, agents, and Skills stay project-scoped. An API key acts inside
    the project addressed by the request path (fallback: the organization's
    earliest project) through a per-project mirror principal of kind
    `api_key` materialised on first use.
16. Projects are organization-visible and lifecycle-managed through the API:
    creation provisions the creator's principal, owner membership, identity
    rows, and tenant links atomically; deletion is a hard purge of every
    project-scoped record — including product events, the audit trail, and
    Flue conversation state — refused for the caller's active project and for
    the organization's last project. Organization-shared connections survive
    project deletion; object-storage cleanup is an operator task.
17. Event webhooks are cursors over the committed product-event feed, not a
    second event store. The runtime worker claims one webhook at a time under
    a fenced lease, records a batch before sending it, and advances the cursor
    only after a `2xx` response, so delivery is ordered and at least once.
    The cross-tenant claim sees only scheduling columns; endpoint URLs,
    filters, and encrypted signing keys are read inside the tenant
    transaction. Signing secrets are write-only and message text leaves OAO
    only for webhooks that explicitly opt in.
18. A configuration backup is built from an explicit list of non-secret
    columns and never contains a credential, signing key, or key hash.
    Restore writes every row in one transaction with new IDs, keeps version
    numbers and lifecycle states, revalidates agent and Skill versions, and
    encrypts the credentials the operator supplies for the target
    organization. It only fills new or empty projects.
19. An agent's OAO tools reach the API only through a run token minted per
    call by the runtime worker. PostgreSQL stores its SHA-256, never the
    token. The API resolves it to the run's creator, restricted to the run's
    project and to the agent version's granted scopes that the creator still
    holds, and only while the run is unsettled. A run an agent started, and
    any run it delegates to, keeps only read scopes: it cannot change OAO or
    start or message further runs.
20. Runtime wakes are durable PostgreSQL jobs claimed at least once. An
    enqueued wake that is due notifies the runtime workers on
    `oao_runtime_wakes` when it commits; each worker holds one LISTEN
    connection for it and polls only as a fallback (once a second by default).
    A worker runs up to `OAO_WAKE_CONCURRENCY` jobs at once, each under its own
    lease that a heartbeat renews every third of the lease while the handler
    runs. A job whose lease was lost is neither completed nor retried by that
    handler; a completion that comes after the lease expired still counts while
    owner and fence match, and a finished job is never turned into a retry.
    Every worker process has its own lease owner id. A wake that runs again
    after its run settled is a no-op: admission returns for a terminal run and
    for a settled dispatch without touching the thread. Chats that an earlier
    release corrupted this way are repaired once: migration 0068 records the
    threads whose state matches that signature, and the worker repairs each
    after confirming Flue's stored identity and that none of its submissions
    is still running.
21. No run polls PostgreSQL on a fixed interval while it works. The runtime
    projection settles a run from Flue's in-process settlement observation;
    a safety net probes Flue's submission status once when it starts tracking
    and then every 15 seconds. Waiting caller tool calls, approvals, and
    delegated child runs re-check after a product-event wake of their project,
    at most every 250 ms and at least every 5 seconds; pending approvals of
    waiting projects expire on one timer per worker process.
22. A prompt suggestion is part of the final reply: an agent version that
    asks for one instructs the model to end its reply with a marked line.
    Settlement cuts that line out of the reply, and stores its text on the
    run and appends `run.suggestion_created` in the same transaction that
    writes the final assistant message and settles the run, so no reader sees
    a completed run without its suggestion. The line is removed from every
    assistant message before it is stored and stays only in Flue's
    conversation. Delegated child sessions are not instructed. A suggestion
    is void once its session has a newer run.
23. Mid-run steering, queued follow-up runs, and atomic interruption preserve
    single-headed Flue admission per thread:
    - `oao.runs.queue_priority` (`0` for normal/queued runs, `1` for interrupt
      replacement runs) orders successor wake selection (`queue_priority DESC,
created_at ASC, id ASC`) so an interrupt jumps ahead of already-queued
      follow-up runs without cancelling them.
    - `oao.run_steering_messages` durably records mid-run steering requests.
      A `steer` wake dispatches the steering payload to the active Flue
      instance (`idempotencyKey: steer:<runId>:<steeringId>`), where Flue
      2.3.1 joins it into the live run at the next turn boundary. Pre-steer
      assistant text is flushed before inserting the steered `oao.messages`
      row (`delivery_kind = 'steer'`) so transcript ordering remains exact
      without duplicating text at settlement.
    - Plain steering never auto-denies pending approvals; opt-in
      `cancelPendingApprovals: true` (`approval:resolve`) denies pending
      non-expired approvals only after Flue accepts the steering dispatch so
      the unblocked turn immediately sees the steering message.
    - If a target run settles before a dispatched steering message joins,
      settlement reconciles unjoined Flue submissions and either promotes the
      steering record into a successor run (`on_settled = 'create_run'`) or
      cancels it (`on_settled = 'reject'`).

## Public run states

`queued`, `running`, `waiting_for_tool`, `waiting_for_approval`, `retry_scheduled`, `completed`, `failed`, `cancelled`, `timed_out`.

`retry_scheduled` is pre-admission only. Post-admission Flue retries remain a single product run in `running`.

## Application packages

### Foundation

- `@oao/contracts`: Valibot schemas, OpenAPI/event contracts, branded IDs and cursors.
- `@oao/domain`: state machines, policy types, authorization actions, provider ports.
- `@oao/db-postgres`: migrations, tenant/RLS context, repositories, transaction helpers.
- `@oao/events`: product event append/cursor/SSE primitives.
- `@oao/testkit`: deterministic providers and crash barriers.

### Runtime

- `@oao/runtime-flue`: generic compiled `ManagedAgent`, pinned `@flue/postgres`, verified PostgreSQL Skill registry, progressive Flue Skill activation, durable child-session coordinator, and history projection.
- `@oao/queue-postgres`: PostgreSQL wake jobs, per-job lease renewal, and the concurrent, push-driven wake worker.
- `@oao/event-webhooks`: outbound event webhook delivery: Standard Webhooks signing, SSRF-guarded HTTPS transport, fenced PostgreSQL cursor store, and the runtime-worker dispatcher.
- `@oao/tool-broker`: caller requests/claims/results and single-approver gates.
- `@oao/models-openrouter`: live OpenRouter/OpenRouter EU/OpenAI/Anthropic/xAI/Bedrock catalog projections, provider-neutral routing and generation-setting translation, project-scoped preset activation, and provider construction. OpenAI and Anthropic remain constrained by pinned runtime metadata; xAI dynamically admits text-output language models behind its OpenAI-compatible API; Bedrock uses the pinned Pi model list and the Converse Streaming API with a region-bound Bedrock API key. The package name is retained while the adapter seam expands beyond OpenRouter.
  Its public `src/index.ts` is a thin compatibility barrel: provider-specific catalog, validation, runtime-construction, and payload-mapping code lives under `src/providers/`, while provider-neutral preset orchestration and aggregate catalog behavior live in `src/model-presets.ts` and `src/catalog.ts`.
- `@oao/provider-credentials`: AES-256-GCM encryption and decryption for tenant-scoped provider credentials. PostgreSQL stores ciphertext; the platform encryption key remains outside the database.
- `@oao/model-images`: image type detection and the deterministic resize and
  re-encode rules for native model image input, shared by run delivery and the
  sandbox `read` tool.
- `@oao/sandbox-core` owns thread workspaces, organization connection resolution, capability-filtered tools, backup orchestration, and durable tool audit.
- `@oao/sandbox-daytona` implements Daytona snapshots and browser controls. `@oao/sandbox-boxd` implements isolated Linux presets, browser controls, and machine recovery. Both adapters share browser URL checks, tool composition, and offline shell software provisioning in `@oao/sandbox-core`.
- `@oao/artifact-s3`: tenant-keyed S3 artifact adapter plus encrypted project storage resolution and latest-thread workspace backup records.
- `@oao/mcp-remote`: pinned MCP client adapter plus TLS-only, DNS/IP-pinned,
  exact-origin credential egress and bounded schema/result handling.
- `@oao/mcp-server`: OAO's own MCP server. Each tool wraps one public API
  operation through `@oao/sdk-js`, is offered only to callers holding its
  scopes, and never takes a plaintext secret. The API serves it per project.

### Product surfaces

- `@oao/api`: Hono REST, authentication, authorization, idempotency, SSE, private runtime proxy.
- `@oao/auth-core` and `@oao/auth-workos`: local principal/session model and WorkOS adapter.
- `@oao/console`: React 19, Vite, React Router, TanStack Query, and an accessible management/debug UI.
- `@oao/sdk-js`: typed JavaScript client for the public HTTP/SSE API.

## Required console screens

- Skills list/detail, immutable packages and versions, and publication workflow
- Agents list/detail, immutable versions, prompts, models, pinned or followed Skill and delegate bindings, tools, and sandbox policy
- Organization-shared OpenRouter/OpenRouter EU/OpenAI/Anthropic/xAI/Bedrock provider connections, write-only encrypted API keys, and approval of project model presets from the matching provider catalog
- Organization-shared S3-compatible storage connections, automatic latest-thread workspace backup, and safe restore diagnostics
- Organization-shared remote MCP servers, write-only credentials, exact-origin
  policies, discovery snapshots, project-scoped restricted toolsets, and agent bindings
- Completions list and detail with project-scoped usage, cost and optional stored content
- Sessions list with status, agent, usage, cost, creation and last activity
- Session detail with Transcript and Debug tabs, resolved agent, Skill, and delegate versions, plus persistent child-session links
- Pending tool calls and approvals
- Event webhooks with write-only signing secrets, delivery status, and secret rotation
- Errors, attempts/recovery, timing waterfall, usage/cost provenance, and redacted payload inspection
- Organization/project/API-key/member/settings screens, including project creation and deletion
- Hosting diagnostics for local services and optional Railway/Daytona targets; no residency claim in MVP

## Authentication

Local development uses a deterministic development identity adapter. Hosted human login uses WorkOS AuthKit behind `AuthTenantAdapter`; API keys remain platform-owned. PostgreSQL is authoritative for memberships, roles, scopes, RLS context, and audit.

The runnable local topology uses a Hono REST/SSE API, a React/Vite console, and
the Flue runtime worker. `pnpm dev:local` migrates and seeds PostgreSQL before it
starts those three processes. Operators must configure an organization model
provider, approve a project preset, configure a sandbox provider if needed, and publish an agent version.

## Hosting posture

The product is local-first. An organization may store an encrypted Daytona or boxd connection
with an optional target preference and restricted-egress allowlist. Immutable
agent versions select that connection by key plus a network mode and exact
file, shell, and browser capabilities. The older deployment-wide
`DAYTONA_API_KEY`/`DAYTONA_TARGET` path remains a compatibility fallback.
Daytona uses the provider default when the target is omitted. For boxd, OAO
stores Frankfurt (`fra`, the default) or New York (`nyc`) on each connection
and checks that the chosen region is enabled. It verifies machine placement
before workspace access and rejects a region change for an existing workspace.
Other services and account processing require separate residency review.

For shell-enabled boxd machines, the worker can save a verified offline tool
installation from a dedicated isolated builder. PostgreSQL records the trusted
snapshot ID and version per organization, provider, region, preset, and archive
digest. A short transaction grants a 45-second build lease for that key.
The worker releases its database connection during remote provisioning,
renews every 10 seconds, and registers the snapshot only if it still owns
the lease. Other workers wait up to 16 minutes for a slow build and can
take over an expired lease after a crash.
Existing machines must match registered provenance even after a bundle upgrade.
Workspace backups remain separate from these software snapshots.

The MVP publication contract accepts a single platform turn cap of 32 and rejects any other per-agent value. Runtime enforces that cap before provider calls. Each immutable agent snapshot also carries a durable product deadline; expiry aborts the Flue submission and settles the product run as `timed_out`.

A database error never ends a process: connections that fail while idle in
the pool or while a caller holds them are logged and replaced, and a
transaction whose `ROLLBACK` fails destroys its connection instead of
returning it to the pool. `DATABASE_POOL_MAX` sizes the pool of the API and
the worker.

Flue 2.3.1's in-process `stop()` aborts active tool executions and records that abort in conversation history. OAO therefore separates full idle-process disposal from process handoff: SIGTERM stops new wake intake, projections, and HTTP, waits up to 5 seconds for running wake handlers, preserves any live Flue lease, or any handler still running after that wait, without calling the aborting stop path, and exits so recovery can reclaim that same submission after its 30-second lease expires. Reclaiming also depends on Flue's 15-second periodic scan and elapsed-time gate; lease expiry does not guarantee immediate recovery. In-process hot restart with an active submission is intentionally unsupported.

## Implementation order

1. Foundation contracts, state machines, PostgreSQL schema, events, fakes, and Compose.
2. In parallel on that foundation: API/auth, runtime/tool/sandbox/model, and console vertical slices.
3. Integrate one complete run through API → PostgreSQL → runtime → configured model and Daytona providers → transcript/SSE.
4. Add caller-tool and approval waits, crash recovery, cancellation, and history/debug surfaces.
5. Run unit, integration, recovery, browser, accessibility, and local Compose end-to-end tests.
