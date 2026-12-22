import { env } from "cloudflare:workers";
import { appError, errorChainMatches } from "@/lib/app-error";
import type {
  RuntimeDomainKind,
  RuntimeExecutionState,
  RuntimeProviderKind,
} from "@/db/schema";

const textEncoder = new TextEncoder();

export interface RuntimeVmSpec {
  vmId: string;
  ordinal: number;
  runtimeVmName: string;
  imageDigest: string;
  specDigest: string;
  kinoDigest: string;
  cpuMillis: number;
  memoryMib: number;
  diskMib: number;
}

interface RuntimeExecutionIdentityRow {
  id: string;
  user_id: string;
  organization_id: string | null;
  host_id: string | null;
  provider_kind: RuntimeProviderKind;
  provider_connection_id: string | null;
  domain_kind: RuntimeDomainKind;
  domain_id: string;
  generation: number;
  source_execution_id: string | null;
  checkpoint_id: string | null;
  state: RuntimeExecutionState;
  lease_expires_at: number | null;
  created_at: number;
  current_generation: number;
}

export function drizzleQueryToD1Statement(
  d1: D1Database,
  query: { toSQL(): { sql: string; params: unknown[] } },
): D1PreparedStatement {
  const compiled = query.toSQL();
  return d1.prepare(compiled.sql).bind(...compiled.params);
}

/**
 * Runs a scenario-run mutation and its provider-neutral runtime projection in
 * one D1 batch. The projection used to be maintained by scenario_runs
 * triggers; keeping it in the command batch preserves the same rollback and
 * cross-domain active-slot semantics without schema-owned behavior.
 */
export async function executeScenarioRunRuntimeProjection(input: {
  d1: D1Database;
  runId: string;
  statements: D1PreparedStatement[];
  mode: "create" | "update";
}): Promise<D1Result<unknown>[]> {
  const runId = requiredId(input.runId, "runId");
  const projection = scenarioRunRuntimeProjectionStatements(
    input.d1,
    runId,
    input.mode,
  );
  try {
    return await input.d1.batch([...input.statements, ...projection]);
  } catch (error) {
    if (isActiveRuntimeSlotConflict(error)) {
      throw activeRuntimeSlotConflict();
    }
    if (
      errorChainMatches(
        error,
        /runtime_executions_generation_positive|scenario runtime execution identity mismatch/i,
      )
    ) {
      throw appError(
        409,
        "scenario_runtime_execution_identity_mismatch",
        "the scenario run does not reference its generation-one runtime execution",
      );
    }
    throw error;
  }
}

/** Deletes a scenario run and every execution generation in its domain. */
export async function deleteScenarioRunRuntimeProjection(input: {
  d1: D1Database;
  runId: string;
  userId?: string;
  statements?: D1PreparedStatement[];
}): Promise<{ deleted: boolean }> {
  const runId = requiredId(input.runId, "runId");
  const userId = normalizedOptionalId(input.userId);
  const deleteStatements =
    input.statements ??
    [
      input.d1
        .prepare(
          `DELETE FROM scenario_runs
           WHERE run_id = ?1 AND (?2 IS NULL OR user_id = ?2)`,
        )
        .bind(runId, userId),
    ];
  if (deleteStatements.length === 0) {
    throw invalidRuntimeInput("a scenario delete requires a mutation statement");
  }
  const results = await input.d1.batch([
    ...deleteStatements,
    input.d1
      .prepare(
        `DELETE FROM runtime_executions
         WHERE domain_kind = 'scenario'
           AND domain_id = ?1
           AND NOT EXISTS (
             SELECT 1 FROM scenario_runs WHERE run_id = ?1
           )`,
      )
      .bind(runId),
  ]);
  // D1 includes rows removed by foreign-key cascades in meta.changes. A run
  // with SSH keys, transcripts, probes, or artifacts can therefore report
  // more than one change even though exactly one parent run matched.
  return { deleted: changes(results[0]) > 0 };
}

