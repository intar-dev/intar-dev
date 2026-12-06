import {
  DISK_CHUNK_MEDIA_TYPE,
  GUEST_CONTRACT,
  IMAGE_FORMAT,
  INITRD_MEDIA_TYPE,
  KERNEL_MEDIA_TYPE,
  KINO_ARTIFACT_TYPE,
  MACHINE_ARTIFACT_TYPE,
  MACHINE_CONFIG_MEDIA_TYPE,
} from "@/generated/constants";
import validateManifest from "@/generated/contracts/oci-manifest-v1.validate";
import validateMachineConfig from "@/generated/contracts/oci-machine-config-v1.validate";
import validateKinoConfig from "@/generated/contracts/oci-kino-config-v1.validate";
import { imageKeptSql, KEPT_REVISIONS_CTE, keptBuildKeysCte } from "@/lib/kept-revisions";
import {
  liveWriterSql,
  readRegistryAuth,
  type RegistryOperationLease,
} from "@/lib/image-registry-admission";
import {
  chargePipelineSession,
  PIPELINE_IMAGE_MAX_BYTES,
  pipelineScopeLimits,
  refundPipelineSession,
} from "@/lib/pipeline-upload-sessions";
import { isRecord, jsonResponse, sha256Hex } from "./shared";
import { heliopolisEnabled, heliopolisPushManifest, heliopolisRead } from "./heliopolis";

/**
 * The push side of the OCI registry: blobs and manifests under one
 * content-addressed prefix, `oci/sha256/<hex>`, and the result of a machine
 * build. Builders push machine images; the publish token pushes Kino
 * artifacts. A pipeline (#441) stores blobs within its session's byte
 * budget, pushes the machine manifests of its own bundle's build keys, and
 * records each as its scope's image of that key.
 * The router admits every write as a registry writer.
 *
 * With Heliopolis on (`HELIOPOLIS_URL`), machine images are pushed there
 * instead; Kino artifacts stay here. A client then registers each manifest it pushed with the
 * same manifest PUT: it is checked as before and indexed, and the Worker
 * pushes it to Heliopolis again in place of the R2 blob checks and put. Every
 * read of a machine image below tries Heliopolis first, so recording a
 * result works unchanged.
 */

export const OCI_PREFIX = "oci/sha256/";
export const OCI_MANIFEST_MEDIA_TYPE = "application/vnd.oci.image.manifest.v1+json";
export const KINO_CONFIG_MEDIA_TYPE = "application/vnd.intar.kino.config.v1+json";
const KINO_BINARY_MEDIA_TYPE = "application/octet-stream";
/**
 * A kernel is about 11 MB, a chunk at most 8 MiB and a Talos initramfs about
 * 92 MB; a Worker body is capped at 100 MB. The body streams to R2, so its
 * size costs no memory here.
 */
export const MAX_BLOB_BYTES = 95 * 1024 * 1024;
export const MAX_MANIFEST_BYTES = 4 * 1024 * 1024;
const MAX_RESULT_BYTES = 4096;
/** Two binds per row and a pipeline's two for its lease: D1's 100 per statement. */
const INDEX_ROWS_PER_STATEMENT = 49;
const HEAD_BATCH = 50;
const MAX_ATTEMPT = 0xffff_ffff;

export const DIGEST_RE = /^sha256:[a-f0-9]{64}$/;
export const HEX_RE = /^[a-f0-9]{64}$/;

const MACHINE_LAYER_MEDIA_TYPES = new Set([
  KERNEL_MEDIA_TYPE,
  INITRD_MEDIA_TYPE,
  DISK_CHUNK_MEDIA_TYPE,
]);

export function ociObjectKey(digest: string): string {
  return OCI_PREFIX + digest.slice("sha256:".length);
}

/** A build's id on the push routes is its build key's hex. */
export function machineBuildKey(buildId: string): string | null {
  return HEX_RE.test(buildId) ? `sha256:${buildId}` : null;
}

export async function handleBlobHead(
  request: Request,
  env: Cloudflare.Env,
  hex: string,
): Promise<Response> {
  const auth = await readRegistryAuth(request, env);
  if (!auth.ok) return auth.response;
  // The publish token pushes Kino artifacts, which stay here.
  if (heliopolisEnabled(env) && auth.owner.kind !== "publish_token") return blobsMoved();
  const object = await env.VM_IMAGE_REGISTRY_BUCKET.head(OCI_PREFIX + hex);
  return new Response(null, {
    status: object ? 200 : 404,
    headers: object ? { "docker-content-digest": `sha256:${hex}` } : {},
  });
}

/**
 * Stores one blob. R2 checks the SHA-256 before the object becomes visible,
 * and the body is hashed here too, so a mismatch is told apart from a
 * storage failure.
 */
export async function handleBlobPut(
  request: Request,
  env: Cloudflare.Env,
  hex: string,
): Promise<Response> {
  if (request.method !== "PUT") return methodNotAllowed("HEAD, PUT");
  const auth = await readRegistryAuth(request, env);
  if (!auth.ok) return auth.response;
  if (heliopolisEnabled(env) && auth.owner.kind !== "publish_token") {
    await request.body?.cancel();
    return blobsMoved();
  }
  const length = declaredLength(request, MAX_BLOB_BYTES);
  if (length instanceof Response) return length;

  const bucket = env.VM_IMAGE_REGISTRY_BUCKET;
  const key = OCI_PREFIX + hex;
  if (await bucket.head(key)) {
    await request.body?.cancel();
    return stored(hex);
  }
  // A pipeline pays for what it stores, and only for that: a blob that is
  // already there costs nothing, and one that fails gives its bytes back.
  const payer = auth.owner.kind === "pipeline" ? auth.owner.id : null;
  if (payer && !(await chargePipelineSession(env, payer, length))) {
    await request.body?.cancel();
    return jsonResponse(
      { error: "this upload session has stored all the bytes it may", code: "pipeline_session_bytes" },
      413,
    );
  }
  // The DOM typing of `crypto` hides the Workers DigestStream.
  const hasher = new (crypto as unknown as { DigestStream: typeof DigestStream }).DigestStream("SHA-256");
  const sized = new FixedLengthStream(length);
  const copied = copyAndHash(request.body, hasher, sized.writable);
  try {
    await bucket.put(key, sized.readable, { sha256: hex });
  } catch (error) {
    if (payer) await refundPipelineSession(env, payer, length).catch(() => undefined);
    const actual = await copied;
    if (actual !== null && actual !== hex) {
      return jsonResponse({ error: "the blob does not hash to its digest", code: "digest_mismatch" }, 409);
    }
    throw error;
  }
  await copied;
  return stored(hex);
}

