import { HEX_RE, DIGEST_RE, OCI_PREFIX } from "@/control-plane/image-registry/push";
import { type HeliopolisEnv, heliopolisEnabled, heliopolisWriteRoots } from "@/control-plane/image-registry/heliopolis";
import { KINO_ARTIFACT_TYPE } from "@/generated/constants";
import { HOST_DESIRED_STATE_SCHEMA_VERSION_V3 } from "@/lib/desired-state-store";
import { ACTIVE_EXECUTIONS, KEPT_REVISIONS_CTE } from "@/lib/kept-revisions";
import {
  acquireRegistrySweep,
  assertRegistrySweepDeletable,
  finishRegistrySweep,
  heartbeatRegistrySweep,
  readRegistryAdmissionState,
  recordRegistryGcProgress,
} from "@/lib/image-registry-admission";

/**
 * Mark and sweep of the OCI store, `oci/sha256/<hex>` in the image registry
 * bucket, and the revision rows nothing needs any more.
 *
 * Mark: one SQL root set, then the index closure of its manifests:
 *   - revisions that may still be used: live, candidate, building, the three
 *     most recently live of each scenario, and any a running run started from;
 *     their machine images, learn and verify specs, and the current image of
 *     each machine's build key
 *   - machine builds in flight, and any build that moved within the age guard
 *   - the snapshot (image, spec, Kino) of every run whose execution is active
 *   - every bridge 9 desired state: VM images, specs and Kino, cached images,
 *     the Kino pin
 *   - unexpired personal image preparations
 *   - every Kino pin, current and previous, and every Kino artifact
 *   - manifests indexed within the age guard, so a push that has not posted
 *     its result yet keeps its blobs
 *   - the images a pipeline recorded for its scope (#441), both
 *     architectures: those whose build key a kept revision of that scope
 *     names, and those recorded within the age guard
 * A manifest root is closed over `registry_manifest_blobs` (config and
 * layers); a spec root is a blob of its own.
 *
 * Rows first: before a delete pass removes any object it removes the rows of
 * every manifest that is no root: its blob index, the scope images that name
 * it, and the manifest row, and it takes the image off a finished build that
 * recorded it. A window holds only some of an image's objects, so without
 * this an image could lose layers while its row still said it was stored.
 * A manifest row therefore means every blob of the image is there. While
 * such rows are left, the pass deletes no object.
 *
 * Sweep: one key window of the listing per pass, from a cursor kept on the
 * pass's gc-run row. An object is deleted only when it is unmarked, older than
 * the age guard, inside `oci/sha256/`, and the pass holds the exclusive sweep
 * lease, which no writer may hold at the same time.
 *
 * Heliopolis: once `HELIOPOLIS_URL` is set, machine images are pushed there,
 * not to R2. A delete pass then writes every machine manifest D1 has a
 * row of (a row means the image is there) as the root set of Heliopolis's
 * `machines` (`crates/heliopolis/README.md`, "Garbage collection") before it
 * removes anything. The R2 sweep goes on for Kino artifacts, specs, and the
 * machine images pushed to R2 before the copy, and a marked machine object R2
 * lacks is no fault: it lives in Heliopolis.
 *
 * Fail closed: an unreadable Kino pin set, a malformed root digest, a manifest
 * root without its index row or without blob rows, a marked object the
 * listing lacks, a listing that stops early, or any D1 error stops the pass
 * before its first delete.
 */

export const OCI_SWEEP_OWNER = "oci-registry-sweep";
/** Nothing younger is deleted: a blob lands before its manifest, a spec before its revision. */
export const OCI_SWEEP_AGE_GUARD_MS = 24 * 60 * 60 * 1000;

export interface OciSweepOptions {
  /** R2 list pages per pass. */
  listPages?: number;
  /** Keys per R2 list page; R2 allows at most 1000. */
  listPageLimit?: number;
  /** Deletes per pass. */
  maxDeletes?: number;
  /** Keys per delete batch, each re-checked against the gate. */
  batchSize?: number;
  /** Revision rows removed per pass. */
  revisionLimit?: number;
  /** Unrooted manifests whose rows one statement batch removes; an image has thousands of index rows. */
  manifestBatch?: number;
  /** Such batches per pass. */
  manifestBatches?: number;
  leaseMs?: number;
  /** The first wait before a failed lease release is tried again; later waits grow by it. */
  finishRetryMs?: number;
}

const DEFAULTS: Required<OciSweepOptions> = {
  listPages: 20,
  listPageLimit: 1000,
  maxDeletes: 1000,
  batchSize: 200,
  revisionLimit: 100,
  manifestBatch: 20,
  manifestBatches: 50,
  leaseMs: 5 * 60 * 1000,
  finishRetryMs: 1000,
};
/** Tries to release a lease. */
const FINISH_TRIES = 4;
const FAULT_SAMPLE = 20;
const UNROOTED_COUNT_LIMIT = 1000;
const KEY_SAMPLE = 50;

