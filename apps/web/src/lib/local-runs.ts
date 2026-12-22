// Local runs: the VMs run on the learner's own computer (#399).
//
// A run row needs a host. A local run points at a placeholder, one per
// learner, that can never connect, be scheduled or get a registry token.
// `scenario_runs.runtime = 'local'` is the truth; the host id only satisfies
// the foreign key. No host acknowledges anything for a local run, so the
// server ends one in a single write.

import { env } from "cloudflare:workers";
import { deleteScenarioArtifactStorage } from "@/lib/scenario-artifact-storage";
import { updateRunState } from "@/lib/scenario-runs/storage";

/** The magic prefix of a placeholder host's id. */
export const LOCAL_HOST_PREFIX = "local:";

/** A local run with no change for this long is closed. */
// ponytail: one fixed window; make it per scenario once reports carry a heartbeat.
export const LOCAL_RUN_SILENCE_MS = 60 * 60_000;

export function localHostId(userId: string): string {
  return LOCAL_HOST_PREFIX + userId;
}

export function isLocalHostId(hostId: string | null | undefined): boolean {
  return hostId?.startsWith(LOCAL_HOST_PREFIX) === true;
}

/** Creates the learner's placeholder host unless it exists. */
export function ensureLocalHostStatement(
  d1: D1Database,
  userId: string,
  now: number,
): D1PreparedStatement {
  return d1.prepare(
    "INSERT INTO agent_hosts (id, user_id, name, scope, role, disabled," +
      " scenario_enabled, connected, credential_generation, created_at, updated_at)" +
      " SELECT ?1, owner.id, 'local', NULL, 'agent', 1, 0, 0, 0, ?3, ?3" +
      " FROM user owner WHERE owner.id = ?2" +
      " ON CONFLICT (id) DO NOTHING",
  ).bind(localHostId(userId), userId, now);
}

/**
 * Ends a local run at once: every VM is completed, so the run completes (or
 * stays failed), the learner's active slot is freed whether or not a shutdown
 * was requested first, and a solved run counts for its course. The state of a
 * run that has fully ended is left untouched. Recordings that were not stored
 * by then are dropped; if that fails, the run has still ended and the reaper
 * tries again.
 */
export async function endLocalRun(input: {
  d1: D1Database;
  runId: string;
  userId?: string;
}): Promise<boolean> {
  const run = await input.d1.prepare(
    "SELECT (active_key IS NULL AND NOT EXISTS (SELECT 1 FROM json_each(state_json, '$.vms') vm" +
      " WHERE json_extract(vm.value, '$.phase') <> 'completed')) AS settled" +
      " FROM scenario_runs WHERE run_id = ?1 AND runtime = 'local'" +
      " AND (?2 IS NULL OR user_id = ?2)",
  ).bind(input.runId, input.userId ?? null).first<{ settled: number }>();
  if (!run) return false;
  if (run.settled !== 1) {
    // The same write the platform's teardown acceptance ends with: it frees the
    // slot even when delete_requested_at is already set, which the report
    // projection deliberately does not.
    await updateRunState(input.runId, {
      mutate: (state) => ({
        ...state,
        vms: state.vms.map((vm) => ({ ...vm, phase: "completed" as const })),
      }),
      releaseActiveSlot: true,
    });
  }
  try {
    await dropPendingArtifacts(input.d1, input.runId);
  } catch (error) {
    console.error(
      JSON.stringify({
        event: "local_run_artifact_drop_failed",
        runId: input.runId,
        error: error instanceof Error ? error.message : String(error),
      }),
    );
  }
  return true;
}

/**
 * A completed VM takes no more artifact writes, so what is not uploaded when a
 * local run ends never will be, and would keep the run from being deleted.
 */
async function dropPendingArtifacts(d1: D1Database, runId: string): Promise<void> {
  const runtimePending = "upload_status <> 'uploaded' AND execution_id =" +
    " (SELECT runtime_execution_id FROM scenario_runs WHERE run_id = ?1)";
  const scenarioPending = "upload_status <> 'uploaded' AND run_id = ?1";
  const { results } = await d1.prepare(
    "SELECT r2_key AS r2Key, r2_upload_id AS r2UploadId FROM runtime_artifacts" +
      ` LEFT JOIN runtime_artifact_uploads ON artifact_id = id WHERE ${runtimePending}` +
      " UNION SELECT r2_key, r2_upload_id FROM scenario_run_artifacts" +
      ` LEFT JOIN scenario_run_artifact_uploads ON artifact_id = id WHERE ${scenarioPending}`,
  ).bind(runId).all<{ r2Key: string; r2UploadId: string | null }>();
  if (!results.length) return;
  await deleteScenarioArtifactStorage(env.VM_RUN_ARTIFACTS_BUCKET, results);
  await d1.batch([
    d1.prepare(`DELETE FROM runtime_artifacts WHERE ${runtimePending}`).bind(runId),
    d1.prepare(`DELETE FROM scenario_run_artifacts WHERE ${scenarioPending}`).bind(runId),
  ]);
}

/**
 * Closes local runs that have been silent for too long, and drops what an
 * ended one still has pending. Bounded per call.
 */
export async function reapSilentLocalRuns(
  d1: D1Database,
  now = Date.now(),
): Promise<number> {
  const { results } = await d1.prepare(
    "SELECT run_id, updated_at FROM scenario_runs WHERE runtime = 'local'" +
      // Not IS NOT NULL: only a range uses the unique index on active_key.
      " AND active_key > '' AND updated_at < ?1" +
      // ponytail: reads every local run (by the host index); index the pending
      // artifacts if there are ever too many.
      " UNION ALL SELECT run_id, updated_at FROM scenario_runs" +
      " WHERE host_id >= 'local:' AND host_id < 'local;' AND runtime = 'local'" +
      " AND active_key IS NULL AND updated_at < ?1" +
      " AND (EXISTS (SELECT 1 FROM scenario_run_artifacts artifact" +
      " WHERE artifact.run_id = scenario_runs.run_id AND artifact.upload_status <> 'uploaded')" +
      " OR EXISTS (SELECT 1 FROM runtime_artifacts artifact" +
      " WHERE artifact.execution_id = scenario_runs.runtime_execution_id AND artifact.upload_status <> 'uploaded'))" +
      " ORDER BY updated_at LIMIT 50",
  ).bind(now - LOCAL_RUN_SILENCE_MS).all<{ run_id: string }>();
  let closed = 0;
  for (const { run_id: runId } of results) {
    // The oldest come first, so one that cannot be ended must not stop the rest.
    try {
      await endLocalRun({ d1, runId });
      closed += 1;
    } catch (error) {
      console.error(
        JSON.stringify({
          event: "local_run_reap_failed",
          runId,
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    }
  }
  return closed;
}
