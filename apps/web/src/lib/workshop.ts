import { env } from "cloudflare:workers";
import { audit } from "@/control-plane/image-registry/oci";
import { readKinoPin } from "@/control-plane/image-registry/push";
import type { CourseCatalogSnapshotV2 } from "@/db/schema/shared";
import { jsonResponse } from "@/lib/agent-bridge";
import { DESKTOP_PROTOCOL, requireDesktopCaller } from "@/lib/desktop-channel";
import { type FeatureToggleService } from "@/lib/feature-toggles";
import { featureToggleService } from "@/lib/organization-access";
import { resolveOrganizationId } from "@/lib/organizations";
import { enforceRateLimit } from "@/lib/request-security";
import { arm64MachineImages, liveScenarioRevision } from "@/lib/scenario-runs/revision-begin";

export const WORKSHOP_HOSTING_FLAG = "workshop-hosting";
/** How long a host may pull what it prepared: a long workshop day. */
export const WORKSHOP_GRANT_MS = 12 * 60 * 60 * 1000;

const refuse = (status: number, code: string, error: string) =>
  jsonResponse({ error, code, protocol: DESKTOP_PROTOCOL }, { status, headers: { "cache-control": "no-store" } });

/**
 * `GET /api/local/workshop?organizationId=&courseId=&arch=`: everything a
 * desktop app needs to host one of its organization's courses as a workshop
 * on a local network (#584), for attendees without an account. That is each
 * lecture's text and, for a lab, its scenario revision (tasks, hints,
 * solution) and the digests its machines boot from. Only an owner or admin
 * of the organization gets it, and only for the organization's own catalog
 * and scenarios: never the public catalog. Fetching it lets the host pull
 * those digests for `WORKSHOP_GRANT_MS`.
 */