export interface OciSweepFault {
  code: string;
  detail: string;
}

export interface OciSweepReport {
  mode: "report-only" | "delete";
  /** The pass finished the whole listing, deleted every candidate and faulted nowhere. */
  completed: boolean;
  /** More keys remain after this pass's window. */
  resumeRequired: boolean;
  faults: OciSweepFault[];
  /** The hex after which this pass listed, null from the start. */
  startAfter: string | null;
  /** Where the next pass starts; null wraps to the start. */
  nextStartAfter: string | null;
  listedObjects: number;
  listedBytes: number;
  /** Keys under the prefix that are not a digest: never deleted. */
  unrecognizedObjects: number;
  markedObjects: number;
  youngObjects: number;
  /** Manifests no root names: a delete pass removes their rows before any object. Counted up to a limit. */
  unrootedManifests: number;
  /** A bounded sample of them. */
  unrootedManifestSample: string[];
  /** Machine manifests written to Heliopolis as its root set; null when Heliopolis is off or the pass wrote none. */
  heliopolisRoots: number | null;
  /** Manifests whose rows this pass removed. */
  removedManifests: number;
  candidateObjects: number;
  candidateBytes: number;
  /** A bounded sample of candidate keys. */
  candidateSample: string[];
  deletedObjects: number;
  deletedBytes: number;
  revisionCandidates: number;
  deletedRevisions: number;
  error: string | null;
}

export interface OciSweepEnv extends HeliopolisEnv {
  DB: D1Database;
  VM_IMAGE_REGISTRY_BUCKET: R2Bucket;
}

export interface OciSweepInput {
  mode: "report-only" | "delete";
  nowMs: number;
  /** `KINO_PINS_JSON` of the serving control plane; null when it could not be read. */
  kinoPinsJson: string | null;
  /**
   * Report-only: the hex to plan after, "" for the start. Absent, a plan
   * covers the window the next delete pass would, from the saved cursor.
   */
  startAfter?: string;
}

/** `sha256:` and 64 lowercase hex; D1 refuses a GLOB pattern that spells out 64 classes. */
const validDigest = (column: string) =>
  `(typeof(${column}) = 'text' AND length(${column}) = 71 AND substr(${column}, 1, 7) = 'sha256:'
    AND substr(${column}, 8) NOT GLOB '*[^0-9a-f]*')`;

