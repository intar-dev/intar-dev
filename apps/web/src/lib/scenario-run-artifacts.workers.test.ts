/// <reference types="@cloudflare/vitest-plugin/types" />

import { env } from "cloudflare:workers";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  agentHosts,
  scenarioRunArtifacts,
  scenarioRuns,
  user,
} from "@/db/schema";
import {
  RUN_PHASE_ORDER,
  buildInitialRunState,
  recomputeRunState,
} from "@/lib/run-state";
import {
  getScenarioRunForUser,
  listScenarioRunsForUser,
} from "@/lib/scenario-runs";
import {
  loadStoredRunLifecycle,
  persistStoredRunLifecycle,
} from "@/control-plane/agent-run-artifacts/storage";
import { platformArtifactFixture } from "@/control-plane/agent-run-artifacts/test-fixtures";
import { getScenarioRunStatusForUser } from "@/lib/scenario-runs/status";
import { resetD1Database } from "@/test/d1-migrations";

describe("scenario run artifact ledger", () => {
  beforeEach(async () => {
    await resetD1Database();
  });

  it("hydrates uploaded segments without advertising an artifact-only replay", async () => {
    await seedCompletedRun();
    const db = drizzle(env.DB);
    await db.insert(scenarioRunArtifacts).values([
      artifact("segment-uploaded", 0, "uploaded", "ssh_recording_segment"),
      artifact("segment-pending", 1, "pending", "ssh_recording_segment"),
      artifact("console-uploaded", 2, "uploaded", "console_log"),
    ]);

    const run = await getScenarioRunForUser({
      runId: "run-1",
      userId: "user-1",
    });
    const runs = await listScenarioRunsForUser({ userId: "user-1" });

    expect(run.replayArtifacts.map((entry) => entry.id)).toEqual([
      "segment-uploaded",
    ]);
    expect(run.vms[0]?.replayArtifacts.map((entry) => entry.id)).toEqual([
      "segment-uploaded",
    ]);
    expect(runs).toHaveLength(1);
    expect(runs[0]?.hasReplay).toBe(false);
    expect(runs[0]?.replayState).toBe("none");
  });

  it("keeps a finished run from the removed play page listed and readable by its owner, with no course", async () => {
    await seedIdentity();
    await insertCompletedRun({ sessionTimeline: true, hasRecording: true });
    // As production keeps such a run (#494): play launch, its page's ref, no course.
    await drizzle(env.DB).update(scenarioRuns).set({
      launchSource: "play", ref: "stream-42", courseScopeKey: null, courseId: null, courseTitle: null, lectureId: null,
    }).where(eq(scenarioRuns.runId, "run-1"));
    await drizzle(env.DB)
      .insert(scenarioRunArtifacts)
      .values(artifact("segment-uploaded", 0, "uploaded", "ssh_recording_segment"));

    const runs = await listScenarioRunsForUser({ userId: "user-1" });
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ runId: "run-1", courseId: null, courseTitle: null, replayState: "ready", hasReplay: true });
    const run = await getScenarioRunForUser({ runId: "run-1", userId: "user-1" });
    expect(run).toMatchObject({ id: "run-1", phase: "completed", courseLocation: null });
    expect(run.replayArtifacts.map((entry) => entry.id)).toEqual(["segment-uploaded"]);
    expect(await getScenarioRunStatusForUser({ runId: "run-1", userId: "user-1" })).toMatchObject({ phase: "completed", hasReplay: true });
  });

  it("advertises replay only when a usable session timeline exists", async () => {
    await seedIdentity();
    await insertCompletedRun({ sessionTimeline: true, hasRecording: true });

    const runs = await listScenarioRunsForUser({ userId: "user-1" });

    expect(runs[0]).toMatchObject({
      activity: "settled",
      replayState: "ready",
      hasReplay: true,
    });
  });

  it("lists a run with its recorded course without reading any catalog", async () => {
    await seedCompletedRun();
    await drizzle(env.DB).update(scenarioRuns).set({
      courseScopeKey: "public", courseId: "course", courseTitle: "Course", lectureId: "lecture", lectureOrdinal: 2, lectureCount: 3,
    });
    const prepare = vi.spyOn(env.DB, "prepare");
    try {
      const runs = await listScenarioRunsForUser({ userId: "user-1" });
      expect(runs[0]?.courseLocation).toMatchObject({ courseId: "course", lectureId: "lecture", step: 2, steps: 3 });
      expect(prepare).toHaveBeenCalledTimes(1);
    } finally {
      prepare.mockRestore();
    }
  });

  it("does not advertise console-only archives as replays", async () => {
    await seedCompletedRun();
    await drizzle(env.DB)
      .insert(scenarioRunArtifacts)
      .values(artifact("console-uploaded", 0, "uploaded", "console_log"));

    const run = await getScenarioRunForUser({
      runId: "run-1",
      userId: "user-1",
    });
    const runs = await listScenarioRunsForUser({ userId: "user-1" });

    expect(run.replayArtifacts).toEqual([]);
    expect(run.vms[0]?.replayArtifacts).toEqual([]);
    expect(runs[0]?.hasReplay).toBe(false);
  });

  it("does not advertise pending replay segments", async () => {
    await seedCompletedRun();
    await drizzle(env.DB)
      .insert(scenarioRunArtifacts)
      .values(
        artifact("segment-pending", 0, "pending", "ssh_recording_segment"),
      );

    const run = await getScenarioRunForUser({
      runId: "run-1",
      userId: "user-1",
    });
    const runs = await listScenarioRunsForUser({ userId: "user-1" });

    expect(run.replayArtifacts).toEqual([]);
    expect(run.vms[0]?.replayArtifacts).toEqual([]);
    expect(runs[0]?.hasReplay).toBe(false);
  });

  it("skips replay-ledger hydration while a run is active", async () => {
    await seedIdentity();
    await insertActiveRun();
    await drizzle(env.DB)
      .insert(scenarioRunArtifacts)
      .values(
        artifact("unexpected-active-segment", 0, "uploaded", "ssh_recording_segment"),
      );

    const run = await getScenarioRunForUser({
      runId: "run-1",
      userId: "user-1",
    });

    expect(run.phase).toBe("provisioning");
    expect(run.replayArtifacts).toEqual([]);
    expect(run.vms[0]?.replayArtifacts).toEqual([]);
  });

  it("never sends a raw probe value or error to the learner", async () => {
    await seedIdentity();
    const probe = {
      id: "nginx",
      label: "nginx answers",
      kind: "command",
      status: "failed",
      error: "raw probe error",
      value: { stdout: "raw probe value" },
    };
    await insertActiveRun({
      bootProbes: [{ ...probe, id: "boot", phase: "boot" as const }],
      scenarioProbes: [{ ...probe, phase: "scenario" as const }],
    });

    const run = await getScenarioRunForUser({ runId: "run-1", userId: "user-1" });
    const status = await getScenarioRunStatusForUser({
      runId: "run-1",
      userId: "user-1",
    });

    for (const vm of [...run.vms, ...status.vms]) {
      for (const reported of [...vm.bootProbes, ...vm.scenarioProbes]) {
        expect(reported).toMatchObject({ status: "failed", error: null, value: null });
      }
      expect(vm.bootProbes).toHaveLength(1);
      expect(vm.scenarioProbes).toHaveLength(1);
    }
    expect(JSON.stringify([run, status])).not.toContain("raw probe");
  });

  it("does not let stale artifact completion bypass teardown acceptance", async () => {
    await seedIdentity();
    await insertActiveRun();
    const db = drizzle(env.DB);
    const runVm = await platformArtifactFixture(env.DB, "vm-1-run-1");
    const stale = await loadStoredRunLifecycle(db, "run-1");
    expect(stale).not.toBeNull();
    if (!stale) return;

    const deleteRequestedAt = Date.now() + 1;
    await db
      .update(scenarioRuns)
      .set({ deleteRequestedAt, updatedAt: deleteRequestedAt })
      .where(eq(scenarioRuns.runId, "run-1"));
    const completed = recomputeRunState({
      ...stale.state,
      phase: "completed",
      vms: stale.state.vms.map((vm) => ({ ...vm, phase: "completed" })),
    });

    await persistStoredRunLifecycle(
      db,
      runVm,
      stale,
      completed,
      deleteRequestedAt + 1,
    );

    const [row] = await db
      .select({ activeKey: scenarioRuns.activeKey })
      .from(scenarioRuns)
      .where(eq(scenarioRuns.runId, "run-1"));
    expect(row?.activeKey).toBe("user-1");
  });

  it("removes stale state document replays when the ledger has none", async () => {
    await seedIdentity();
    await insertCompletedRun({ staleReplay: true });

    const run = await getScenarioRunForUser({
      runId: "run-1",
      userId: "user-1",
    });

    expect(run.replayArtifacts).toEqual([]);
    expect(run.vms[0]?.replayArtifacts).toEqual([]);
  });

  it("orders replay segments by VM state order and artifact ordinal", async () => {
    await seedIdentity();
    await insertCompletedRun({ vmIds: ["vm-z", "vm-a"] });
    await drizzle(env.DB)
      .insert(scenarioRunArtifacts)
      .values([
        artifact(
          "vm-a-segment-1",
          1,
          "uploaded",
          "ssh_recording_segment",
          "vm-a",
        ),
        artifact(
          "vm-z-segment-1",
          1,
          "uploaded",
          "ssh_recording_segment",
          "vm-z",
        ),
        artifact(
          "vm-a-segment-0",
          0,
          "uploaded",
          "ssh_recording_segment",
          "vm-a",
        ),
        artifact(
          "vm-z-segment-0",
          0,
          "uploaded",
          "ssh_recording_segment",
          "vm-z",
        ),
      ]);

    const run = await getScenarioRunForUser({
      runId: "run-1",
      userId: "user-1",
    });

    expect(
      run.vms.map((vm) => vm.replayArtifacts.map((entry) => entry.id)),
    ).toEqual([
      ["vm-z-segment-0", "vm-z-segment-1"],
      ["vm-a-segment-0", "vm-a-segment-1"],
    ]);
    expect(run.replayArtifacts.map((entry) => entry.id)).toEqual([
      "vm-z-segment-0",
      "vm-z-segment-1",
      "vm-a-segment-0",
      "vm-a-segment-1",
    ]);
  });

  it("derives replay state for a full 100-run page", async () => {
    await seedIdentity();
    const now = Date.now();
    for (let index = 0; index < 100; index += 1) {
      await insertCompletedRun({
        runId: `run-${index}`,
        createdAt: now + index,
        sessionTimeline: index === 0,
        hasRecording: index === 0,
      });
    }
    await drizzle(env.DB)
      .insert(scenarioRunArtifacts)
      .values(
        artifact(
          "segment-page-boundary",
          0,
          "uploaded",
          "ssh_recording_segment",
          "vm-1",
          "run-0",
        ),
      );

    const runs = await listScenarioRunsForUser({ userId: "user-1" });

    expect(runs).toHaveLength(100);
    expect(runs.find((run) => run.runId === "run-0")?.hasReplay).toBe(true);
    expect(runs.filter((run) => run.hasReplay)).toHaveLength(1);
  });
});