/** Copies `body` into `out`, hashing it on the way; the hex digest, or null on a failure. */
async function copyAndHash(
  body: ReadableStream<Uint8Array> | null,
  hasher: DigestStream,
  out: WritableStream<Uint8Array>,
): Promise<string | null> {
  const hash = hasher.getWriter();
  const writer = out.getWriter();
  try {
    if (body) {
      const reader = body.getReader();
      for (let part = await reader.read(); !part.done; part = await reader.read()) {
        await hash.write(part.value);
        await writer.write(part.value);
      }
    }
    await hash.close();
    await writer.close();
    return hexOf(await hasher.digest);
  } catch (error) {
    await writer.abort(error).catch(() => undefined);
    return null;
  }
}

/**
 * Stores one manifest after checking it as the agent will read it: schema,
 * media types, every blob present with its stated size, and a config of the
 * current guest contract. The D1 index is written last, so a failure leaves
 * nothing a reader can reach.
 */
export async function handleManifestPut(
  request: Request,
  env: Cloudflare.Env,
  hex: string,
  lease?: RegistryOperationLease,
): Promise<Response> {
  if (request.method !== "PUT") return methodNotAllowed("PUT");
  const auth = await readRegistryAuth(request, env);
  if (!auth.ok) return auth.response;
  const contentType = request.headers.get("content-type")?.split(";")[0]?.trim();
  if (contentType !== OCI_MANIFEST_MEDIA_TYPE) {
    return jsonResponse({ error: `the manifest must be ${OCI_MANIFEST_MEDIA_TYPE}` }, 415);
  }
  const length = declaredLength(request, MAX_MANIFEST_BYTES);
  if (length instanceof Response) return length;
  const bytes = await request.arrayBuffer();
  if (bytes.byteLength !== length) return invalid("the manifest is not its declared length");
  if ((await sha256Hex(bytes)) !== hex) {
    return jsonResponse({ error: "the manifest does not hash to its digest", code: "digest_mismatch" }, 409);
  }
  const manifest = parseJson(bytes);
  if (!validateManifest(manifest)) return invalid("the manifest is not an OCI manifest this registry stores");
  if (manifest.mediaType !== OCI_MANIFEST_MEDIA_TYPE) return invalid("unsupported manifest media type");

  const machine = manifest.artifactType === MACHINE_ARTIFACT_TYPE;
  if (!machine && manifest.artifactType !== KINO_ARTIFACT_TYPE) {
    return invalid("unsupported artifact type");
  }
  const pipeline = auth.owner.kind === "pipeline" ? auth.owner.id : null;
  if (machine ? auth.owner.kind === "publish_token" : auth.owner.kind !== "publish_token") {
    return jsonResponse({
      error: `${machine ? "a builder or a pipeline" : "the publish token"} pushes this artifact`,
    }, 403);
  }
  const mediaTypesAllowed = machine
    ? manifest.config.mediaType === MACHINE_CONFIG_MEDIA_TYPE &&
      manifest.layers.every((layer) => MACHINE_LAYER_MEDIA_TYPES.has(layer.mediaType))
    : manifest.config.mediaType === KINO_CONFIG_MEDIA_TYPE &&
      manifest.layers.length === 1 &&
      manifest.layers[0]!.mediaType === KINO_BINARY_MEDIA_TYPE;
  if (!mediaTypesAllowed) return invalid("unsupported config or layer media type");
  if (manifest.config.size > MAX_MANIFEST_BYTES) return invalid("the config is over the size limit");

  const sizes = new Map<string, number>();
  for (const descriptor of [manifest.config, ...manifest.layers]) {
    const known = sizes.get(descriptor.digest);
    if (known !== undefined && known !== descriptor.size) {
      return invalid("one digest is named with two sizes");
    }
    sizes.set(descriptor.digest, descriptor.size);
  }
  if (pipeline && imageBytes(sizes) > PIPELINE_IMAGE_MAX_BYTES) {
    return jsonResponse({ error: "the image is over the size a pipeline may push", code: "image_too_large" }, 413);
  }
  const blobs = [...sizes.keys()];
  const bucket = env.VM_IMAGE_REGISTRY_BUCKET;
  const repository = machine ? "machines" : "kino";
  const heliopolis = machine && heliopolisEnabled(env);
  for (let start = 0; !heliopolis && start < blobs.length; start += HEAD_BATCH) {
    const batch = blobs.slice(start, start + HEAD_BATCH);
    const objects = await Promise.all(batch.map((digest) => bucket.head(ociObjectKey(digest))));
    const wrong = batch.findIndex((digest, index) => objects[index]?.size !== sizes.get(digest));
    if (wrong >= 0) {
      return jsonResponse({
        error: `blob ${batch[wrong]} is not stored with the size the manifest names`,
        code: "blob_unknown",
      }, 409);
    }
  }

  const config = await readJsonObject(env, manifest.config.digest, "blobs", repository);
  if (machine ? !validateMachineConfig(config) : !validateKinoConfig(config)) {
    return invalid("the config is not one this registry stores");
  }
  const { guest_contract: guestContract } = config as { guest_contract: number };
  if (guestContract !== GUEST_CONTRACT) {
    return jsonResponse({ error: `guest contract ${guestContract} is not ${GUEST_CONTRACT}`, code: "guest_contract" }, 409);
  }
  if (machine && (config as { image_format: string }).image_format !== IMAGE_FORMAT) {
    return jsonResponse({ error: `the image format is not ${IMAGE_FORMAT}`, code: "image_format" }, 409);
  }
  // Every image of this format says which machines it boots on.
  if (machine && (config as { architecture?: string }).architecture === undefined) {
    return jsonResponse({ error: "the image config names no architecture", code: "architecture" }, 409);
  }
  if (pipeline && !(await keyInSessionBundle(env, pipeline, (config as { build_key: string }).build_key))) {
    return notInBundle();
  }

  const digest = `sha256:${hex}`;
  // A pipeline's rows are written only while its lease holds: the blobs were
  // seen under it, and a sweep that started since may have deleted them.
  const now = Date.now();
  const fenced = pipeline !== null;
  const fence = (id: number) => (fenced ? ` WHERE ${liveWriterSql(`?${id}`, `?${id + 1}`)}` : "");
  const fenceBinds = fenced ? [lease?.operationId ?? "", now] : [];
  // The push to Heliopolis does what the blob checks do for R2, under its
  // GC lock, and its bytes were counted there against the pusher's budget.
  if (heliopolis && !(await heliopolisPushManifest(env, digest, bytes, OCI_MANIFEST_MEDIA_TYPE))) {
    return jsonResponse({
      error: "a blob of the manifest is not pushed to Heliopolis with the size it names", code: "blob_unknown",
    }, 409);
  }
  if (!heliopolis) {
    await bucket.put(OCI_PREFIX + hex, bytes, {
      sha256: hex,
      httpMetadata: { contentType: OCI_MANIFEST_MEDIA_TYPE },
    });
  }
  const statements = [
    env.DB.prepare(
      // A manifest stored long ago keeps its blobs only while it is young or
      // rooted. A pipeline that pushes it again has just seen every blob, so
      // the row is young again and they stay until its image is recorded.
      fenced
        ? `INSERT INTO registry_manifests (digest, media_type, artifact_type, size, created_at)
           SELECT ?1, ?2, ?3, ?4, ?5${fence(6)}
           ON CONFLICT(digest) DO UPDATE SET created_at = excluded.created_at`
        : `INSERT OR IGNORE INTO registry_manifests (digest, media_type, artifact_type, size, created_at)
           VALUES (?1, ?2, ?3, ?4, ?5)`,
    ).bind(digest, manifest.mediaType, manifest.artifactType, bytes.byteLength, now, ...fenceBinds),
  ];
  for (let start = 0; start < blobs.length; start += INDEX_ROWS_PER_STATEMENT) {
    const rows = blobs.slice(start, start + INDEX_ROWS_PER_STATEMENT);
    statements.push(
      env.DB.prepare(
        `INSERT OR IGNORE INTO registry_manifest_blobs (manifest_digest, blob_digest)
         SELECT * FROM (VALUES ${rows
           .map((_, index) => `(?${index * 2 + 1}, ?${index * 2 + 2})`)
           .join(", ")})${fence(rows.length * 2 + 1)}`,
      ).bind(...rows.flatMap((blob) => [digest, blob]), ...fenceBinds),
    );
  }
  if (fenced) statements.push(env.DB.prepare(`SELECT 1 AS live${fence(1)}`).bind(...fenceBinds));
  const results = await env.DB.batch(statements);
  if (fenced && !results.at(-1)?.results.length) return leaseRanOut();
  return stored(hex);
}

