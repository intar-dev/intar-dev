import { sql } from "drizzle-orm";
import {
  index,
  integer,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";
import type { SignedCredential } from "@/lib/openbadges";
import type { RevisionTaskV1 } from "@/generated/contracts/scenario-revision-v1";
import { organization, user } from "./core";
import { agentHosts } from "./platform";
import { runtimeExecutions } from "./runtime";
import { type ScenarioRunHintSnapshot, jsonText, nowMsDefault } from "./shared";

/**
 * The exact request scope of an admitted start. It is stored with the run so
 * an idempotent replay can prove it belongs to the same attempt: a replay that
 * changes the scenario, the host, the organization, the candidate proof, or
 * the trusted authorization flags is a conflict, never a reuse.
 */
export interface ScenarioStartRequestScope {
  scenarioId: string;
  organizationId: string | null;
  hostId: string | null;
  candidateRevision: string | null;
  candidateBuildId: string | null;
  allowDrainedAdminProof: boolean;
  allowSequenceBypass: boolean;
  /** Present on a run started from the play page, which is gone (#494); old rows keep it. */
  launchSource?: "play";
  ref?: string | null;
  /** Present on a start of a local run. */
  runtime?: "local";
}

export const scenarioRuns = sqliteTable(
  "scenario_runs",
  {
    runId: text("run_id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    organizationId: text("organization_id").references(() => organization.id, {
      onDelete: "restrict",
    }),
    runtimeExecutionId: text("runtime_execution_id").references(
      () => runtimeExecutions.id,
      { onDelete: "set null" },
    ),
    hostId: text("host_id")
      .notNull()
      .references(() => agentHosts.id, { onDelete: "restrict" }),
    // Where the VMs run: on a scheduled host, or on the learner's own
    // computer through the desktop channel (#399).
    runtime: text("runtime")
      .$type<"platform" | "local">()
      .notNull()
      .default("platform"),
    scenarioId: text("scenario_id").notNull(),
    scenarioName: text("scenario_name").notNull(),
    // The scenario revision the run started from, and its tasks.
    scenarioRev: text("scenario_rev"),
    tasksJson: jsonText<RevisionTaskV1[]>("tasks_json"),
    // `play`: a run from the play page, which is gone (#494). Finished ones
    // stay in their owners' history; such a run has no access any more.
    launchSource: text("launch_source").$type<
      "course" | "play" | "assignment" | "verify"
    >(),
    ref: text("ref"),
    endReason: text("end_reason").$type<"lab_failed" | "verify_timeout">(),
    // Immutable course/lecture context. Old runs remain readable with nulls.
    courseScopeKey: text("course_scope_key"),
    courseId: text("course_id"),
    courseTitle: text("course_title"),
    lectureId: text("lecture_id"),
    lectureTitle: text("lecture_title"),
    lectureSummary: text("lecture_summary"),
    lectureBodyMarkdown: text("lecture_body_markdown"),
    lectureOrdinal: integer("lecture_ordinal"),
    lectureCount: integer("lecture_count"),
    title: text("title").notNull(),
    tagline: text("tagline").notNull(),
    briefingMarkdown: text("briefing_markdown").notNull(),
    objectivesJson: text("objectives_json").notNull(),
    difficulty: text("difficulty").notNull(),
    estimatedMinutes: integer("estimated_minutes").notNull(),
    tagsJson: jsonText<string[]>("tags_json").notNull(),
    hintsJson: jsonText<ScenarioRunHintSnapshot[]>("hints_json").notNull(),
    solutionMarkdown: text("solution_markdown").notNull(),
    revealedHintsJson: jsonText<string[]>("revealed_hints_json")
      .default([])
      .notNull(),
    solutionRevealedAt: integer("solution_revealed_at"),
    solutionAssisted: integer("solution_assisted", { mode: "boolean" })
      .default(false)
      .notNull(),
    vmCount: integer("vm_count").notNull(),
    state: text("state").notNull(),
    stateRank: integer("state_rank").notNull(),
    // The owning user id while the run is active, null once terminal; the
    // unique index enforces one active run per user across all scenarios.
    activeKey: text("active_key"),
    // The caller-supplied idempotency key of the admitted start request. The
    // unique index makes an identical repeat return the same run instead of
    // creating a second VM set.
    requestIdempotencyKey: text("request_idempotency_key"),
    requestScopeJson: jsonText<ScenarioStartRequestScope>("request_scope_json"),
    stateJson: text("state_json").notNull(),
    archiveEnteredAt: integer("archive_entered_at"),
    deleteRequestedAt: integer("delete_requested_at"),
    routeCleanupId: text("route_cleanup_id"),
    solvedAt: integer("solved_at"),
    completedAt: integer("completed_at"),
    failedAt: integer("failed_at"),
    hiddenAt: integer("hidden_at"),
    // The public share link's id while the owner shares the run, else null.
    // The share's terminal log lives in its RunShareDO, named by this id.
    shareId: text("share_id"),
    createdAt: integer("created_at").default(nowMsDefault).notNull(),
    updatedAt: integer("updated_at").default(nowMsDefault).notNull(),
  },
  (table) => [
    uniqueIndex("scenario_runs_active_key_uidx").on(table.activeKey),
    uniqueIndex("scenario_runs_share_id_uidx").on(table.shareId),
    uniqueIndex("scenario_runs_request_idempotency_uidx").on(
      table.userId,
      table.requestIdempotencyKey,
    ),
    index("scenario_runs_user_scenario_idx").on(
      table.userId,
      table.scenarioId,
      table.createdAt,
    ),
    // The kept revisions ask, per revision, for the runs started from it.
    index("scenario_runs_scenario_rev_idx").on(table.scenarioId, table.scenarioRev),
    index("scenario_runs_host_idx").on(table.hostId, table.createdAt),
    index("scenario_runs_organization_idx").on(
      table.organizationId,
      table.createdAt,
    ),
    index("scenario_runs_course_unit_idx").on(
      table.userId,
      table.courseScopeKey,
      table.courseId,
      table.lectureId,
      table.createdAt,
    ),
    index("scenario_runs_admin_archive_page_idx")
      .on(
        sql`coalesce(${table.archiveEnteredAt}, ${table.createdAt})`,
        table.runId,
      )
      .where(
        sql`${table.hiddenAt} IS NULL AND ${table.state} IN ('archiving', 'completed', 'failed')`,
      ),
    uniqueIndex("scenario_runs_runtime_execution_uidx").on(
      table.runtimeExecutionId,
    ),
  ],
);