/** `roots(kind, digest, source)`. ?1 is the age-guard cutoff, ?2 the Kino pins as a JSON array. */
const ROOTS_SQL = `WITH ${KEPT_REVISIONS_CTE},
machines AS (
  SELECT revision.scenario_id || '@' || revision.rev AS source, machine.value AS m, scenario.scope_key AS scope_key
    FROM kept_revisions revision
    JOIN scenarios scenario ON scenario.id = revision.scenario_id,
         json_each(revision.doc_json, '$.machines') machine),
desired AS (
  SELECT host_id, doc_json FROM host_desired_state
   WHERE json_extract(doc_json, '$.schema_version') = ${HOST_DESIRED_STATE_SCHEMA_VERSION_V3}),
desired_vms AS (
  SELECT desired.host_id, vm.value AS v FROM desired, json_each(desired.doc_json, '$.vms') vm),
run_vms AS (
  SELECT vm.execution_id, vm.image_digest, vm.spec_digest, vm.kino_digest FROM runtime_vms vm
    JOIN runtime_executions execution ON execution.id = vm.execution_id
   WHERE execution.state IN (${ACTIVE_EXECUTIONS})),
revision_roots(kind, digest, source) AS (
  SELECT 'manifest', json_extract(m, '$.image_digest'), 'revision ' || source FROM machines
  UNION ALL SELECT 'blob', json_extract(m, '$.spec'), 'revision ' || source FROM machines
  UNION ALL SELECT 'blob', json_extract(m, '$.verify_spec'), 'revision ' || source FROM machines
  UNION ALL SELECT 'manifest', build.image_digest, 'build ' || build.build_key
    FROM machines JOIN machine_builds build ON build.build_key = json_extract(m, '$.build_key')),
activity_roots(kind, digest, source) AS (
  SELECT 'manifest', image_digest, 'build ' || build_key FROM machine_builds
   WHERE state IN ('queued', 'assigned', 'building') OR updated_at >= ?1
  UNION ALL SELECT 'manifest', image_digest, 'run ' || execution_id FROM run_vms
  UNION ALL SELECT 'blob', spec_digest, 'run ' || execution_id FROM run_vms
  UNION ALL SELECT 'manifest', kino_digest, 'run ' || execution_id FROM run_vms
  UNION ALL SELECT 'manifest', image.value, 'preparation ' || prep.user_id
    FROM personal_image_preparations prep, json_each(prep.images_json) image
   WHERE prep.expires_at >= ?1 AND image.type = 'text'),
desired_roots(kind, digest, source) AS (
  SELECT 'manifest', json_extract(v, '$.image'), 'desired ' || host_id FROM desired_vms
  UNION ALL SELECT 'manifest', json_extract(v, '$.kino'), 'desired ' || host_id FROM desired_vms
  UNION ALL SELECT 'blob', json_extract(v, '$.spec'), 'desired ' || host_id FROM desired_vms
  UNION ALL SELECT 'manifest', cached.value, 'desired ' || desired.host_id
    FROM desired, json_each(desired.doc_json, '$.cached_images') cached
  UNION ALL SELECT 'manifest', json_extract(doc_json, '$.kino_pin'), 'desired ' || host_id FROM desired),
-- The arm64 image of a build: kept for as long as a kept revision needs the
-- build's key, and while the build is in flight or young, like the amd64 one.
-- And a scope's own images, of both architectures: for as long as a kept
-- revision of that scope needs the key, and while young. A row whose manifest
-- row is gone records nothing, for every reader, so it is no root either.
arm64_roots(kind, digest, source) AS (
  SELECT 'manifest', build.arm64_image_digest, 'arm64 build ' || build.build_key
    FROM machines JOIN machine_builds build ON build.build_key = json_extract(m, '$.build_key')
   WHERE build.arm64_image_digest IS NOT NULL
  UNION ALL SELECT 'manifest', arm64_image_digest, 'arm64 build ' || build_key FROM machine_builds
   WHERE arm64_image_digest IS NOT NULL AND (state IN ('queued', 'assigned', 'building') OR updated_at >= ?1)
  UNION ALL SELECT 'manifest', image.image_digest, 'scope image ' || image.scope_key || ' ' || image.build_key
    FROM machines JOIN scope_machine_images image
      ON image.scope_key = machines.scope_key AND image.build_key = json_extract(m, '$.build_key')
    JOIN registry_manifests present ON present.digest = image.image_digest
  UNION ALL SELECT 'manifest', image.image_digest, 'young scope image ' || image.scope_key || ' ' || image.build_key
    FROM scope_machine_images image JOIN registry_manifests present ON present.digest = image.image_digest
   WHERE image.created_at >= ?1),
pin_roots(kind, digest, source) AS (
  SELECT 'manifest', pin.value, 'kino pin' FROM json_each(?2) pin
  -- Every Kino artifact: an artifact can be pinned long after its push, and a
  -- re-push keeps its first created_at. They are few and small.
  UNION ALL SELECT 'manifest', digest, 'kino artifact' FROM registry_manifests WHERE artifact_type = '${KINO_ARTIFACT_TYPE}'
  UNION ALL SELECT 'manifest', digest, 'young manifest' FROM registry_manifests WHERE created_at >= ?1
  -- A workshop's images and specs while its host may pull them (#584); its
  -- Kino is an artifact, kept above.
  UNION ALL SELECT 'manifest', image_digest, 'workshop ' || user_id FROM workshop_grants WHERE expires_at >= ?1
  UNION ALL SELECT 'blob', spec_digest, 'workshop ' || user_id FROM workshop_grants WHERE expires_at >= ?1),
-- D1 allows five terms per compound SELECT, hence the five parts.
roots(kind, digest, source) AS (
  SELECT * FROM revision_roots UNION ALL SELECT * FROM activity_roots
  UNION ALL SELECT * FROM desired_roots UNION ALL SELECT * FROM pin_roots
  UNION ALL SELECT * FROM arm64_roots)`;

const FAULTS_SQL = `${ROOTS_SQL}
SELECT code, source, digest FROM (
  SELECT 'malformed_root' AS code, source, CAST(digest AS TEXT) AS digest FROM roots
   WHERE digest IS NOT NULL AND NOT ${validDigest("digest")}
  UNION ALL SELECT 'manifest_row_missing', source, digest FROM roots root
   WHERE kind = 'manifest' AND ${validDigest("digest")}
     AND NOT EXISTS (SELECT 1 FROM registry_manifests manifest WHERE manifest.digest = root.digest)
  UNION ALL SELECT 'index_rows_missing', source, digest FROM roots root
   WHERE kind = 'manifest' AND ${validDigest("digest")}
     AND EXISTS (SELECT 1 FROM registry_manifests manifest WHERE manifest.digest = root.digest)
     AND NOT EXISTS (SELECT 1 FROM registry_manifest_blobs blob WHERE blob.manifest_digest = root.digest))
LIMIT ${FAULT_SAMPLE}`;

