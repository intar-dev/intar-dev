import { HOST_STATE_REPORT_SCHEMA_VERSION } from "@/generated/constants";
import { and, eq, inArray } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import {
  hostActualState,
  hostCpuReservations,
  hostDesiredState,
  hostResourceReservations,
  scenarioRuns,
} from "@/db/schema";

export interface HostCpuReservationCapacity {
  schedulableCpuMillis: number;
  reportedCommittedCpuMillis: number;
  controlPlanePendingCpuMillis: number;
  controlPlaneCommittedCpuMillis: number;
  effectiveCommittedCpuMillis: number;
  availableCpuMillis: number;
}

export interface HostCpuReservationCapacityRow {
  runId: string;
  cpuMillis: number;
  state: "pending" | "committed";
}

export function cpuReservationForVms(
  cpuMillisByVm: readonly number[],
): number {
  if (
    cpuMillisByVm.length === 0 ||
    cpuMillisByVm.some(
      (cpuMillis) => !Number.isSafeInteger(cpuMillis) || cpuMillis <= 0,
    )
  ) {
    throw new Error("scenario CPU reservation is invalid");
  }
  const cpuMillis = cpuMillisByVm.reduce(
    (total, cpuMillis) => total + cpuMillis,
    0,
  );
  if (!Number.isSafeInteger(cpuMillis)) {
    throw new Error("scenario CPU reservation overflows");
  }
  return cpuMillis;
}

export async function reconcileHostCpuReservations(
  db: DrizzleD1Database,
  hostId: string,
  nowUnixMs: number,
): Promise<{ releasedRunIds: string[] }> {
  const reservations = await db
    .select()
    .from(hostCpuReservations)
    .where(eq(hostCpuReservations.hostId, hostId));
  if (!reservations.length) {
    return { releasedRunIds: [] };
  }

  const runRows = await db
    .select({
      runId: scenarioRuns.runId,
      activeKey: scenarioRuns.activeKey,
      deleteRequestedAt: scenarioRuns.deleteRequestedAt,
      completedAt: scenarioRuns.completedAt,
      failedAt: scenarioRuns.failedAt,
      runtimeExecutionId: scenarioRuns.runtimeExecutionId,
    })
    .from(scenarioRuns)
    .where(
      inArray(
        scenarioRuns.runId,
        reservations.map((reservation) => reservation.runId),
      ),
    );
  const runById = new Map(runRows.map((run) => [run.runId, run]));
  const [desiredRow] = await db
    .select({ docJson: hostDesiredState.docJson })
    .from(hostDesiredState)
    .where(eq(hostDesiredState.hostId, hostId))
    .limit(1);
  const [actualRow] = await db
    .select({
      appliedDesiredVersion: hostActualState.appliedDesiredVersion,
      reportJson: hostActualState.reportJson,
    })
    .from(hostActualState)
    .where(eq(hostActualState.hostId, hostId))
    .limit(1);
  const desired = desiredRow?.docJson;
  const actual = actualRow?.reportJson;
  const actualHasAppliedDesired =
    desired !== undefined &&
    actualRow !== undefined &&
    actualRow.appliedDesiredVersion >= desired.version;
  const releasedRunIds: string[] = [];

  for (const reservation of reservations) {
    const run = runById.get(reservation.runId);
    const terminalOrDeleting =
      !run ||
      run.activeKey === null ||
      run.deleteRequestedAt !== null ||
      run.completedAt !== null ||
      run.failedAt !== null;

    if (terminalOrDeleting && desired && actual && actualHasAppliedDesired) {
      const desiredRunning = desired.vms.some(
        (vm) =>
          vm.run_id === reservation.runId && vm.desired_phase === "running",
      );
      const actualPresent = actual.vms.some(
        (vm) => vm.run_id === reservation.runId && vm.phase !== "absent",
      );
      if (!desiredRunning && !actualPresent) {
        const executionId = run?.runtimeExecutionId ?? reservation.runId;
        const [deleted] = await db.batch([
          db
            .delete(hostCpuReservations)
            .where(
              and(
                eq(hostCpuReservations.hostId, hostId),
                eq(hostCpuReservations.runId, reservation.runId),
                eq(hostCpuReservations.state, "committed"),
              ),
            )
            .returning({ runId: hostCpuReservations.runId }),
          db
            .update(hostResourceReservations)
            .set({
              state: "released",
              releasedAt: nowUnixMs,
              updatedAt: nowUnixMs,
            })
            .where(
              and(
                eq(hostResourceReservations.executionId, executionId),
                eq(hostResourceReservations.hostId, hostId),
                inArray(hostResourceReservations.state, [
                  "pending",
                  "committed",
                ]),
              ),
            ),
        ]);
        if (deleted.length > 0) {
          releasedRunIds.push(reservation.runId);
        }
        continue;
      }
    }

    // Keep the declared reservation until applied absence proves teardown.
    await syncScenarioRuntimeResourceReservation(db, {
      executionId: run?.runtimeExecutionId ?? reservation.runId,
      hostId,
      cpuMillis: reservation.cpuMillis,
      nowUnixMs,
    });
  }

  return { releasedRunIds };
}