/**
 * Records the image of one attempt of a machine build. Only the builder the
 * attempt is assigned to may record it, only for an image built for the
 * build's key, and only once: a replay of the same digest is accepted, a
 * different one is refused.
 *
 * `?arch=arm64` records the job's arm64 image instead, after the amd64 one
 * and only when the attempt was asked for it. Each must be an image for
 * exactly that architecture.
 *
 * A refusal of a different image names the recorded one, and a GET answers
 * both recorded digests, to the same builder and attempt only: a builder that
 * restarted in the middle of a job carries on from what it already recorded.
 */
export async function handleBuildResult(
  request: Request,
  env: Cloudflare.Env,
  buildId: string,
  lease?: RegistryOperationLease,
): Promise<Response> {
  const read = request.method === "GET";
  if (!read && request.method !== "POST") return methodNotAllowed("GET, POST");
  const auth = await readRegistryAuth(request, env);
  if (!auth.ok) return auth.response;
  if (auth.owner.kind === "publish_token") {
    return jsonResponse({ error: "a builder or a pipeline records build results" }, 403);
  }
  const buildKey = machineBuildKey(buildId);
  const query = new URL(request.url).searchParams;
  const architecture = query.get("arch") ?? "amd64";
  if (architecture !== "amd64" && architecture !== "arm64") return invalid("a result is for amd64 or arm64");
  if (auth.owner.kind === "pipeline") {
    // A pipeline has no build row and no attempt, and nothing to read back.
    if (read) return methodNotAllowed("POST");
    if (!buildKey) return invalid("a result names a build id");
    const named = await readResultDigest(request);
    return named instanceof Response
      ? named
      : recordPipelineImage(env, {
          sessionId: auth.owner.id, operationId: lease?.operationId ?? "", buildKey, architecture, imageDigest: named,
        });
  }
  const attemptText = query.get("attempt") ?? "";
  const attempt = /^[1-9][0-9]{0,9}$/.test(attemptText) ? Number(attemptText) : 0;
  if (!buildKey || attempt < 1 || attempt > MAX_ATTEMPT) {
    return invalid("a result names a build id and an attempt");
  }
  let imageDigest = "";
  if (!read) {
    const named = await readResultDigest(request);
    if (named instanceof Response) return named;
    imageDigest = named;
  }

  const build = await env.DB.prepare(
    `SELECT host_id, attempt, state, image_digest, image_format, arm64_asked, arm64_state, arm64_image_digest
       FROM machine_builds WHERE build_key = ?1`,
  ).bind(buildKey).first<{
    host_id: string | null;
    attempt: number;
    state: string;
    image_digest: string | null;
    image_format: string;
    arm64_asked: number;
    arm64_state: string | null;
    arm64_image_digest: string | null;
  }>();
  if (!build) return jsonResponse({ error: "unknown build" }, 404);
  if (build.host_id !== auth.owner.id || build.attempt !== attempt) {
    return jsonResponse({ error: "this attempt is not the build's current one", code: "build_superseded" }, 409);
  }
  if (read) return jsonResponse({ image_digest: build.image_digest, arm64_image_digest: build.arm64_image_digest });
  const arm64 = architecture === "arm64";
  if (arm64 && (build.arm64_asked !== 1 || build.image_digest === null)) {
    return jsonResponse({ error: "this attempt has no arm64 image to record yet", code: "arm64_not_expected" }, 409);
  }
  const recorded = arm64 ? build.arm64_image_digest : build.image_digest;
  if (recorded !== null) {
    return recorded === imageDigest
      ? jsonResponse({ ok: true, image_digest: imageDigest })
      // The caller is the build's own host and attempt: it may know its image.
      : jsonResponse({
          error: "this attempt already recorded another image", code: "build_result_recorded", image_digest: recorded,
        }, 409);
  }

  const manifest = await env.DB.prepare(
    `SELECT 1 AS present FROM registry_manifests WHERE digest = ?1 AND artifact_type = ?2`,
  ).bind(imageDigest, MACHINE_ARTIFACT_TYPE).first();
  const config = manifest ? await readStoredConfig(env, imageDigest) : null;
  if (!config || !validateMachineConfig(config)) {
    return jsonResponse({ error: "the image is not a stored machine image", code: "image_unknown" }, 409);
  }
  if (config.build_key !== buildKey || config.image_format !== build.image_format) {
    return jsonResponse({ error: "the image was built for another build key", code: "build_key_mismatch" }, 409);
  }
  // Both images of a job carry the same key; only this tells them apart.
  if (config.architecture !== architecture) {
    return jsonResponse({ error: `the image is not an ${architecture} image`, code: "architecture_mismatch" }, 409);
  }

  const updated = await env.DB.prepare(
    arm64
      ? `UPDATE machine_builds SET arm64_image_digest = ?1, arm64_state = 'succeeded', arm64_error = NULL, updated_at = ?2
          WHERE build_key = ?3 AND host_id = ?4 AND attempt = ?5
            AND state IN ('assigned', 'building') AND arm64_state = 'building' AND arm64_image_digest IS NULL
          RETURNING build_key`
      : `UPDATE machine_builds SET image_digest = ?1, updated_at = ?2
          WHERE build_key = ?3 AND host_id = ?4 AND attempt = ?5
            AND state IN ('assigned', 'building') AND image_digest IS NULL
          RETURNING build_key`,
  ).bind(imageDigest, Date.now(), buildKey, auth.owner.id, attempt).first();
  if (!updated) {
    return jsonResponse({ error: "the build moved on before this result", code: "build_superseded" }, 409);
  }
  return jsonResponse({ ok: true, image_digest: imageDigest }, 201);
}