const MANIFESTS_CTE = `manifests AS (SELECT DISTINCT digest FROM roots WHERE kind = 'manifest' AND ${validDigest("digest")}),
machine_manifests AS (SELECT digest FROM manifests WHERE NOT EXISTS (SELECT 1 FROM registry_manifests kino
  WHERE kino.digest = manifests.digest AND kino.artifact_type = '${KINO_ARTIFACT_TYPE}'))`;

/** Marked digests in (?3, ?4], at most ?5 of them; `machine` when one is part of a machine image. */
const MARKED_SQL = `${ROOTS_SQL}, ${MANIFESTS_CTE},
marked(digest) AS (
  SELECT digest FROM roots WHERE ${validDigest("digest")}
  UNION SELECT blob.blob_digest FROM manifests JOIN registry_manifest_blobs blob ON blob.manifest_digest = manifests.digest),
machine_marked(digest) AS (
  SELECT digest FROM machine_manifests
  UNION SELECT blob.blob_digest FROM machine_manifests JOIN registry_manifest_blobs blob ON blob.manifest_digest = machine_manifests.digest)
SELECT digest, digest IN (SELECT digest FROM machine_marked) AS machine FROM marked
 WHERE digest > ?3 AND digest <= ?4 ORDER BY digest LIMIT ?5`;

/**
 * Heliopolis's root set: every machine manifest D1 has a row of, a superset of
 * the machine manifest roots (each has a row, or the mark faults). A row
 * means the image is there, for every reader, and rows of what no root names
 * go only over several passes, re-checked as they go; so Heliopolis keeps
 * whatever has a row, and the next set drops what this pass removed.
 * Heliopolis closes the set over references itself.
 */
const MACHINE_ROOTS_SQL = `SELECT digest FROM registry_manifests
  WHERE artifact_type IS NOT '${KINO_ARTIFACT_TYPE}' ORDER BY digest`;

/**
 * The first ?3 manifests no root names. A young manifest is a root, so each
 * is older than the age guard. NULL digests (a building revision's image, a
 * queued build's) are left out of the root list: with one in it `NOT IN`
 * would hold for no manifest.
 */
const UNROOTED_MANIFESTS = `SELECT manifest.digest FROM registry_manifests manifest
   WHERE manifest.digest NOT IN (SELECT digest FROM roots WHERE kind = 'manifest' AND digest IS NOT NULL)
   ORDER BY manifest.digest LIMIT ?3`;

/** Revisions nothing keeps, created before ?1. */
const UNKEPT_REVISIONS_SQL = `SELECT revision.rowid FROM scenario_revisions revision
   WHERE revision.created_at <= ?1
     AND NOT EXISTS (SELECT 1 FROM kept_revisions kept
       WHERE kept.scenario_id = revision.scenario_id AND kept.rev = revision.rev)`;

interface ListedObject {
  key: string;
  hex: string | null;
  size: number;
  uploadedMs: number;
}

interface Plan {
  candidates: ListedObject[];
  /** The window's last key's hex, null when the listing reached its end. */
  windowEnd: string | null;
}