function scenarioRunRuntimeProjectionStatements(
  d1: D1Database,
  runId: string,
  mode: "create" | "update",
): D1PreparedStatement[] {
  const statements: D1PreparedStatement[] = [];
  if (mode === "create") {
    statements.push(
      d1
        .prepare(
          `INSERT INTO runtime_executions (
             id, user_id, organization_id, host_id, provider_kind,
             provider_connection_id, domain_kind, domain_id, generation,
             source_execution_id, checkpoint_id, state, lease_expires_at,
             archive_requested_at, ended_at, created_at, updated_at
           )
           SELECT
             coalesce(run.runtime_execution_id, run.run_id),
             run.user_id,
             run.organization_id,
             run.host_id,
             'agent_kvm',
             NULL,
             'scenario',
             run.run_id,
             1,
             NULL,
             NULL,
             CASE
               WHEN run.state = 'queued' THEN 'queued'
               WHEN run.state = 'provisioning' THEN 'provisioning'
               WHEN run.state IN (
                 'teardown_requested', 'tearing_down', 'archiving'
               ) THEN 'archiving'
               WHEN run.state = 'completed' THEN 'archived'
               WHEN run.state = 'failed' THEN 'failed'
               ELSE 'ready'
             END,
             NULL,
             CASE
               WHEN run.state IN (
                 'teardown_requested', 'tearing_down', 'archiving',
                 'completed', 'failed'
               ) THEN run.updated_at
               ELSE NULL
             END,
             CASE
               WHEN run.state = 'completed'
                 THEN coalesce(run.completed_at, run.updated_at)
               WHEN run.state = 'failed'
                 THEN coalesce(run.failed_at, run.updated_at)
               ELSE NULL
             END,
             run.created_at,
             run.updated_at
           FROM scenario_runs run
           WHERE run.run_id = ?1
             AND NOT EXISTS (
               SELECT 1
               FROM runtime_executions execution
               WHERE execution.id = coalesce(
                 run.runtime_execution_id,
                 run.run_id
               )
             )`,
        )
        .bind(runId),
      // A deliberately invalid generation is a transaction sentinel. It is
      // selected only for a mismatched pre-existing identity, so the named
      // Drizzle CHECK constraint aborts and rolls the entire command back.
      d1
        .prepare(
          `INSERT INTO runtime_executions (
             id, user_id, organization_id, host_id, provider_kind,
             provider_connection_id, domain_kind, domain_id, generation,
             source_execution_id, checkpoint_id, state, lease_expires_at,
             archive_requested_at, ended_at, created_at, updated_at
           )
           SELECT
             '__scenario_projection_mismatch__:' || run.run_id,
             run.user_id,
             run.organization_id,
             run.host_id,
             'agent_kvm',
             NULL,
             'scenario',
             run.run_id,
             0,
             NULL,
             NULL,
             'queued',
             NULL,
             NULL,
             NULL,
             run.created_at,
             run.updated_at
           FROM scenario_runs run
           INNER JOIN runtime_executions execution
             ON execution.id = coalesce(
               run.runtime_execution_id,
               run.run_id
             )
           WHERE run.run_id = ?1
             AND NOT (
               execution.user_id = run.user_id
               AND execution.organization_id IS run.organization_id
               AND execution.domain_kind = 'scenario'
               AND execution.domain_id = run.run_id
               AND execution.generation = 1
             )`,
        )
        .bind(runId),
      d1
        .prepare(
          `UPDATE scenario_runs
           SET runtime_execution_id = coalesce(runtime_execution_id, run_id)
           WHERE run_id = ?1 AND runtime_execution_id IS NULL`,
        )
        .bind(runId),
    );
  }

  statements.push(
    d1
      .prepare(
        `UPDATE runtime_executions
         SET
           host_id = (
             SELECT run.host_id
             FROM scenario_runs run
             WHERE run.run_id = ?1
           ),
           state = (
             SELECT CASE
               WHEN run.state = 'queued' THEN 'queued'
               WHEN run.state = 'provisioning' THEN 'provisioning'
               WHEN run.state IN (
                 'teardown_requested', 'tearing_down', 'archiving'
               ) THEN 'archiving'
               WHEN run.state = 'completed' THEN 'archived'
               WHEN run.state = 'failed' THEN 'failed'
               ELSE 'ready'
             END
             FROM scenario_runs run
             WHERE run.run_id = ?1
           ),
           archive_requested_at = CASE
             WHEN (
               SELECT run.state
               FROM scenario_runs run
               WHERE run.run_id = ?1
             ) IN (
               'teardown_requested', 'tearing_down', 'archiving',
               'completed', 'failed'
             ) THEN coalesce(
               archive_requested_at,
               (
                 SELECT run.updated_at
                 FROM scenario_runs run
                 WHERE run.run_id = ?1
               )
             )
             ELSE archive_requested_at
           END,
           ended_at = CASE
             WHEN (
               SELECT run.state
               FROM scenario_runs run
               WHERE run.run_id = ?1
             ) = 'completed' THEN (
               SELECT coalesce(run.completed_at, run.updated_at)
               FROM scenario_runs run
               WHERE run.run_id = ?1
             )
             WHEN (
               SELECT run.state
               FROM scenario_runs run
               WHERE run.run_id = ?1
             ) = 'failed' THEN (
               SELECT coalesce(run.failed_at, run.updated_at)
               FROM scenario_runs run
               WHERE run.run_id = ?1
             )
             ELSE ended_at
           END,
           updated_at = (
             SELECT run.updated_at
             FROM scenario_runs run
             WHERE run.run_id = ?1
           )
         WHERE id = (
             SELECT run.runtime_execution_id
             FROM scenario_runs run
             WHERE run.run_id = ?1
           )
           AND domain_kind = 'scenario'
           AND domain_id = ?1
           AND state <> 'archived'`,
      )
      .bind(runId),
    d1
      .prepare(
        `DELETE FROM active_runtime_slots
         WHERE execution_id = (
           SELECT run.runtime_execution_id
           FROM scenario_runs run
           WHERE run.run_id = ?1 AND run.active_key IS NULL
         )`,
      )
      .bind(runId),
    // No conflict handler is intentional: a slot owned by another runtime
    // aborts the whole D1 batch, just as the old trigger did.
    d1
      .prepare(
        `INSERT INTO active_runtime_slots (user_id, execution_id, acquired_at)
         SELECT
           run.user_id,
           run.runtime_execution_id,
           CASE WHEN ?2 = 'create' THEN run.created_at ELSE run.updated_at END
         FROM scenario_runs run
         WHERE run.run_id = ?1
           AND run.active_key IS NOT NULL
           AND run.runtime_execution_id IS NOT NULL
           AND run.launch_source IS NOT 'verify'
           AND EXISTS (SELECT 1 FROM runtime_executions execution
             WHERE execution.id = run.runtime_execution_id AND execution.state <> 'archived')
           AND NOT EXISTS (
             SELECT 1
             FROM active_runtime_slots slot
             WHERE slot.user_id = run.user_id
               AND slot.execution_id = run.runtime_execution_id
           )`,
      )
      .bind(runId, mode),
  );
  return statements;
}