export async function workshopBundleRequest(
  request: Request,
  workerEnv: Cloudflare.Env = env,
  flags: FeatureToggleService = featureToggleService(),
): Promise<Response> {
  const caller = await requireDesktopCaller(request, workerEnv.DB);
  if (!caller.ok) return caller.response;
  const limited = await enforceRateLimit(request, workerEnv, "scenario-start", `desktop:${caller.userId}`);
  if (!limited.ok) return limited.response;
  const query = new URL(request.url).searchParams;
  const organizationKey = query.get("organizationId")?.trim() ?? "";
  const courseId = query.get("courseId")?.trim() ?? "";
  const architecture = query.get("arch") === "aarch64" ? "arm64" : query.get("arch") === "x86_64" ? "amd64" : null;
  if (!organizationKey || !courseId) return refuse(400, "invalid_request", "organizationId and courseId are required");
  if (!architecture) return refuse(409, "architecture_unavailable", "no machine images exist for this computer's architecture yet");
  if (!(await flags.getBoolean(WORKSHOP_HOSTING_FLAG, false, { targetingKey: caller.userId }))) {
    return refuse(403, "workshop_unavailable", "hosting workshops is not available for this account yet");
  }
  // One that is not the caller's, or where they are no admin, answers like a missing one.
  const organizationId = await resolveOrganizationId(organizationKey);
  const admin = organizationId && await workerEnv.DB.prepare(
    "SELECT 1 FROM member WHERE organization_id = ?1 AND user_id = ?2 AND role IN ('owner', 'admin')",
  ).bind(organizationId, caller.userId).first();
  if (!organizationId || !admin) return refuse(404, "course_not_found", "course not found");
  const catalog = await workerEnv.DB.prepare("SELECT catalog_json FROM course_catalogs WHERE organization_id = ?1")
    .bind(organizationId).first<{ catalog_json: string }>();
  const snapshot = catalog ? JSON.parse(catalog.catalog_json) as CourseCatalogSnapshotV2 : null;
  // Content access reads version 2 only; another version serves nothing.
  const course = snapshot?.version === 2 ? snapshot.courses.find((course) => course.courseId === courseId) : undefined;
  if (!course) return refuse(404, "course_not_found", "course not found");

  const grants: Array<{ scenarioId: string; image: string; spec: string; kino: string }> = [];
  const lectures = [];
  for (const lecture of course.lectures) {
    const base = { lectureId: lecture.lectureId, title: lecture.title, bodyMarkdown: lecture.bodyMarkdown };
    if (!lecture.scenarioId) {
      lectures.push({ ...base, lab: null });
      continue;
    }
    const owned = await workerEnv.DB.prepare("SELECT 1 FROM scenarios WHERE id = ?1 AND organization_id = ?2")
      .bind(lecture.scenarioId, organizationId).first();
    const revision = owned ? await liveScenarioRevision(workerEnv.DB, lecture.scenarioId, organizationId) : null;
    const images = revision && architecture === "arm64" ? await arm64MachineImages(workerEnv.DB, revision) : null;
    const pin = revision ? await readKinoPin(workerEnv, revision.guestContract, architecture) : null;
    const machines = revision && pin && (architecture === "amd64" || images)
      ? revision.doc.machines.map((machine) => ({
          name: machine.name,
          image: architecture === "arm64" ? images?.get(machine.build_key) ?? null : machine.image_digest ?? null,
          spec: machine.spec,
          kino: pin.current,
          cpuMillis: machine.cpu_millis,
          memoryMib: machine.memory_mib,
          diskMib: machine.disk_mib,
          egress: machine.egress,
          terminal: machine.terminal,
          cluster: machine.cluster_key !== undefined,
          peers: revision.doc.machines.map((peer) => peer.name).filter((peer) => peer !== machine.name),
        }))
      : null;
    // A lab the organization cannot serve is read as a lecture; one whose
    // images are not all built yet is listed as waiting for them.
    if (!revision) {
      lectures.push({ ...base, lab: null });
      continue;
    }
    if (!machines || machines.some((machine) => !machine.image)) {
      lectures.push({ ...base, lab: null, waiting: true });
      continue;
    }
    for (const machine of machines) {
      grants.push({ scenarioId: revision.scenarioId, image: machine.image!, spec: machine.spec, kino: machine.kino });
    }
    const { title, briefing, solution, hints, tasks } = revision.doc;
    lectures.push({
      ...base,
      lab: {
        scenarioId: revision.scenarioId,
        rev: revision.rev,
        guestContract: revision.guestContract,
        title, briefing, solution, hints, tasks,
        machines,
      },
    });
  }

  const expiresAt = Date.now() + WORKSHOP_GRANT_MS;
  await workerEnv.DB.batch([
    // Expired grants grant nothing; every preparation clears them, so the
    // table holds at most a day's preparations.
    workerEnv.DB.prepare("DELETE FROM workshop_grants WHERE expires_at <= ?1").bind(Date.now()),
    // Each preparation replaces the last one of this course, even with none:
    // another course of the organization keeps its own.
    workerEnv.DB.prepare("DELETE FROM workshop_grants WHERE user_id = ?1 AND organization_id = ?2 AND course_id = ?3")
      .bind(caller.userId, organizationId, courseId),
    ...grants.map((grant) => workerEnv.DB.prepare(
      `INSERT INTO workshop_grants (id, user_id, organization_id, course_id, scenario_id, image_digest, spec_digest,
         kino_digest, expires_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`,
    ).bind(crypto.randomUUID(), caller.userId, organizationId, courseId, grant.scenarioId, grant.image, grant.spec,
      grant.kino, expiresAt)),
  ]);
  audit({
    event: "workshop.bundle",
    user_id: caller.userId,
    organization_id: organizationId,
    course_id: courseId,
    architecture,
    lectures: lectures.length,
    images: new Set(grants.map((grant) => grant.image)).size,
  });
  return jsonResponse({
    protocol: DESKTOP_PROTOCOL,
    organizationId,
    expiresAtUnixMs: expiresAt,
    course: { courseId: course.courseId, title: course.title, bodyMarkdown: course.bodyMarkdown, lectures },
  }, { headers: { "cache-control": "no-store" } });
}