async function seedCompletedRun(): Promise<void> {
  await seedIdentity();
  await insertCompletedRun();
}

async function seedIdentity(): Promise<void> {
  const db = drizzle(env.DB);
  await db.insert(user).values({
    id: "user-1",
    name: "Artifact Owner",
    email: "artifact-owner@example.com",
  });
  await db.insert(agentHosts).values({
    id: "host-1",
    userId: "user-1",
    name: "Artifact Host",
  });
}

async function insertCompletedRun({
  runId = "run-1",
  vmIds = ["vm-1"],
  createdAt = Date.now(),
  staleReplay = false,
  sessionTimeline = false,
  hasRecording = false,
}: {
  runId?: string;
  vmIds?: string[];
  createdAt?: number;
  staleReplay?: boolean;
  sessionTimeline?: boolean;
  hasRecording?: boolean;
} = {}): Promise<void> {
  const db = drizzle(env.DB);

  const initial = buildInitialRunState({
    vms: vmIds.map((vmId, ordinal) => ({
      id: vmId,
      ordinal,
      scenarioVmId: `scenario-${vmId}`,
      scenarioVmName: `server-${ordinal}`,
      runtimeVmName: `${vmId}-${runId}`,
      hostname: `server-${ordinal}`,
      launchSummary: {
        scenarioVmName: `server-${ordinal}`,
        hostname: `server-${ordinal}`,
        probePhaseMap: {},
        probeDescriptors: [],
      },
    })),
  });
  const completed = recomputeRunState({
    ...initial,
    phase: "completed",
    vms: initial.vms.map((vm) => ({ ...vm, phase: "completed" })),
  });
  const withRecordingState = {
    ...completed,
    vms: completed.vms.map((vm, index) => ({
      ...vm,
      hasRecording: index === 0 ? hasRecording : false,
      sessionTimeline:
        index === 0 && sessionTimeline
          ? [
              {
                index: 0,
                startTimestampMs: createdAt,
                durationMs: 1_000,
                exitCode: 0,
                castFilename: "session.cast",
                castArtifactId: "segment-uploaded",
                transcriptTruncated: false,
              },
            ]
          : null,
    })),
  };
  const staleArtifact = {
    id: "stale-segment",
    hostId: "host-1",
    runId,
    vmId: vmIds[0] ?? "vm-1",
    kind: "ssh_recording_segment",
    filename: "stale.cast",
    contentType: "application/x-asciicast",
    sizeBytes: 64,
  };
  const state = staleReplay
    ? {
        ...withRecordingState,
        replayArtifacts: [staleArtifact],
        vms: withRecordingState.vms.map((vm, index) => ({
          ...vm,
          replayArtifacts: index === 0 ? [staleArtifact] : [],
        })),
      }
    : withRecordingState;
  await db.insert(scenarioRuns).values({
    runId,
    userId: "user-1",
    hostId: "host-1",
    scenarioId: "scenario-1",
    scenarioName: "scenario-1",
    title: "Scenario",
    tagline: "Test",
    briefingMarkdown: "Briefing",
    objectivesJson: "[]",
    difficulty: "easy",
    estimatedMinutes: 10,
    tagsJson: [],
    hintsJson: [],
    solutionMarkdown: "Solution",
    vmCount: vmIds.length,
    state: state.phase,
    stateRank: RUN_PHASE_ORDER[state.phase],
    activeKey: null,
    stateJson: JSON.stringify(state),
    completedAt: createdAt,
    createdAt,
    updatedAt: createdAt,
  });
}