export async function releaseActiveRuntimeSlot(input: {
  executionId: string;
  expectedGeneration: number;
  now?: number;
}): Promise<{ released: boolean }> {
  const execution = await requireCurrentRuntimeGeneration(
    input.executionId,
    input.expectedGeneration,
  );
  const now = validTimestamp(input.now ?? Date.now(), "now");
  const currentGuard = `EXISTS (
    SELECT 1
    FROM runtime_executions current
    WHERE current.id = ?
      AND current.generation = ?
      AND NOT EXISTS (
        SELECT 1 FROM runtime_executions newer
        WHERE newer.domain_kind = current.domain_kind
          AND newer.domain_id = current.domain_id
          AND newer.generation > current.generation
      )
  )`;
  const results = await env.DB.batch([
    env.DB.prepare(
      `UPDATE scenario_runs
       SET active_key = NULL, updated_at = max(updated_at + 1, ?)
       WHERE runtime_execution_id = ? AND active_key IS NOT NULL
         AND ${currentGuard}`,
    ).bind(now, execution.id, execution.id, input.expectedGeneration),
    env.DB.prepare(
      `DELETE FROM active_runtime_slots
       WHERE execution_id = ? AND ${currentGuard}`,
    ).bind(execution.id, execution.id, input.expectedGeneration),
  ]);
  await rejectIfGenerationRaced(
    execution,
    input.expectedGeneration,
    changes(results[0]) + changes(results[1]),
  );
  return { released: changes(results[0]) + changes(results[1]) > 0 };
}