async function syncScenarioRuntimeResourceReservation(
  db: DrizzleD1Database,
  input: {
    executionId: string;
    hostId: string;
    cpuMillis: number;
    nowUnixMs: number;
  },
): Promise<void> {
  await db
    .update(hostResourceReservations)
    .set({
      cpuMillis: input.cpuMillis,
      state: "committed",
      expiresAt: null,
      updatedAt: input.nowUnixMs,
    })
    .where(
      and(
        eq(hostResourceReservations.executionId, input.executionId),
        eq(hostResourceReservations.hostId, input.hostId),
        inArray(hostResourceReservations.state, ["pending", "committed"]),
      ),
    );
}

export function hostCpuReservationCapacityFromSnapshot(
  report: unknown,
  reservations: readonly HostCpuReservationCapacityRow[],
): HostCpuReservationCapacity | null {
  const reported = strictCpuCapacity(report);
  if (!reported) {
    return null;
  }
  const controlPlanePendingCpuMillis = sumCpuMillis(
    reservations.filter((reservation) => reservation.state === "pending"),
  );
  const controlPlaneCommittedCpuMillis = sumCpuMillis(
    reservations.filter((reservation) => reservation.state === "committed"),
  );
  const reservedRunIds = new Set(
    reservations.map((reservation) => reservation.runId),
  );
  const reportedCpuByReservedRun = reportedCpuMillisByRun(
    report,
    reservedRunIds,
  );
  const reportedReservedCpuMillis = [
    ...reportedCpuByReservedRun.values(),
  ].reduce((sum, cpuMillis) => sum + cpuMillis, 0);
  const reportedUnreservedCpuMillis = Math.max(
    0,
    reported.reportedCommittedCpuMillis - reportedReservedCpuMillis,
  );
  const effectiveCommittedCpuMillis =
    reservations.reduce(
      (sum, reservation) =>
        sum +
        Math.max(
          reservation.cpuMillis,
          reportedCpuByReservedRun.get(reservation.runId) ?? 0,
        ),
      0,
    ) + reportedUnreservedCpuMillis;

  return {
    ...reported,
    controlPlanePendingCpuMillis,
    controlPlaneCommittedCpuMillis,
    effectiveCommittedCpuMillis,
    availableCpuMillis: Math.max(
      0,
      reported.schedulableCpuMillis - effectiveCommittedCpuMillis,
    ),
  };
}

/**
 * Whether a reported VM's CPU is load jailerd still counts. An absent VM's is
 * not, and a failed VM's may not be: its jail can be gone while the report
 * still names its CPU. A failed VM whose unit still runs is counted by its
 * reservation and by jailerd's committed figure, so leaving it out can only
 * over-count.
 */
export function reportedVmHoldsCpu(vm: Record<string, unknown>): boolean {
  return vm.phase !== "absent" && vm.phase !== "failed";
}

function reportedCpuMillisByRun(
  report: unknown,
  runIds: ReadonlySet<string>,
): Map<string, number> {
  const byRun = new Map<string, number>();
  if (!isRecord(report) || !Array.isArray(report.vms) || runIds.size === 0) {
    return byRun;
  }
  for (const vm of report.vms) {
    if (
      !isRecord(vm) ||
      typeof vm.run_id !== "string" ||
      !runIds.has(vm.run_id) ||
      !reportedVmHoldsCpu(vm)
    ) {
      continue;
    }
    const runtimeConstraints = isRecord(vm.runtime_constraints)
      ? vm.runtime_constraints
      : null;
    const resourceState = isRecord(vm.resource_state)
      ? vm.resource_state
      : null;
    const attestedEffective = readPositiveInteger(
      runtimeConstraints?.cpu_millis,
    );
    const quotaUs = readPositiveInteger(resourceState?.cpu_quota_us);
    const periodUs = readPositiveInteger(resourceState?.cpu_period_us);
    const quotaEffective =
      quotaUs !== null && periodUs !== null
        ? Math.ceil((quotaUs * 1_000) / periodUs)
        : null;
    const cpuMillis = attestedEffective ?? quotaEffective;
    if (cpuMillis !== null && Number.isSafeInteger(cpuMillis)) {
      byRun.set(vm.run_id, (byRun.get(vm.run_id) ?? 0) + cpuMillis);
    }
  }
  return byRun;
}

/** The schema of a bridge 9 host state report. */
export const HOST_STATE_REPORT_SCHEMA_VERSION_V3 = 8;