export async function runOciSweep(
  env: OciSweepEnv,
  input: OciSweepInput,
  options: OciSweepOptions = {},
): Promise<OciSweepReport> {
  const settings = { ...DEFAULTS, ...options };
  settings.listPageLimit = Math.min(Math.max(1, settings.listPageLimit), 1000);
  settings.batchSize = Math.min(Math.max(1, settings.batchSize), 500);
  // With none a batch, no batch could ever be the last one.
  settings.manifestBatch = Math.max(1, settings.manifestBatch);
  settings.manifestBatches = Math.max(1, settings.manifestBatches);
  const report = emptyReport(input.mode);

  if (input.mode !== "delete") {
    // Report-only takes no lease and writes nothing.
    try {
      const planned = await plan(env, input, settings, report);
      if (planned) await countUnrootedManifests(env, input, report);
      report.revisionCandidates = await countUnkeptRevisions(env, input.nowMs, settings.revisionLimit);
    } catch (error) {
      report.faults.push({ code: "d1_read_failed", detail: describe(error) });
    }
    report.error = describeFaults(report.faults);
    return report;
  }

  const admission = { DB: env.DB };
  let acquired: Awaited<ReturnType<typeof acquireRegistrySweep>>;
  try {
    acquired = await acquireRegistrySweep(admission, { owner: OCI_SWEEP_OWNER, leaseMs: settings.leaseMs });
  } catch (error) {
    report.error = describe(error);
    report.resumeRequired = true;
    return report;
  }
  if (!acquired.ok) {
    report.error = "registry admission is busy";
    report.resumeRequired = true;
    return report;
  }
  const sweepToken = acquired.lease.sweepToken;
  try {
    const state = await readRegistryAdmissionState(admission);
    if (state.enforcement !== "enforce") {
      report.error = "registry admission enforcement is " + state.enforcement;
    } else if (!acquired.lease.deleteAllowed) {
      report.error = acquired.lease.blockedReason ?? "registry admission did not allow deletion";
    }
    if (report.error) {
      report.resumeRequired = true;
      await finishSweep(admission, settings.finishRetryMs, { sweepToken, outcome: "failed", error: report.error });
      return report;
    }

    let planned: Plan | null = null;
    try {
      planned = await plan(env, input, settings, report);
    } catch (error) {
      report.faults.push({ code: "d1_read_failed", detail: describe(error) });
    }
    if (!planned || report.faults.length) {
      report.error = "the mark stopped the sweep: " + describeFaults(report.faults);
      report.resumeRequired = true;
      await finishSweep(admission, settings.finishRetryMs, { sweepToken, outcome: "failed", error: report.error });
      return report;
    }

    if (heliopolisEnabled(env)) {
      // Before any row goes, so a pass that cannot write it changes nothing.
      const { results } = await env.DB.prepare(MACHINE_ROOTS_SQL).all<{ digest: string }>();
      await heliopolisWriteRoots(env, results.map((row) => row.digest));
      report.heliopolisRoots = results.length;
    }

    const rowsLeft = await removeUnrootedManifests(env, input, sweepToken, settings, report);
    if (typeof rowsLeft === "string") report.error = rowsLeft;
    if (rowsLeft !== false) {
      // No object goes while a manifest row may outlive its blobs. The window
      // is not done: the next pass lists it again.
      report.nextStartAfter = report.startAfter;
      report.resumeRequired = true;
      await recordRegistryGcProgress(admission, {
        sweepToken,
        detail: { start_after: report.startAfter, next_start_after: report.nextStartAfter, removed_manifests: report.removedManifests },
      });
      await finishSweep(admission, settings.finishRetryMs, {
        sweepToken,
        outcome: report.error ? "failed" : "completed",
        error: report.error,
      });
      return report;
    }

    const selected = planned.candidates.slice(0, settings.maxDeletes);
    const capped = selected.length < planned.candidates.length;
    for (let start = 0; start < selected.length && !report.error; start += settings.batchSize) {
      const batch = selected.slice(start, start + settings.batchSize);
      report.error = await deleteBatch(env, sweepToken, settings.leaseMs, batch);
      if (report.error) break;
      report.deletedObjects += batch.length;
      report.deletedBytes += batch.reduce((total, object) => total + object.size, 0);
      await recordRegistryGcProgress(admission, {
        sweepToken,
        counters: { scannedObjects: report.listedObjects, deletedObjects: report.deletedObjects, bytesReclaimed: report.deletedBytes },
      });
    }

    if (!report.error) {
      report.deletedRevisions = await deleteUnkeptRevisions(env, input.nowMs, settings.revisionLimit);
      // A capped pass resumes after its last delete, so nothing it left is skipped.
      report.nextStartAfter = capped ? selected.at(-1)!.hex : planned.windowEnd;
      report.resumeRequired = report.nextStartAfter !== null || report.deletedRevisions === settings.revisionLimit;
      report.completed = !report.resumeRequired;
    } else {
      report.nextStartAfter = report.startAfter;
      report.resumeRequired = true;
    }
    // Only a completed outcome moves the cursor; a failed pass repeats its window.
    await recordRegistryGcProgress(admission, {
      sweepToken,
      counters: { scannedObjects: report.listedObjects, deletedObjects: report.deletedObjects, bytesReclaimed: report.deletedBytes },
      detail: { start_after: report.startAfter, next_start_after: report.nextStartAfter, deleted_revisions: report.deletedRevisions },
    });
    await finishSweep(admission, settings.finishRetryMs, {
      sweepToken,
      outcome: report.error ? "failed" : "completed",
      error: report.error,
    });
    return report;
  } catch (error) {
    report.error = describe(error);
    report.resumeRequired = true;
    report.completed = false;
    await finishSweep(admission, settings.finishRetryMs, { sweepToken, outcome: "failed", error: report.error });
    return report;
  }
}

/**
 * Releases the lease. A gate left held refuses every push until an operator
 * resolves it, so a D1 error here is tried again: on 2026-12-01 one pass lost
 * both its manifest batch and its release to D1 within a second.
 */