export async function archiveRuntimeExecution(input: {
  executionId: string;
  expectedGeneration: number;
  endedAt?: number;
}): Promise<void> {
  const execution = await requireCurrentRuntimeGeneration(
    input.executionId,
    input.expectedGeneration,
  );
  const endedAt = validTimestamp(input.endedAt ?? Date.now(), "endedAt");
  const currentGuard = `EXISTS (
    SELECT 1
    FROM runtime_executions current
    WHERE current.id = ?
      AND current.generation = ?
      AND NOT EXISTS (
        SELECT 1 FROM runtime_executions newer
        WHERE newer.domain_kind = current.domain_kind
          AND newer.domain_id = current.domain_id
          AND newer.generation > current.generation
      )
  )`;
  const results = await env.DB.batch([
    env.DB.prepare(
      `UPDATE scenario_runs
       SET active_key = NULL, updated_at = max(updated_at + 1, ?)
       WHERE runtime_execution_id = ? AND active_key IS NOT NULL
         AND ${currentGuard}`,
    ).bind(endedAt, execution.id, execution.id, input.expectedGeneration),
    env.DB.prepare(
      `UPDATE host_resource_reservations
       SET state = 'released', released_at = coalesce(released_at, ?), updated_at = ?
       WHERE execution_id = ? AND state <> 'released' AND ${currentGuard}`,
    ).bind(
      endedAt,
      endedAt,
      execution.id,
      execution.id,
      input.expectedGeneration,
    ),
    env.DB.prepare(
      `DELETE FROM active_runtime_slots
       WHERE execution_id = ? AND ${currentGuard}`,
    ).bind(execution.id, execution.id, input.expectedGeneration),
    env.DB.prepare(
      `UPDATE runtime_executions
       SET state = 'archived',
           archive_requested_at = coalesce(archive_requested_at, ?),
           ended_at = coalesce(ended_at, ?),
           updated_at = ?
       WHERE id = ?
         AND generation = ?
         AND NOT EXISTS (
           SELECT 1 FROM runtime_executions newer
           WHERE newer.domain_kind = runtime_executions.domain_kind
             AND newer.domain_id = runtime_executions.domain_id
             AND newer.generation > runtime_executions.generation
         )`,
    ).bind(endedAt, endedAt, endedAt, execution.id, input.expectedGeneration),
  ]);
  if (changes(results[3]) !== 1) {
    throw runtimeGenerationStale(execution);
  }
}