/** The report's hardware facts allow an attested launch, whatever its load. */
export function strictCpuHardware(report: unknown): boolean {
  if (!isRecord(report)) return false;
  // A bridge 9 report states hardware facts; every launch path it has is
  // the attested one.
  const hardware = report.schema_version === HOST_STATE_REPORT_SCHEMA_VERSION_V3 && isRecord(report.hardware)
    ? report.hardware
    : null;
  const capabilities = hardware
    ? {
        supports_kvm: hardware.kvm, supports_vsock: hardware.vsock, supports_reflink: hardware.reflink,
        supports_nftables: true, supports_jailer_v3: true, supports_template_backed_launch: true,
        fast_template_store: true, supports_hard_cpu_quota: hardware.hard_cpu_quota,
        supports_landlock: hardware.landlock, supports_cgroup_v2: hardware.cgroup_v2,
        cloud_hypervisor_sha256: hardware.cloud_hypervisor_sha256,
      }
    : report.schema_version === HOST_STATE_REPORT_SCHEMA_VERSION && isRecord(report.capabilities)
      ? report.capabilities
      : null;
  return !(
    !capabilities ||
    capabilities.supports_kvm !== true ||
    capabilities.supports_vsock !== true ||
    capabilities.supports_reflink !== true ||
    capabilities.supports_nftables !== true ||
    capabilities.supports_jailer_v3 !== true ||
    capabilities.supports_template_backed_launch !== true ||
    capabilities.fast_template_store !== true ||
    capabilities.supports_hard_cpu_quota !== true ||
    capabilities.supports_landlock !== true ||
    capabilities.supports_cgroup_v2 !== true ||
    typeof capabilities.cloud_hypervisor_sha256 !== "string" ||
    !/^[a-f0-9]{64}$/.test(capabilities.cloud_hypervisor_sha256)
  );
}

export function strictCpuCapacity(
  report: unknown,
): Pick<
  HostCpuReservationCapacity,
  "schedulableCpuMillis" | "reportedCommittedCpuMillis"
> | null {
  if (!isRecord(report) || !strictCpuHardware(report)) return null;
  const capacity = isRecord(report.capacity) ? report.capacity : null;
  if (!capacity) return null;
  const schedulableCpuMillis = readNonNegativeInteger(
    capacity.schedulable_cpu_millis,
  );
  const reportedCommittedCpuMillis = readNonNegativeInteger(
    capacity.committed_cpu_millis,
  );
  const totalCpuMillis = readNonNegativeInteger(capacity.total_cpu_millis);
  const reservedCpuMillis = readNonNegativeInteger(
    capacity.reserved_cpu_millis,
  );
  if (
    schedulableCpuMillis === null ||
    reportedCommittedCpuMillis === null ||
    totalCpuMillis === null ||
    reservedCpuMillis === null ||
    reservedCpuMillis + schedulableCpuMillis > totalCpuMillis ||
    reportedCommittedCpuMillis > schedulableCpuMillis
  ) {
    return null;
  }
  return { schedulableCpuMillis, reportedCommittedCpuMillis };
}

function sumCpuMillis(rows: readonly { cpuMillis: number }[]): number {
  return rows.reduce((sum, row) => sum + row.cpuMillis, 0);
}

function readNonNegativeInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : null;
}

function readPositiveInteger(value: unknown): number | null {
  const integer = readNonNegativeInteger(value);
  return integer !== null && integer > 0 ? integer : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
/** Builds the D1 statement that admits one run into the host CPU quota. */
export function admissionCpuQuotaStatement(input: {
  d1: D1Database;
  runId: string;
  userId: string;
  hostId: string;
  cpuMillis: number;
  desiredVersion: number;
  nowUnixMs: number;
}): D1PreparedStatement {
  // The row is written under the desired-state version fence, so a lost
  // compare-and-set leaves neither the run nor the quota behind.
  return input.d1
    .prepare(
      "INSERT INTO host_cpu_reservations (" +
        "run_id, host_id, cpu_millis, state, expires_at, created_at, updated_at" +
        ") SELECT run.run_id, run.host_id, ?1, 'committed', NULL, ?2, ?2" +
        " FROM scenario_runs run" +
        " WHERE run.run_id = ?3 AND run.user_id = ?4 AND run.host_id = ?5" +
        " AND EXISTS (SELECT 1 FROM host_desired_state desired" +
        " WHERE desired.host_id = run.host_id AND desired.version = ?6)",
    )
    .bind(
      input.cpuMillis,
      input.nowUnixMs,
      input.runId,
      input.userId,
      input.hostId,
      input.desiredVersion,
    );
}

/** Builds the D1 statement that records the generic resource reservation. */
export function admissionResourceReservationStatement(input: {
  d1: D1Database;
  runId: string;
  hostId: string;
  resources: { cpuMillis: number; memoryMib: number; worstCaseDiskMib: number };
  expiresAt: number | null;
  nowUnixMs: number;
}): D1PreparedStatement {
  return input.d1
    .prepare(
      "INSERT INTO host_resource_reservations (" +
        "execution_id, host_id, cpu_millis, memory_mib, worst_case_disk_mib," +
        " state, expires_at, released_at, created_at, updated_at" +
        ") SELECT run.runtime_execution_id, run.host_id, ?1, ?2, ?3, 'pending'," +
        " ?4, NULL, ?5, ?5" +
        " FROM scenario_runs run" +
        " WHERE run.run_id = ?6 AND run.host_id = ?7" +
        " AND run.state = 'provisioning'",
    )
    .bind(
      input.resources.cpuMillis,
      input.resources.memoryMib,
      input.resources.worstCaseDiskMib,
      input.expiresAt,
      input.nowUnixMs,
      input.runId,
      input.hostId,
    );
}