async function finishSweep(
  admission: Parameters<typeof finishRegistrySweep>[0],
  retryMs: number,
  input: Parameters<typeof finishRegistrySweep>[1],
): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await finishRegistrySweep(admission, input);
      return;
    } catch (error) {
      if (attempt >= FINISH_TRIES) throw error;
      await new Promise((resolve) => setTimeout(resolve, attempt * retryMs));
    }
  }
}

/**
 * Lists one window, marks it and picks the candidates. Faults land in
 * `report.faults`; a null plan or any fault means nothing may be deleted.
 */
async function plan(
  env: OciSweepEnv,
  input: OciSweepInput,
  settings: Required<OciSweepOptions>,
  report: OciSweepReport,
): Promise<Plan | null> {
  const pins = readKinoPins(input.kinoPinsJson);
  if ("fault" in pins) {
    report.faults.push(pins.fault);
    return null;
  }
  const cutoff = input.nowMs - OCI_SWEEP_AGE_GUARD_MS;
  const pinsJson = JSON.stringify(pins.digests);

  const faults = await env.DB.prepare(FAULTS_SQL).bind(cutoff, pinsJson)
    .all<{ code: string; source: string; digest: string }>();
  for (const row of faults.results) {
    report.faults.push({ code: row.code, detail: `${row.source}: ${row.digest}` });
  }
  if (report.faults.length) return null;

  if (input.mode !== "delete" && input.startAfter !== undefined) {
    if (input.startAfter !== "" && !HEX_RE.test(input.startAfter)) {
      report.faults.push({ code: "invalid_start_after", detail: "a plan starts after 64 lowercase hex or from the start" });
      return null;
    }
    report.startAfter = input.startAfter || null;
  } else {
    report.startAfter = await readCursor(env);
  }
  const listing = await listWindow(env.VM_IMAGE_REGISTRY_BUCKET, report.startAfter, settings);
  if (listing.truncated) {
    report.faults.push({ code: "listing_truncated", detail: "the bucket listing stopped before its last page" });
    return null;
  }
  const objects = listing.objects;
  report.listedObjects = objects.length;
  report.listedBytes = objects.reduce((total, object) => total + object.size, 0);
  report.unrecognizedObjects = objects.filter((object) => object.hex === null).length;
  const lastHex = objects.findLast((object) => object.hex !== null)?.hex ?? report.startAfter ?? "";
  const windowEnd = listing.complete ? null : lastHex;

  const listed = new Set(objects.flatMap((object) => (object.hex ? [`sha256:${object.hex}`] : [])));
  const heliopolis = heliopolisEnabled(env);
  // One more than listed shows a missing object. With Heliopolis on, marked
  // machine objects R2 lacks may outnumber the listing, and a cut-off mark
  // would leave listed objects unmarked, so there is no limit (-1).
  const marked = await env.DB.prepare(MARKED_SQL)
    .bind(cutoff, pinsJson, `sha256:${report.startAfter ?? ""}`, windowEnd === null ? "sha256:g" : `sha256:${windowEnd}`, heliopolis ? -1 : listed.size + 1)
    .all<{ digest: string; machine: number }>();
  const markedSet = new Set(marked.results.map((row) => row.digest));
  const missing = marked.results
    .filter((row) => !listed.has(row.digest) && !(heliopolis && row.machine))
    .map((row) => row.digest);
  for (const digest of missing.slice(0, FAULT_SAMPLE)) {
    report.faults.push({ code: "referenced_object_missing", detail: digest });
  }
  if (missing.length) return null;

  report.markedObjects = markedSet.size;
  const candidates: ListedObject[] = [];
  for (const object of objects) {
    if (object.hex === null || markedSet.has(`sha256:${object.hex}`)) continue;
    if (object.uploadedMs > cutoff) {
      report.youngObjects += 1;
      continue;
    }
    candidates.push(object);
  }
  report.candidateObjects = candidates.length;
  report.candidateBytes = candidates.reduce((total, object) => total + object.size, 0);
  report.candidateSample = candidates.slice(0, KEY_SAMPLE).map((object) => object.key);
  report.nextStartAfter = windowEnd;
  report.resumeRequired = windowEnd !== null;
  return { candidates, windowEnd };
}

/** One bounded key window under `oci/sha256/`, after `startAfter`. */
async function listWindow(
  bucket: R2Bucket,
  startAfter: string | null,
  settings: Required<OciSweepOptions>,
): Promise<{ objects: ListedObject[]; complete: boolean; truncated: boolean }> {
  const objects: ListedObject[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < settings.listPages; page += 1) {
    const result = await bucket.list({
      prefix: OCI_PREFIX,
      limit: settings.listPageLimit,
      ...(cursor ? { cursor } : startAfter ? { startAfter: OCI_PREFIX + startAfter } : {}),
    });
    for (const object of result.objects) {
      // The prefix bounds the listing; a key outside it is never a candidate.
      if (!object.key.startsWith(OCI_PREFIX)) continue;
      const hex = object.key.slice(OCI_PREFIX.length);
      objects.push({ key: object.key, hex: HEX_RE.test(hex) ? hex : null, size: object.size, uploadedMs: object.uploaded.getTime() });
    }
    if (!result.truncated) return { objects, complete: true, truncated: false };
    if (!result.cursor) return { objects, complete: false, truncated: true };
    cursor = result.cursor;
  }
  return { objects, complete: false, truncated: false };
}