/** Completion is durable even when its source run is later deleted. */
export const courseUnitCompletions = sqliteTable(
  "course_unit_completions",
  {
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    scopeKey: text("scope_key").notNull(),
    courseId: text("course_id").notNull(),
    lectureId: text("lecture_id").notNull(),
    sourceRunId: text("source_run_id").references(() => scenarioRuns.runId, {
      onDelete: "set null",
    }),
    completedAt: integer("completed_at").notNull(),
  },
  (table) => [
    uniqueIndex("course_unit_completions_unit_uidx").on(
      table.userId,
      table.scopeKey,
      table.courseId,
      table.lectureId,
    ),
    index("course_unit_completions_scope_course_idx").on(
      table.scopeKey,
      table.courseId,
      table.lectureId,
    ),
  ],
);

/**
 * An Open Badges 3.0 credential for a completed course. The signed credential
 * is stored verbatim and served as is; it is never re-signed.
 */
export const courseBadges = sqliteTable(
  "course_badges",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    scopeKey: text("scope_key").notNull(),
    courseId: text("course_id").notNull(),
    courseTitle: text("course_title").notNull(),
    issuedAt: integer("issued_at").notNull(),
    credential: jsonText<SignedCredential>("credential_json").notNull(),
    createdAt: integer("created_at").notNull().default(nowMsDefault),
  },
  (table) => [
    uniqueIndex("course_badges_course_uidx").on(
      table.userId,
      table.scopeKey,
      table.courseId,
    ),
  ],
);