/** The digest a result's body names. */
async function readResultDigest(request: Request): Promise<string | Response> {
  const length = declaredLength(request, MAX_RESULT_BYTES);
  if (length instanceof Response) return length;
  const body = parseJson(await request.arrayBuffer());
  const named = isRecord(body) && Object.keys(body).length === 1 ? body.image_digest : null;
  return typeof named === "string" && DIGEST_RE.test(named)
    ? named
    : invalid("the result is {\"image_digest\":\"sha256:<hex>\"}");
}

/**
 * Records a pipeline's image as its scope's image of one build key and
 * architecture (#441). The key must be one of the session's own bundle, and
 * the first image recorded for it stays: a later one is answered with the
 * recorded digest, so two runs that baked the same key both succeed. A row
 * whose manifest is gone or whose format is no longer current is replaced.
 * Each architecture is recorded by itself.
 */
async function recordPipelineImage(
  env: Cloudflare.Env,
  input: {
    sessionId: string;
    operationId: string;
    buildKey: string;
    architecture: "amd64" | "arm64";
    imageDigest: string;
  },
): Promise<Response> {
  const { sessionId, buildKey, architecture, imageDigest } = input;
  const place = await keyInSessionBundle(env, sessionId, buildKey);
  if (place === null) return notInBundle();
  if (place.cluster) {
    return jsonResponse({
      error: "a cluster machine's image is recorded with its whole cluster", code: "cluster_machine",
    }, 409);
  }
  // An image that stands is the answer before anything is asked of the new
  // one: a second run of the key stores nothing and needs no room.
  const standing = await env.DB.prepare(
    `SELECT image.image_digest FROM scope_machine_images image
      WHERE image.scope_key = (SELECT scope_key FROM pipeline_upload_sessions WHERE id = ?1)
        AND image.build_key = ?2 AND image.architecture = ?3 AND image.image_format = ?4
        AND EXISTS (SELECT 1 FROM registry_manifests WHERE digest = image.image_digest)`,
  ).bind(sessionId, buildKey, architecture, IMAGE_FORMAT).first<string>("image_digest");
  if (standing) return jsonResponse({ ok: true, image_digest: standing, recorded: true });

  // Only a manifest pushed in this session: its blobs were all seen under a
  // writer's lease then, and its row is young, so the sweep keeps them until
  // the image recorded here is a root of its own. One that was stored before
  // may have lost blobs since.
  const stored_ = await env.DB.prepare(
    `SELECT 1 AS present FROM registry_manifests manifest
      WHERE manifest.digest = ?1 AND manifest.artifact_type = ?2 AND ${PUSHED_IN_SESSION}`,
  ).bind(imageDigest, MACHINE_ARTIFACT_TYPE, sessionId).first();
  const manifest = stored_ ? await readJsonObject(env, imageDigest, "manifests") : null;
  const config = validateManifest(manifest) ? await readJsonObject(env, manifest.config.digest, "blobs") : null;
  if (!validateManifest(manifest) || !validateMachineConfig(config)) {
    return jsonResponse({
      error: "the image is not a machine image this session pushed", code: "image_unknown",
    }, 409);
  }
  if (config.build_key !== buildKey || config.image_format !== IMAGE_FORMAT) {
    return jsonResponse({ error: "the image was built for another build key", code: "build_key_mismatch" }, 409);
  }
  if (config.architecture !== architecture) {
    return jsonResponse({ error: `the image is not an ${architecture} image`, code: "architecture_mismatch" }, 409);
  }
  const sizeBytes = imageBytes(
    new Map([manifest.config, ...manifest.layers].map((descriptor) => [descriptor.digest, descriptor.size])),
  );

  // Rows no kept revision names are left out: nothing reads them, and until
  // the sweep runs in enforce mode nothing removes them.
  // ponytail: read before the insert, so results recorded at once can pass it
  // together; put it into the insert if a scope ever gets near its quota.
  const used = await env.DB.prepare(
    `WITH ${KEPT_REVISIONS_CTE},
          ${keptBuildKeysCte("(SELECT scope_key FROM pipeline_upload_sessions WHERE id = ?1)")}
     SELECT session.scope_key AS scope_key,
            (SELECT COALESCE(SUM(image.size_bytes), 0) FROM scope_machine_images image
              WHERE image.scope_key = session.scope_key
                AND NOT (image.build_key = ?2 AND image.architecture = ?3)
                AND ${imageKeptSql("image")}) AS bytes
       FROM pipeline_upload_sessions session WHERE session.id = ?1`,
  ).bind(sessionId, buildKey, architecture).first<{ scope_key: string; bytes: number }>();
  // A session that is gone records nothing below, whatever it is allowed.
  if (used && used.bytes + sizeBytes > pipelineScopeLimits(used.scope_key).storageBytes) {
    return jsonResponse({
      error: "this source's images are over the storage it may use", code: "scope_storage_exceeded",
    }, 409);
  }

  const now = Date.now();
  const live = liveWriterSql("?1", "?2");
  const results = await env.DB.batch([
    env.DB.prepare(
      `DELETE FROM scope_machine_images
        WHERE scope_key = (SELECT scope_key FROM pipeline_upload_sessions WHERE id = ?3)
          AND build_key = ?4 AND architecture = ?5
          AND (image_format <> ?6 OR NOT EXISTS (
                SELECT 1 FROM registry_manifests WHERE digest = scope_machine_images.image_digest))
          AND ${live}`,
    ).bind(input.operationId, now, sessionId, buildKey, architecture, IMAGE_FORMAT),
    env.DB.prepare(
      `INSERT INTO scope_machine_images
         (scope_key, build_key, architecture, image_digest, image_format, size_bytes,
          github_repository_id, github_repository, sha, run_id, run_attempt,
          runner_environment, job_workflow_sha, created_at)
       SELECT scope_key, ?4, ?5, ?6, ?7, ?8, github_repository_id, github_repository, sha,
              run_id, run_attempt, runner_environment, job_workflow_sha, ?2
         FROM pipeline_upload_sessions
        WHERE id = ?3 AND ${live}
          AND EXISTS (SELECT 1 FROM registry_manifests manifest WHERE manifest.digest = ?6 AND ${PUSHED_IN_SESSION})
       ON CONFLICT DO NOTHING
       RETURNING image_digest`,
    ).bind(input.operationId, now, sessionId, buildKey, architecture, imageDigest, IMAGE_FORMAT, sizeBytes),
    env.DB.prepare(
      `SELECT image_digest FROM scope_machine_images
        WHERE scope_key = (SELECT scope_key FROM pipeline_upload_sessions WHERE id = ?1)
          AND build_key = ?2 AND architecture = ?3`,
    ).bind(sessionId, buildKey, architecture),
    env.DB.prepare(`SELECT 1 AS live WHERE ${live}`).bind(input.operationId, now),
  ]);
  if (!results[3]?.results.length) return leaseRanOut();
  if (results[1]?.results.length) {
    await pokeScopeSources(env, sessionId, now);
    return jsonResponse({ ok: true, image_digest: imageDigest }, 201);
  }
  const recorded = (results[2]?.results[0] as { image_digest: string } | undefined)?.image_digest;
  return recorded
    ? jsonResponse({ ok: true, image_digest: recorded, recorded: true })
    : jsonResponse({ error: "the image is not a stored machine image", code: "image_unknown" }, 409);
}

