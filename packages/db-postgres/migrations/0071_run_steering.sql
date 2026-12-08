-- Mid-run steering, queued follow-up runs, and atomic interruption.
--
-- 1. `oao.runs.queue_priority` lets an interrupt replacement run jump ahead of
--    already-queued follow-up runs on the same thread without cancelling them.
-- 2. `oao.run_steering_messages` durably tracks mid-run messages delivered into
--    an unsettled run via Flue's turn-boundary join, or promoted into a new run
--    if the target run settles first.
-- 3. `oao.messages` records whether a user message was the initial run input or
--    a mid-run steer, so transcript and file projection keep each message's own
--    files and chronological position.

ALTER TABLE oao.runs
  ADD COLUMN queue_priority smallint NOT NULL DEFAULT 0
    CHECK (queue_priority IN (0, 1));

CREATE INDEX runs_thread_queued_idx
  ON oao.runs (
    organization_id,
    project_id,
    thread_id,
    queue_priority DESC,
    created_at ASC,
    id ASC
  )
  WHERE state IN ('queued', 'retry_scheduled')
    AND cancellation_requested_at IS NULL;

CREATE TABLE oao.run_steering_messages (
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  id uuid NOT NULL,
  run_id uuid NOT NULL,
  thread_id uuid NOT NULL,
  session_id uuid NOT NULL,
  message_id uuid NOT NULL,
  created_by_principal_id uuid NOT NULL,
  idempotency_key text NOT NULL,
  request_hash bytea NOT NULL CHECK (octet_length(request_hash) = 32),
  mode text NOT NULL CHECK (mode IN ('steer', 'interrupt')),
  on_settled text NOT NULL DEFAULT 'reject' CHECK (on_settled IN ('reject', 'create_run')),
  cancel_pending_approvals boolean NOT NULL DEFAULT false,
  state text NOT NULL DEFAULT 'queued'
    CHECK (state IN ('queued', 'dispatched', 'applied', 'promoted', 'cancelled')),
  input_public jsonb NOT NULL DEFAULT '{}',
  flue_submission_id text,
  promoted_run_id uuid,
  waiting_on text CHECK (waiting_on IS NULL OR waiting_on IN ('approval', 'tool_call', 'delegation')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  dispatch_lease_expires_at timestamptz,
  dispatched_at timestamptz,
  applied_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (organization_id, project_id, id),
  UNIQUE (organization_id, project_id, run_id, created_by_principal_id, idempotency_key),
  UNIQUE (organization_id, project_id, message_id),
  FOREIGN KEY (organization_id, project_id, run_id, thread_id, session_id)
    REFERENCES oao.runs (organization_id, project_id, id, thread_id, session_id)
    ON DELETE CASCADE,
  FOREIGN KEY (organization_id, project_id, created_by_principal_id)
    REFERENCES oao.principals (organization_id, project_id, id)
    ON DELETE CASCADE,
  FOREIGN KEY (organization_id, project_id, promoted_run_id)
    REFERENCES oao.runs (organization_id, project_id, id)
    ON DELETE CASCADE,
  CHECK (NOT oao.jsonb_has_forbidden_public_key(input_public)),
  CHECK ((state = 'promoted') = (promoted_run_id IS NOT NULL)),
  CHECK (state <> 'applied' OR applied_at IS NOT NULL)
);

CREATE INDEX run_steering_messages_run_created_idx
  ON oao.run_steering_messages (organization_id, project_id, run_id, created_at, id);

CREATE INDEX run_steering_messages_session_created_idx
  ON oao.run_steering_messages (organization_id, project_id, session_id, created_at, id);

ALTER TABLE oao.run_steering_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE oao.run_steering_messages FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON oao.run_steering_messages
  USING (
    organization_id = oao.current_organization_id()
    AND project_id = oao.current_project_id()
  )
  WITH CHECK (
    organization_id = oao.current_organization_id()
    AND project_id = oao.current_project_id()
  );
GRANT SELECT, INSERT, UPDATE, DELETE ON oao.run_steering_messages TO oao_app;

ALTER TABLE oao.runtime_dispatches
  ADD COLUMN settling_started_at timestamptz;

ALTER TABLE oao.messages
  ADD COLUMN delivery_kind text NOT NULL DEFAULT 'initial'
    CHECK (delivery_kind IN ('initial', 'steer')),
  ADD COLUMN steering_message_id uuid,
  ADD CONSTRAINT messages_steering_message_fkey
    FOREIGN KEY (organization_id, project_id, steering_message_id)
    REFERENCES oao.run_steering_messages (organization_id, project_id, id)
    ON DELETE CASCADE,
  ADD CONSTRAINT messages_steering_kind_check
    CHECK ((delivery_kind = 'steer') = (steering_message_id IS NOT NULL));

ALTER TABLE oao.runtime_wake_jobs
  DROP CONSTRAINT runtime_wake_jobs_kind_check;
ALTER TABLE oao.runtime_wake_jobs
  ADD CONSTRAINT runtime_wake_jobs_kind_check
    CHECK (kind IN ('admit', 'reconcile', 'cancel', 'deadline', 'tool_result', 'approval', 'steer'));

ALTER TABLE oao.product_events DROP CONSTRAINT product_events_event_kind_check;
ALTER TABLE oao.product_events ADD CONSTRAINT product_events_event_kind_check CHECK (event_kind IN (
  'delegation.created', 'delegation.follow_up_created', 'delegation.completed',
  'delegation.failed', 'delegation.cancelled',
  'skill.draft_created', 'skill.draft_discarded',
  'skill.created', 'skill.version_published', 'skill.version_deprecated',
  'skill.version_revoked', 'skill.activated', 'skill.resource_read',
  'skill.disabled', 'skill.enabled', 'skill.deleted',
  'mcp.server_created', 'mcp.server_version_published',
  'mcp.discovery_completed', 'mcp.discovery_failed', 'mcp.toolset_published',
  'mcp.credential_created', 'mcp.credential_rotated', 'mcp.credential_revoked',
  'mcp.call_started', 'mcp.call_completed', 'mcp.call_failed', 'mcp.call_cancelled',
  'harness.operation_started', 'harness.operation_completed',
  'harness.operation_failed', 'harness.operation_cancelled',
  'harness.operation_timed_out', 'harness.operation_step',
  'run.created', 'run.state_changed', 'run.cancellation_requested',
  'run.suggestion_created',
  'run.steering_queued', 'run.steering_applied', 'run.steering_promoted', 'run.steering_cancelled',
  'message.created',
  'tool_call.requested', 'tool_call.claimed', 'tool_call.result_submitted', 'tool_call.result_committed',
  'approval.requested', 'approval.resolved', 'sandbox.created', 'sandbox.started',
  'sandbox.stopped', 'sandbox.failed', 'sandbox.command_started', 'sandbox.command_completed',
  'sandbox.command_failed', 'model.invocation_completed', 'model.invocation_failed',
  'model.invocation_started', 'model.retry_scheduled',
  'runtime.dispatch_reserved', 'runtime.dispatch_admitted', 'runtime.dispatch_reconciled',
  'runtime.recovery_started', 'runtime.recovery_completed', 'runtime.cancellation_draining',
  'session.summary_changed'
));