export async function recordRuntimeVmTerminalTarget(input: {
  executionId: string;
  expectedGeneration: number;
  hostId: string;
  expectedHostSessionId: string;
  expectedHostCredentialGeneration: number;
  vmId: string;
  target: {
    host: string;
    port: number;
    username: string;
    hostKeyOpenssh: string;
    privateKeyOpenssh: string;
  };
  observedAt?: number;
}): Promise<void> {
  const execution = await requireCurrentRuntimeGeneration(
    input.executionId,
    input.expectedGeneration,
  );
  const vmId = requiredId(input.vmId, "vmId");
  const host = requiredId(input.target.host, "target.host");
  const username = requiredId(input.target.username, "target.username");
  const hostKeyOpenssh = requiredId(
    input.target.hostKeyOpenssh,
    "target.hostKeyOpenssh",
  );
  const privateKeyOpenssh = requiredId(
    input.target.privateKeyOpenssh,
    "target.privateKeyOpenssh",
  );
  const port = positiveInteger(input.target.port, "target.port");
  const observedAt = validTimestamp(
    input.observedAt ?? Date.now(),
    "observedAt",
  );
  const vm = await env.DB.prepare(
    `SELECT id, runtime_vm_name
     FROM runtime_vms
     WHERE execution_id = ? AND vm_id = ?`,
  )
    .bind(execution.id, vmId)
    .first<{ id: string; runtime_vm_name: string }>();
  if (!vm) {
    throw appError(404, "runtime_vm_not_found", "runtime VM not found");
  }
  const encrypted = await encryptRuntimePrivateKey({
    executionId: execution.id,
    vmId,
    runtimeVmName: vm.runtime_vm_name,
    hostKeyOpenssh,
    privateKeyOpenssh,
  });
  const result = await env.DB.prepare(
    `UPDATE runtime_vms
     SET terminal_host = ?,
         terminal_port = ?,
         terminal_username = ?,
         terminal_host_key_openssh = ?,
         terminal_private_key_ciphertext_b64 = ?,
         terminal_private_key_iv_b64 = ?,
         terminal_observed_at = ?,
         updated_at = ?
     WHERE id = ?
       AND execution_id = ?
       AND (terminal_observed_at IS NULL OR terminal_observed_at <= ?)
       AND EXISTS (
         SELECT 1
         FROM runtime_executions current
         INNER JOIN agent_hosts host ON host.id = current.host_id
         WHERE current.id = runtime_vms.execution_id
           AND current.generation = ?
           AND host.id = ?
           AND host.active_session_id = ?
           AND host.credential_generation = ?
           AND host.disabled = 0
           AND current.state NOT IN ('archived', 'failed')
           AND NOT EXISTS (
             SELECT 1 FROM runtime_executions newer
             WHERE newer.domain_kind = current.domain_kind
               AND newer.domain_id = current.domain_id
               AND newer.generation > current.generation
           )
       )`,
  )
    .bind(
      host,
      port,
      username,
      hostKeyOpenssh,
      encrypted.ciphertextB64,
      encrypted.ivB64,
      observedAt,
      observedAt,
      vm.id,
      execution.id,
      observedAt,
      input.expectedGeneration,
      input.hostId,
      input.expectedHostSessionId,
      input.expectedHostCredentialGeneration,
    )
    .run();
  if (changes(result) !== 1) {
    await requireCurrentRuntimeGeneration(
      execution.id,
      input.expectedGeneration,
    );
    const current = await env.DB.prepare(
      "SELECT vm.terminal_observed_at FROM runtime_vms vm " +
      "JOIN runtime_executions execution ON execution.id = vm.execution_id " +
      "JOIN agent_hosts host ON host.id = execution.host_id " +
      "WHERE vm.id = ? AND host.id = ? AND host.active_session_id = ? " +
      "AND host.credential_generation = ? AND host.disabled = 0",
    )
      .bind(vm.id, input.hostId, input.expectedHostSessionId, input.expectedHostCredentialGeneration)
      .first<{ terminal_observed_at: number | null }>();
    if ((current?.terminal_observed_at ?? -1) <= observedAt) {
      throw runtimeGenerationStale(execution);
    }
  }
}

export async function requireCurrentRuntimeGeneration(
  executionId: string,
  expectedGeneration: number,
): Promise<RuntimeExecutionIdentityRow> {
  const normalizedExecutionId = requiredId(executionId, "executionId");
  const normalizedGeneration = positiveInteger(
    expectedGeneration,
    "expectedGeneration",
  );
  const row = await loadRuntimeExecutionIdentity(normalizedExecutionId);
  if (!row) {
    throw appError(
      404,
      "runtime_execution_not_found",
      "runtime execution not found",
    );
  }
  if (
    row.generation !== normalizedGeneration ||
    row.current_generation !== normalizedGeneration
  ) {
    throw runtimeGenerationStale(row);
  }
  return row;
}

async function loadRuntimeExecutionIdentity(
  executionId: string,
): Promise<RuntimeExecutionIdentityRow | null> {
  return env.DB.prepare(
    `SELECT
       execution.id,
       execution.user_id,
       execution.organization_id,
       execution.host_id,
       execution.provider_kind,
       execution.provider_connection_id,
       execution.domain_kind,
       execution.domain_id,
       execution.generation,
       execution.source_execution_id,
       execution.checkpoint_id,
       execution.state,
       execution.lease_expires_at,
       execution.created_at,
       (
         SELECT max(current.generation)
         FROM runtime_executions current
         WHERE current.domain_kind = execution.domain_kind
           AND current.domain_id = execution.domain_id
       ) AS current_generation
     FROM runtime_executions execution
     WHERE execution.id = ?`,
  )
    .bind(executionId)
    .first<RuntimeExecutionIdentityRow>();
}