/** The most machines one cluster result records. */
const MAX_CLUSTER_MACHINES = 32;

/**
 * Records the images of one Talos cluster's bake, for one architecture, as
 * its scope's images of the cluster's machine keys. A cluster's machines
 * share the PKI made at bake time, so their images stand or fall as one set:
 * the body names an image for every machine key the session's bundle gives
 * the cluster, and nothing less.
 *
 * A set stands when every key has a current row whose manifest is stored.
 * A standing set is the answer, as for a single key. Anything less (a key
 * the sweep removed, a manifest gone, a format no longer current) is deleted
 * and the new set written in its place, decided inside one batch, so two
 * results at once end with one whole set.
 */
export async function handleClusterResult(
  request: Request,
  env: Cloudflare.Env,
  clusterId: string,
  lease?: RegistryOperationLease,
): Promise<Response> {
  if (request.method !== "POST") return methodNotAllowed("POST");
  const auth = await readRegistryAuth(request, env);
  if (!auth.ok) return auth.response;
  if (auth.owner.kind !== "pipeline") return jsonResponse({ error: "only a pipeline records a cluster" }, 403);
  const clusterKey = machineBuildKey(clusterId);
  if (!clusterKey) return invalid("a cluster result names a cluster key");
  const architecture = new URL(request.url).searchParams.get("arch") ?? "amd64";
  if (architecture !== "amd64" && architecture !== "arm64") return invalid("a result is for amd64 or arm64");
  const sessionId = auth.owner.id;

  const length = declaredLength(request, MAX_RESULT_BYTES * 8);
  if (length instanceof Response) return length;
  const body = parseJson(await request.arrayBuffer());
  const listed = isRecord(body) && Object.keys(body).length === 1 && Array.isArray(body.images) ? body.images : null;
  const images = (listed ?? []).flatMap((entry: unknown) =>
    isRecord(entry) && Object.keys(entry).length === 2
      && typeof entry.build_key === "string" && DIGEST_RE.test(entry.build_key)
      && typeof entry.image_digest === "string" && DIGEST_RE.test(entry.image_digest)
      ? [{ build_key: entry.build_key, image_digest: entry.image_digest }]
      : [],
  );
  if (!listed || images.length !== listed.length || images.length === 0 || images.length > MAX_CLUSTER_MACHINES) {
    return invalid("the result is {\"images\":[{\"build_key\":\"sha256:<hex>\",\"image_digest\":\"sha256:<hex>\"}]}");
  }
  const keys = await clusterKeysInSessionBundle(env, sessionId, clusterKey);
  if (keys.length === 0) return notInBundle();
  const named = images.map((image) => image.build_key).sort();
  if (named.length !== keys.length || named.some((key, index) => key !== keys[index])) {
    return jsonResponse({
      error: "a cluster result names an image for every machine of the cluster and no other",
      code: "cluster_set_mismatch", build_keys: keys,
    }, 409);
  }
  const keysJson = JSON.stringify(keys);

  // The set's rows, with the session, architecture and key list as `s`, `a` and `k`.
  const setRows = (s: string, a: string, k: string) => `scope_machine_images image
    WHERE image.scope_key = (SELECT scope_key FROM pipeline_upload_sessions WHERE id = ${s})
      AND image.architecture = ${a} AND image.build_key IN (SELECT value FROM json_each(${k}))`;
  const standingCount = (s: string, a: string, f: string, k: string) => `(SELECT COUNT(*) FROM ${setRows(s, a, k)}
      AND image.image_format = ${f} AND EXISTS (SELECT 1 FROM registry_manifests WHERE digest = image.image_digest))`;
  const recordedSet = (rows: { build_key: string; image_digest: string }[]) =>
    Object.fromEntries(rows.map((row) => [row.build_key, row.image_digest]));

  // A set that stands is the answer before anything is asked of the new one.
  const standing = await env.DB.prepare(
    `SELECT ${standingCount("?1", "?2", "?3", "?4")} AS count,
            (SELECT json_group_object(image.build_key, image.image_digest) FROM ${setRows("?1", "?2", "?4")}) AS images`,
  ).bind(sessionId, architecture, IMAGE_FORMAT, keysJson).first<{ count: number; images: string }>();
  if (standing?.count === keys.length) {
    return jsonResponse({ ok: true, images: JSON.parse(standing.images) as Record<string, string>, recorded: true });
  }

  // Each image as the single route checks it: pushed in this session, a
  // machine image of its key, this format and this architecture.
  const entries: { build_key: string; image_digest: string; size_bytes: number }[] = [];
  for (const { build_key: buildKey, image_digest: imageDigest } of images) {
    const pushed = await env.DB.prepare(
      `SELECT 1 AS present FROM registry_manifests manifest
        WHERE manifest.digest = ?1 AND manifest.artifact_type = ?2 AND ${PUSHED_IN_SESSION}`,
    ).bind(imageDigest, MACHINE_ARTIFACT_TYPE, sessionId).first();
    const manifest = pushed ? await readJsonObject(env, imageDigest, "manifests") : null;
    const config = validateManifest(manifest) ? await readJsonObject(env, manifest.config.digest, "blobs") : null;
    if (!validateManifest(manifest) || !validateMachineConfig(config)) {
      return jsonResponse({
        error: "the image is not a machine image this session pushed", code: "image_unknown", build_key: buildKey,
      }, 409);
    }
    if (config.build_key !== buildKey || config.image_format !== IMAGE_FORMAT) {
      return jsonResponse({
        error: "the image was built for another build key", code: "build_key_mismatch", build_key: buildKey,
      }, 409);
    }
    if (config.architecture !== architecture) {
      return jsonResponse({
        error: `the image is not an ${architecture} image`, code: "architecture_mismatch", build_key: buildKey,
      }, 409);
    }
    const sizes = new Map([manifest.config, ...manifest.layers].map((descriptor) => [descriptor.digest, descriptor.size]));
    entries.push({ build_key: buildKey, image_digest: imageDigest, size_bytes: imageBytes(sizes) });
  }

  // The whole set counts against the scope's storage, in place of what the
  // set's keys hold now.
  // ponytail: read before the batch, as for a single key.
  const used = await env.DB.prepare(
    `WITH ${KEPT_REVISIONS_CTE},
          ${keptBuildKeysCte("(SELECT scope_key FROM pipeline_upload_sessions WHERE id = ?1)")}
     SELECT session.scope_key AS scope_key,
            (SELECT COALESCE(SUM(image.size_bytes), 0) FROM scope_machine_images image
              WHERE image.scope_key = session.scope_key
                AND NOT (image.architecture = ?2 AND image.build_key IN (SELECT value FROM json_each(?3)))
                AND ${imageKeptSql("image")}) AS bytes
       FROM pipeline_upload_sessions session WHERE session.id = ?1`,
  ).bind(sessionId, architecture, keysJson).first<{ scope_key: string; bytes: number }>();
  const setBytes = entries.reduce((sum, entry) => sum + entry.size_bytes, 0);
  if (used && used.bytes + setBytes > pipelineScopeLimits(used.scope_key).storageBytes) {
    return jsonResponse({
      error: "this source's images are over the storage it may use", code: "scope_storage_exceeded",
    }, 409);
  }

  const now = Date.now();
  const live = liveWriterSql("?1", "?2");
  const binds = [lease?.operationId ?? "", now, sessionId, architecture, IMAGE_FORMAT, keysJson, keys.length,
    JSON.stringify(entries)] as const;
  const results = await env.DB.batch([
    // A set that does not stand goes whole: no key keeps an image of
    // another bake. One that stood up in the meantime stays.
    env.DB.prepare(
      `DELETE FROM scope_machine_images
        WHERE scope_key = (SELECT scope_key FROM pipeline_upload_sessions WHERE id = ?3) AND architecture = ?4
          AND build_key IN (SELECT value FROM json_each(?6))
          AND ${standingCount("?3", "?4", "?5", "?6")} < ?7
          AND ${live}`,
    ).bind(...binds.slice(0, 7)),
    // Every row or none: each manifest must still be there.
    env.DB.prepare(
      `INSERT INTO scope_machine_images
         (scope_key, build_key, architecture, image_digest, image_format, size_bytes,
          github_repository_id, github_repository, sha, run_id, run_attempt,
          runner_environment, job_workflow_sha, created_at)
       SELECT session.scope_key, json_extract(entry.value, '$.build_key'), ?4,
              json_extract(entry.value, '$.image_digest'), ?5, json_extract(entry.value, '$.size_bytes'),
              session.github_repository_id, session.github_repository, session.sha, session.run_id,
              session.run_attempt, session.runner_environment, session.job_workflow_sha, ?2
         FROM pipeline_upload_sessions session, json_each(?8) entry
        WHERE session.id = ?3 AND ${live}
          AND (SELECT COUNT(*) FROM json_each(?8) wanted
                JOIN registry_manifests manifest ON manifest.digest = json_extract(wanted.value, '$.image_digest')
               WHERE ${PUSHED_IN_SESSION}) = ?7
       ON CONFLICT DO NOTHING
       RETURNING build_key`,
    ).bind(...binds),
    env.DB.prepare(`SELECT image.build_key, image.image_digest FROM ${setRows("?1", "?2", "?3")}`)
      .bind(sessionId, architecture, keysJson),
    env.DB.prepare(`SELECT 1 AS live WHERE ${live}`).bind(lease?.operationId ?? "", now),
  ]);
  if (!results[3]?.results.length) return leaseRanOut();
  const recorded = (results[2]?.results ?? []) as { build_key: string; image_digest: string }[];
  if (results[1]?.results.length === keys.length) {
    await pokeScopeSources(env, sessionId, now);
    return jsonResponse({ ok: true, images: recordedSet(recorded) }, 201);
  }
  return recorded.length === keys.length
    ? jsonResponse({ ok: true, images: recordedSet(recorded), recorded: true })
    : jsonResponse({ error: "an image of the set is not a stored machine image", code: "image_unknown" }, 409);
}