/** Deletes one batch under the lease; the refusal code, or null. */
async function deleteBatch(
  env: OciSweepEnv,
  sweepToken: string,
  leaseMs: number,
  batch: ListedObject[],
): Promise<string | null> {
  const admission = { DB: env.DB };
  const heartbeat = await heartbeatRegistrySweep(admission, { sweepToken, leaseMs });
  if (!heartbeat.ok) return "registry_sweep_superseded";
  if (!heartbeat.deleteAllowed) return heartbeat.blockedReason ?? "registry_admission_blocked";
  const keys = batch.map((object) => object.key);
  const allowed = await assertRegistrySweepDeletable(admission, { sweepToken, objectKeys: keys });
  if (!allowed.ok) return allowed.code;
  // Index rows go first: an object whose delete then fails is unindexed and
  // unmarked, so the next pass deletes it.
  const digests = JSON.stringify(batch.map((object) => `sha256:${object.hex}`));
  await env.DB.batch([
    env.DB.prepare("DELETE FROM scope_machine_images WHERE image_digest IN (SELECT value FROM json_each(?1))").bind(digests),
    env.DB.prepare("DELETE FROM registry_manifest_blobs WHERE manifest_digest IN (SELECT value FROM json_each(?1))").bind(digests),
    env.DB.prepare("DELETE FROM registry_manifests WHERE digest IN (SELECT value FROM json_each(?1))").bind(digests),
  ]);
  await env.VM_IMAGE_REGISTRY_BUCKET.delete(keys);
  return null;
}

/** What the first delete pass would remove rows of; for a report-only pass. */
async function countUnrootedManifests(env: OciSweepEnv, input: OciSweepInput, report: OciSweepReport): Promise<void> {
  const pins = readKinoPins(input.kinoPinsJson);
  if ("fault" in pins) return;
  const { results } = await env.DB.prepare(`${ROOTS_SQL} ${UNROOTED_MANIFESTS}`)
    .bind(input.nowMs - OCI_SWEEP_AGE_GUARD_MS, JSON.stringify(pins.digests), UNROOTED_COUNT_LIMIT)
    .all<{ digest: string }>();
  report.unrootedManifests = results.length;
  report.unrootedManifestSample = results.slice(0, KEY_SAMPLE).map((row) => row.digest);
}

/**
 * Removes the rows of the manifests no root names, a batch at a time, each
 * under the gate like a delete batch. False once none is left; true when the
 * pass's budget ran out first; a refusal code when the gate stopped it.
 *
 * Each batch is one transaction that picks its manifests itself, from the
 * roots as they are then. A finished build that recorded one of them fails
 * and loses the digest, so a publish that needs its key again builds it
 * again instead of settling on an image that is gone; `updated_at` stays, or
 * the build would count as recent activity.
 */
async function removeUnrootedManifests(
  env: OciSweepEnv,
  input: OciSweepInput,
  sweepToken: string,
  settings: Required<OciSweepOptions>,
  report: OciSweepReport,
): Promise<boolean | string> {
  const pins = readKinoPins(input.kinoPinsJson);
  if ("fault" in pins) return "the Kino pins cannot be read";
  const admission = { DB: env.DB };
  const binds = [input.nowMs - OCI_SWEEP_AGE_GUARD_MS, JSON.stringify(pins.digests), settings.manifestBatch] as const;
  const unrooted = `(${UNROOTED_MANIFESTS})`;
  for (let batch = 0; batch < settings.manifestBatches; batch += 1) {
    const heartbeat = await heartbeatRegistrySweep(admission, { sweepToken, leaseMs: settings.leaseMs });
    if (!heartbeat.ok) return "registry_sweep_superseded";
    if (!heartbeat.deleteAllowed) return heartbeat.blockedReason ?? "registry_admission_blocked";
    const allowed = await assertRegistrySweepDeletable(admission, { sweepToken, objectKeys: [] });
    if (!allowed.ok) return allowed.code;
    const results = await env.DB.batch([
      env.DB.prepare(
        `${ROOTS_SQL} UPDATE machine_builds SET state = 'failed', error = 'its image was collected', image_digest = NULL
          WHERE state = 'succeeded' AND image_digest IN ${unrooted}`,
      ).bind(...binds),
      env.DB.prepare(
        `${ROOTS_SQL} UPDATE machine_builds SET arm64_state = NULL, arm64_image_digest = NULL
          WHERE arm64_image_digest IN ${unrooted}`,
      ).bind(...binds),
      env.DB.prepare(`${ROOTS_SQL} DELETE FROM scope_machine_images WHERE image_digest IN ${unrooted}`).bind(...binds),
      env.DB.prepare(`${ROOTS_SQL} DELETE FROM registry_manifest_blobs WHERE manifest_digest IN ${unrooted}`).bind(...binds),
      env.DB.prepare(`${ROOTS_SQL} DELETE FROM registry_manifests WHERE digest IN ${unrooted} RETURNING digest`).bind(...binds),
    ]);
    const removed = results.at(-1)?.results.length ?? 0;
    report.removedManifests += removed;
    if (removed < settings.manifestBatch) return false;
  }
  return true;
}