async function rejectIfGenerationRaced(
  execution: RuntimeExecutionIdentityRow,
  expectedGeneration: number,
  mutationChanges: number,
): Promise<void> {
  if (mutationChanges > 0) return;
  const current = await loadRuntimeExecutionIdentity(execution.id);
  if (
    !current ||
    current.generation !== expectedGeneration ||
    current.current_generation !== expectedGeneration
  ) {
    throw runtimeGenerationStale(current ?? execution);
  }
}

function runtimeGenerationStale(
  execution: Pick<
    RuntimeExecutionIdentityRow,
    "domain_kind" | "domain_id" | "current_generation"
  >,
) {
  return appError(
    409,
    "runtime_generation_stale",
    `runtime generation is stale for ${execution.domain_kind}:${execution.domain_id}; current generation is ${execution.current_generation}`,
  );
}

function activeRuntimeSlotConflict() {
  return appError(
    409,
    "runtime_active_slot_conflict",
    "the user already has an active scenario runtime",
  );
}

function isActiveRuntimeSlotConflict(error: unknown): boolean {
  return errorChainMatches(
    error,
    /active[_ ]runtime[_ ]slots?|scenario_runs\.active_key|scenario_runs_active_key_uidx/,
  );
}

function changes(result: D1Result<unknown> | undefined): number {
  return result?.meta.changes ?? 0;
}

function requiredId(value: string, name: string): string {
  const normalized = value?.trim();
  if (!normalized) {
    throw invalidRuntimeInput(`${name} must be a non-empty string`);
  }
  return normalized;
}

function normalizedOptionalId(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  return requiredId(value, "identifier");
}

function positiveInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw invalidRuntimeInput(`${name} must be a positive integer`);
  }
  return value;
}

function nonNegativeInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw invalidRuntimeInput(`${name} must be a non-negative integer`);
  }
  return value;
}

function validTimestamp(value: number, name: string): number {
  return nonNegativeInteger(value, name);
}

function invalidRuntimeInput(message: string) {
  return appError(400, "runtime_execution_invalid", message);
}

async function encryptRuntimePrivateKey(input: {
  executionId: string;
  vmId: string;
  runtimeVmName: string;
  hostKeyOpenssh: string;
  privateKeyOpenssh: string;
}): Promise<{ ciphertextB64: string; ivB64: string }> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    {
      name: "AES-GCM",
      iv: toArrayBuffer(iv),
      additionalData: toArrayBuffer(runtimeKeyContext(input)),
    },
    await runtimeEncryptionKey(),
    toArrayBuffer(textEncoder.encode(input.privateKeyOpenssh)),
  );
  return {
    ciphertextB64: bytesToBase64(new Uint8Array(ciphertext)),
    ivB64: bytesToBase64(iv),
  };
}

export async function runtimeEncryptionKey(): Promise<CryptoKey> {
  const secret = env.SCENARIO_RUN_KEY_ENCRYPTION_SECRET?.trim();
  if (!secret) {
    throw appError(
      500,
      "runtime_key_secret_missing",
      "runtime credential encryption is not configured",
    );
  }
  const digest = await crypto.subtle.digest(
    "SHA-256",
    textEncoder.encode(secret),
  );
  return crypto.subtle.importKey("raw", digest, "AES-GCM", false, [
    "encrypt",
    "decrypt",
  ]);
}

function runtimeKeyContext(input: {
  executionId: string;
  vmId: string;
  runtimeVmName: string;
  hostKeyOpenssh: string;
}): Uint8Array {
  return textEncoder.encode(
    `${input.executionId}\0${input.vmId}\0${input.runtimeVmName}\0${input.hostKeyOpenssh}`,
  );
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  }
  return btoa(binary);
}

export function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const output = new Uint8Array(bytes.length);
  output.set(bytes);
  return output.buffer;
}