/**
 * The source's job may wait for just this image before it puts a lab live.
 * The image is recorded whatever comes of the poke: the source's own poll
 * finds it within ten minutes.
 */
async function pokeScopeSources(env: Cloudflare.Env, sessionId: string, now: number): Promise<void> {
  await env.DB.prepare(
    `UPDATE scenario_sources SET poked_at = ?2
      WHERE disconnected_at IS NULL
        AND scope_key = (SELECT scope_key FROM pipeline_upload_sessions WHERE id = ?1)`,
  ).bind(sessionId, now).run().catch((error: unknown) => {
    console.error(JSON.stringify({ event: "pipeline_image_poke_failed", error: String(error) }));
  });
}

/** `manifest` was pushed, or pushed again, since the session `?3` was opened. */
const PUSHED_IN_SESSION = `manifest.created_at >= (SELECT created_at FROM pipeline_upload_sessions WHERE id = ?3)`;

/**
 * Whether a revision of the session's rev, in the session's scope, names
 * `buildKey` for a machine, and whether that machine is one of a cluster.
 */
async function keyInSessionBundle(
  env: Cloudflare.Env,
  sessionId: string,
  buildKey: string,
): Promise<{ cluster: boolean } | null> {
  const named = await env.DB.prepare(
    `SELECT MAX(json_extract(machine.value, '$.cluster_key') IS NOT NULL) AS cluster
       FROM pipeline_upload_sessions session
       JOIN scenario_revisions revision ON revision.rev = session.rev
       JOIN scenarios scenario ON scenario.id = revision.scenario_id AND scenario.scope_key = session.scope_key,
            json_each(revision.doc_json, '$.machines') machine
      WHERE session.id = ?1 AND json_extract(machine.value, '$.build_key') = ?2`,
  ).bind(sessionId, buildKey).first<{ cluster: number | null }>();
  return named?.cluster == null ? null : { cluster: named.cluster === 1 };
}