async function insertActiveRun(
  probes: Partial<
    Pick<ReturnType<typeof buildInitialRunState>["vms"][number], "bootProbes" | "scenarioProbes">
  > = {},
): Promise<void> {
  const db = drizzle(env.DB);
  const createdAt = Date.now();
  const initial = buildInitialRunState({
    vms: [
      {
        id: "vm-1",
        ordinal: 0,
        scenarioVmId: "scenario-vm-1",
        scenarioVmName: "server-0",
        runtimeVmName: "vm-1-run-1",
        hostname: "server-0",
        launchSummary: {
          scenarioVmName: "server-0",
          hostname: "server-0",
          probePhaseMap: {},
          probeDescriptors: [],
        },
      },
    ],
  });
  const active = recomputeRunState({
    ...initial,
    phase: "provisioning",
    vms: initial.vms.map((vm) => ({ ...vm, ...probes, phase: "booting" })),
  });
  await db.insert(scenarioRuns).values({
    runId: "run-1",
    userId: "user-1",
    hostId: "host-1",
    scenarioId: "broken-nginx",
    scenarioName: "broken-nginx",
    title: "Broken nginx",
    tagline: "Fix it",
    briefingMarkdown: "Repair nginx.",
    objectivesJson: "[]",
    difficulty: "easy",
    estimatedMinutes: 15,
    tagsJson: [],
    hintsJson: [],
    solutionMarkdown: "",
    revealedHintsJson: [],
    solutionAssisted: false,
    vmCount: 1,
    state: active.phase,
    stateRank: RUN_PHASE_ORDER[active.phase],
    activeKey: "user-1",
    stateJson: JSON.stringify(active),
    createdAt,
    updatedAt: createdAt,
  });
}

function artifact(
  id: string,
  ordinal: number,
  uploadStatus: string,
  kind: "ssh_recording_segment" | "console_log",
  vmId = "vm-1",
  runId = "run-1",
) {
  const extension = kind === "ssh_recording_segment" ? "cast" : "log";
  return {
    id,
    runId,
    vmId,
    ordinal,
    kind,
    filename: `${id}.${extension}`,
    contentType:
      kind === "ssh_recording_segment"
        ? "application/x-asciicast"
        : "text/plain; charset=utf-8",
    sizeBytes: 64,
    sha256: "a".repeat(64),
    r2Key: `runs/${runId}/${id}.${extension}`,
    uploadStatus,
    uploadedAt: uploadStatus === "uploaded" ? Date.now() : null,
  };
}
