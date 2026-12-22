import { appError } from "@/lib/app-error";

/** The operators' drain: image-ops owns it. */
export const IMAGE_CUTOVER_GATE = "image_cutover";

/**
 * SQL that holds while new runs must not start: an operator drain, which an
 * administrative proof start may run under.
 */
export function runsHeldCondition(allowDrainedAdminProof?: boolean): string {
  if (allowDrainedAdminProof) return "0";
  return (
    "EXISTS (SELECT 1 FROM runtime_operation_gates gate WHERE" +
    ` gate.key = '${IMAGE_CUTOVER_GATE}' AND gate.state = 'drained')`
  );
}

export async function assertAgentKvmRunsOpen(
  database: D1Database,
  options: { allowDrainedAdminProof?: boolean } = {},
): Promise<void> {
  const row = await database
    .prepare(`SELECT ${runsHeldCondition(options.allowDrainedAdminProof)} AS held`)
    .first<{ held: number }>();
  if (row?.held) {
    throw appError(
      503,
      "runtime_cutover_drained",
      "new VM runs are paused for a short runtime update",
    );
  }
}