/** The machine keys the session's bundle names for the cluster `clusterKey`, sorted. */
async function clusterKeysInSessionBundle(
  env: Cloudflare.Env,
  sessionId: string,
  clusterKey: string,
): Promise<string[]> {
  const { results } = await env.DB.prepare(
    `SELECT DISTINCT json_extract(machine.value, '$.build_key') AS build_key
       FROM pipeline_upload_sessions session
       JOIN scenario_revisions revision ON revision.rev = session.rev
       JOIN scenarios scenario ON scenario.id = revision.scenario_id AND scenario.scope_key = session.scope_key,
            json_each(revision.doc_json, '$.machines') machine
      WHERE session.id = ?1 AND json_extract(machine.value, '$.cluster_key') = ?2
      ORDER BY build_key`,
  ).bind(sessionId, clusterKey).all<{ build_key: string }>();
  return results.map((row) => row.build_key);
}

/** The bytes of an image's distinct blobs. */
function imageBytes(sizes: Map<string, number>): number {
  return [...sizes.values()].reduce((sum, size) => sum + size, 0);
}

function notInBundle(): Response {
  return jsonResponse({
    error: "no scenario of this session's commit builds this key", code: "build_key_not_in_bundle",
  }, 403);
}

/** The writer's lease ended before its rows were written: nothing was, and the caller may push again. */
function leaseRanOut(): Response {
  const response = jsonResponse({
    error: "the registry writer's lease ran out before the write; push again", code: "registry_writer_expired",
  }, 409);
  response.headers.set("retry-after", "1");
  return response;
}