async function countUnkeptRevisions(env: OciSweepEnv, nowMs: number, limit: number): Promise<number> {
  const row = await env.DB.prepare(`WITH ${KEPT_REVISIONS_CTE} SELECT COUNT(*) AS count FROM (${UNKEPT_REVISIONS_SQL} LIMIT ?2)`)
    .bind(nowMs - OCI_SWEEP_AGE_GUARD_MS, limit).first<{ count: number }>();
  return row?.count ?? 0;
}

/** One statement, so a revision a pointer moves to in the meantime is never removed. */
async function deleteUnkeptRevisions(env: OciSweepEnv, nowMs: number, limit: number): Promise<number> {
  const { results } = await env.DB.prepare(
    `WITH ${KEPT_REVISIONS_CTE} DELETE FROM scenario_revisions WHERE rowid IN (${UNKEPT_REVISIONS_SQL} LIMIT ?2) RETURNING rev`,
  ).bind(nowMs - OCI_SWEEP_AGE_GUARD_MS, limit).all();
  return results.length;
}

/** The cursor the last completed pass left. */
async function readCursor(env: OciSweepEnv): Promise<string | null> {
  const row = await env.DB.prepare(
    `SELECT json_extract(detail_json, '$.next_start_after') AS next FROM image_registry_gc_runs
      WHERE owner = ?1 AND state = 'completed' ORDER BY started_at DESC LIMIT 1`,
  ).bind(OCI_SWEEP_OWNER).first<{ next: unknown }>();
  return typeof row?.next === "string" && HEX_RE.test(row.next) ? row.next : null;
}

/** Every pinned Kino digest, or a fault when the pins cannot be trusted. */
export function readKinoPins(json: string | null): { digests: string[] } | { fault: OciSweepFault } {
  if (json === null) {
    return { fault: { code: "kino_pins_unavailable", detail: "the control plane did not report its Kino pins" } };
  }
  if (!json.trim()) return { digests: [] };
  const invalid = { fault: { code: "kino_pins_invalid", detail: "KINO_PINS_JSON is not a pin set" } };
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return invalid;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return invalid;
  const digests: string[] = [];
  // A contract's entry is its amd64 pair; the arm64 pair is nested in it.
  const pair = (entry: unknown): boolean => {
    if (typeof entry !== "object" || entry === null) return false;
    const { current, previous = null } = entry as { current?: unknown; previous?: unknown };
    if (typeof current !== "string" || !DIGEST_RE.test(current)) return false;
    if (previous !== null && (typeof previous !== "string" || !DIGEST_RE.test(previous))) return false;
    digests.push(current, ...(previous === null ? [] : [previous]));
    return true;
  };
  for (const entry of Object.values(parsed)) {
    if (!pair(entry)) return invalid;
    const arm64 = (entry as { arm64?: unknown }).arm64;
    if (arm64 !== undefined && !pair(arm64)) return invalid;
  }
  return { digests };
}

function emptyReport(mode: OciSweepReport["mode"]): OciSweepReport {
  return {
    mode, completed: false, resumeRequired: false, faults: [], startAfter: null, nextStartAfter: null,
    listedObjects: 0, listedBytes: 0, unrecognizedObjects: 0, markedObjects: 0, youngObjects: 0,
    unrootedManifests: 0, unrootedManifestSample: [], heliopolisRoots: null, removedManifests: 0,
    candidateObjects: 0, candidateBytes: 0, candidateSample: [], deletedObjects: 0, deletedBytes: 0,
    revisionCandidates: 0, deletedRevisions: 0, error: null,
  };
}

function describeFaults(faults: OciSweepFault[]): string | null {
  return faults.length ? faults.slice(0, 5).map((fault) => `${fault.code}: ${fault.detail}`).join(" | ") : null;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