export const scenarioRunSshKeys = sqliteTable(
  "scenario_run_ssh_keys",
  {
    id: text("id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .references(() => scenarioRuns.runId, { onDelete: "cascade" }),
    vmId: text("vm_id").notNull(),
    runtimeVmName: text("runtime_vm_name").notNull(),
    publicKeyOpenssh: text("public_key_openssh").notNull(),
    privateKeyCiphertextB64: text("private_key_ciphertext_b64").notNull(),
    privateKeyIvB64: text("private_key_iv_b64").notNull(),
    createdAt: integer("created_at").default(nowMsDefault).notNull(),
  },
  (table) => [
    uniqueIndex("scenario_run_ssh_keys_run_vm_uidx").on(
      table.runId,
      table.vmId,
    ),
    index("scenario_run_ssh_keys_run_runtime_idx").on(
      table.runId,
      table.runtimeVmName,
    ),
  ],
);

export const scenarioRunArtifacts = sqliteTable(
  "scenario_run_artifacts",
  {
    id: text("id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .references(() => scenarioRuns.runId, { onDelete: "cascade" }),
    vmId: text("vm_id").notNull(),
    ordinal: integer("ordinal").notNull(),
    kind: text("kind").notNull(),
    filename: text("filename").notNull(),
    contentType: text("content_type").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    sha256: text("sha256").notNull(),
    r2Key: text("r2_key").notNull(),
    uploadStatus: text("upload_status").notNull(),
    createdAt: integer("created_at").default(nowMsDefault).notNull(),
    uploadedAt: integer("uploaded_at"),
  },
  (table) => [
    uniqueIndex("scenario_run_artifacts_vm_ordinal_uidx").on(
      table.vmId,
      table.ordinal,
    ),
    index("scenario_run_artifacts_run_idx").on(
      table.runId,
      table.vmId,
      table.ordinal,
    ),
    index("scenario_run_artifacts_r2_key_idx").on(table.r2Key),
  ],
);

export const scenarioRunArtifactUploads = sqliteTable(
  "scenario_run_artifact_uploads",
  {
    artifactId: text("artifact_id")
      .primaryKey()
      .references(() => scenarioRunArtifacts.id, { onDelete: "cascade" }),
    r2UploadId: text("r2_upload_id"),
    uploadedPartsJson: text("uploaded_parts_json").notNull(),
    nextExpectedPart: integer("next_expected_part").notNull(),
    updatedAt: integer("updated_at").default(nowMsDefault).notNull(),
  },
);

/** Plain-text transcript of one SSH session, rendered agent-side from the
 * raw recording. Session metadata lives in the run state document
 * (`vm.sessionTimeline`); only the potentially large text sits here so the
 * run page can lazy-load it per session. */
export const scenarioRunSessionTranscripts = sqliteTable(
  "scenario_run_session_transcripts",
  {
    id: text("id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .references(() => scenarioRuns.runId, { onDelete: "cascade" }),
    vmId: text("vm_id").notNull(),
    sessionIndex: integer("session_index").notNull(),
    transcript: text("transcript").notNull(),
    createdAt: integer("created_at").default(nowMsDefault).notNull(),
  },
  (table) => [
    uniqueIndex("scenario_run_session_transcripts_session_uidx").on(
      table.runId,
      table.vmId,
      table.sessionIndex,
    ),
  ],
);

/**
 * What a workshop host (an organization admin) may pull for a workshop it
 * prepares in the desktop app: one row per machine of a lecture, written
 * when the app fetches the workshop's bundle. Pulls read it beside the
 * learner's own active local runs (`readLocalRunGrant`), only while the row
 * lasts and the user is still an admin of the organization.
 */
export const workshopGrants = sqliteTable(
  "workshop_grants",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    /** The catalog the lecture was picked from: null for the public one. */
    organizationId: text("organization_id").references(() => organization.id, { onDelete: "cascade" }),
    /** The course prepared and the lab's scenario: a pull holds only while both are still served. */
    courseId: text("course_id").notNull(),
    scenarioId: text("scenario_id").notNull(),
    imageDigest: text("image_digest").notNull(),
    specDigest: text("spec_digest").notNull(),
    kinoDigest: text("kino_digest").notNull(),
    expiresAt: integer("expires_at").notNull(),
    createdAt: integer("created_at").default(nowMsDefault).notNull(),
  },
  (table) => [
    index("workshop_grants_user_expiry_idx").on(table.userId, table.expiresAt),
    // The registry sweep and the cleanup of expired grants read by expiry.
    index("workshop_grants_expiry_idx").on(table.expiresAt),
  ],
);