export interface KinoPin {
  current: string;
  previous: string | null;
}

/**
 * The Kino pin of one guest contract from `KINO_PINS_JSON`. Null unless each
 * pinned digest is a stored Kino artifact whose config names that contract.
 */
export async function readKinoPin(
  env: Cloudflare.Env,
  guestContract: number,
  architecture: "amd64" | "arm64" = "amd64",
): Promise<KinoPin | null> {
  const pins = parseJsonText(env.KINO_PINS_JSON ?? "");
  const contractEntry = isRecord(pins) ? pins[String(guestContract)] : null;
  // The amd64 pair is the entry itself; another architecture's is nested in it.
  const entry = isRecord(contractEntry) && architecture !== "amd64" ? contractEntry[architecture] : contractEntry;
  if (!isRecord(entry)) return null;
  const { current, previous = null } = entry;
  const valid = (value: unknown): value is string => typeof value === "string" && DIGEST_RE.test(value);
  if (!valid(current) || (previous !== null && !valid(previous))) return null;
  // Every lab start and every dispatch to a host asks, so the digests are
  // checked side by side.
  const contracts = await Promise.all((previous === null ? [current] : [current, previous]).map(async (digest) => {
    const kino = await env.DB.prepare(
      `SELECT 1 AS present FROM registry_manifests WHERE digest = ?1 AND artifact_type = ?2`,
    ).bind(digest, KINO_ARTIFACT_TYPE).first();
    return { digest, kino: kino ? await kinoIdentity(env, digest) : null };
  }));
  for (const { digest, kino } of contracts) {
    // A pin is a root of trust: the binary must be for this contract and for
    // these guests, or a host would be handed one it cannot run.
    if (kino?.contract !== guestContract || kino.architecture !== architecture) {
      console.error(JSON.stringify({ event: "kino_pin_invalid", guest_contract: guestContract, architecture, digest }));
      return null;
    }
  }
  return { current, previous };
}

/**
 * The guest contract and the architecture a stored Kino artifact's config
 * names, or null. An artifact from before configs named one is amd64. A
 * digest names its content, so what was read once from the bucket holds for
 * as long as the manifest is stored, which the caller asks the database.
 */
async function kinoIdentity(
  env: Cloudflare.Env,
  digest: string,
): Promise<{ contract: number; architecture: string } | null> {
  const known = kinoIdentities.get(digest);
  if (known !== undefined) return known;
  const config = await readStoredConfig(env, digest, "kino");
  if (!validateKinoConfig(config)) return null;
  const identity = { contract: config.guest_contract, architecture: config.architecture ?? "amd64" };
  kinoIdentities.set(digest, identity);
  return identity;
}

const kinoIdentities = new Map<string, { contract: number; architecture: string }>();

/** The parsed config blob of a stored manifest. */
async function readStoredConfig(
  env: Cloudflare.Env,
  manifestDigest: string,
  repository: "machines" | "kino" = "machines",
): Promise<unknown> {
  const manifest = await readJsonObject(env, manifestDigest, "manifests", repository);
  return validateManifest(manifest) ? readJsonObject(env, manifest.config.digest, "blobs", repository) : null;
}

/**
 * A stored manifest or config, parsed. With Heliopolis on, a machine image's is read there
 * first, and from R2 when Heliopolis lacks it: what was pushed before the
 * cut-over is in R2 until it is copied. When Heliopolis fails, R2 still
 * answers for what it holds, so lab starts read their Kino pin through an
 * outage; anything else is {@link HeliopolisUnavailable}, never a refusal.
 */
async function readJsonObject(
  env: Cloudflare.Env,
  digest: string,
  kind: "manifests" | "blobs",
  repository: "machines" | "kino" = "machines",
): Promise<unknown> {
  let failed: unknown = null;
  if (repository === "machines" && heliopolisEnabled(env)) {
    try {
      const bytes = await heliopolisRead(env, kind, digest, MAX_MANIFEST_BYTES);
      if (bytes) return parseJson(bytes);
    } catch (error) {
      console.error(JSON.stringify({ event: "heliopolis_read_failed", digest, error: String(error) }));
      failed = error;
    }
  }
  const object = await env.VM_IMAGE_REGISTRY_BUCKET.get(ociObjectKey(digest));
  if (!object) {
    if (failed) throw failed;
    return null;
  }
  if (object.size > MAX_MANIFEST_BYTES) {
    await object.body.cancel();
    return null;
  }
  return parseJson(await object.arrayBuffer());
}

/** The Content-Length of a request, required and at most `limit`. */
function declaredLength(request: Request, limit: number): number | Response {
  const header = request.headers.get("content-length") ?? "";
  if (!/^(?:0|[1-9][0-9]{0,15})$/.test(header)) {
    return jsonResponse({ error: "a Content-Length is required" }, 411);
  }
  const length = Number(header);
  return length > limit ? jsonResponse({ error: `the body is over ${limit} bytes` }, 413) : length;
}

function parseJson(bytes: ArrayBuffer): unknown {
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return null;
  }
}

function parseJsonText(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function hexOf(digest: ArrayBuffer): string {
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function stored(hex: string): Response {
  return new Response(null, {
    status: 201,
    headers: { "docker-content-digest": `sha256:${hex}` },
  });
}

/** With Heliopolis on, machine image blobs are pushed there and never here. */
function blobsMoved(): Response {
  return jsonResponse({ error: "machine image blobs are pushed to Heliopolis now: upgrade intar-image-cli (or the builder) to a release that asks /heliopolis/token", code: "heliopolis" }, 410);
}

function invalid(error: string): Response {
  return jsonResponse({ error }, 400);
}

function methodNotAllowed(allow: string): Response {
  const response = jsonResponse({ error: "method not allowed" }, 405);
  response.headers.set("allow", allow);
  return response;
}
