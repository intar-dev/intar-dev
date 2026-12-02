import { env } from "cloudflare:workers";
import { audit } from "@/control-plane/image-registry/oci";
import { readKinoPin } from "@/control-plane/image-registry/push";
import type { CourseCatalogSnapshotV2 } from "@/db/schema/shared";
import { jsonResponse } from "@/lib/agent-bridge";
import { DESKTOP_PROTOCOL, requireDesktopCaller } from "@/lib/desktop-channel";
import { enforceRateLimit } from "@/lib/request-security";
import { arm64MachineImages, liveScenarioRevision } from "@/lib/scenario-runs/revision-begin";

/** How long a host may pull what it prepared: a long workshop day. */
export const WORKSHOP_GRANT_MS = 12 * 60 * 60 * 1000;

const refuse = (status: number, code: string, error: string) =>
  jsonResponse({ error, code, protocol: DESKTOP_PROTOCOL }, { status, headers: { "cache-control": "no-store" } });

/** The most lectures one workshop holds. */
export const WORKSHOP_MAX_LECTURES = 50;

type Pick = { organizationId: string | null; courseId: string; lectureId: string };

function readPicks(body: unknown): { title: string; architecture: "arm64" | "amd64" | null; picks: Pick[] } | null {
  if (!body || typeof body !== "object") return null;
  const { title, arch, lectures } = body as { title?: unknown; arch?: unknown; lectures?: unknown };
  if (typeof title !== "string" || !Array.isArray(lectures)) return null;
  if (lectures.length === 0 || lectures.length > WORKSHOP_MAX_LECTURES) return null;
  const picks: Pick[] = [];
  for (const lecture of lectures as unknown[]) {
    const { organizationId, courseId, lectureId } = (lecture ?? {}) as Record<string, unknown>;
    if ((organizationId !== null && typeof organizationId !== "string") || typeof courseId !== "string"
      || typeof lectureId !== "string") return null;
    picks.push({ organizationId, courseId, lectureId });
  }
  const architecture = arch === "aarch64" ? "arm64" : arch === "x86_64" ? "amd64" : null;
  return { title: title.trim().slice(0, 120) || "Workshop", architecture, picks };
}

/**
 * `POST /api/local/workshop` with `{title, arch, lectures: [{organizationId,
 * courseId, lectureId}]}`: everything a desktop app needs to host the picked
 * lectures as one workshop on a local network, for attendees without an
 * account. That is each lecture's text and, for a lab, its scenario revision
 * (tasks, hints, solution) and the digests its machines boot from. Anyone
 * signed in may host lectures of the public catalog (`organizationId` null);
 * an organization's catalog only its owners and admins. Fetching it lets the
 * host pull those digests for `WORKSHOP_GRANT_MS`, and replaces what the
 * host's last preparation let it pull.
 */
export async function workshopBundleRequest(
  request: Request,
  workerEnv: Cloudflare.Env = env,
): Promise<Response> {
  const caller = await requireDesktopCaller(request, workerEnv.DB);
  if (!caller.ok) return caller.response;
  const limited = await enforceRateLimit(request, workerEnv, "scenario-start", `desktop:${caller.userId}`);
  if (!limited.ok) return limited.response;
  const asked = readPicks(await request.json().catch(() => null));
  if (!asked) {
    return refuse(400, "invalid_request", `a title and 1 to ${WORKSHOP_MAX_LECTURES} lectures are required`);
  }
  const { title, architecture, picks } = asked;
  if (!architecture) return refuse(409, "architecture_unavailable", "no machine images exist for this computer's architecture yet");
  // The public catalog and those of the organizations the caller administers;
  // a pick from any other answers like a missing course.
  const catalogs = await workerEnv.DB.prepare(
    `SELECT organization_id, catalog_json FROM course_catalogs
      WHERE organization_id IS NULL OR organization_id IN (
        SELECT organization_id FROM member WHERE user_id = ?1 AND role IN ('owner', 'admin'))`,
  ).bind(caller.userId).all<{ organization_id: string | null; catalog_json: string }>();
  const snapshots = new Map<string | null, CourseCatalogSnapshotV2>();
  for (const row of catalogs.results) {
    const snapshot = JSON.parse(row.catalog_json) as CourseCatalogSnapshotV2;
    // Content access reads version 2 only; another version serves nothing.
    if (snapshot.version === 2) snapshots.set(row.organization_id, snapshot);
  }

  const grants: Array<{ organizationId: string | null; courseId: string; scenarioId: string; image: string; spec: string; kino: string }> = [];
  const lectures: object[] = [];
  const scenarios = new Set<string>();
  for (const pick of picks) {
    const course = snapshots.get(pick.organizationId)?.courses.find((course) => course.courseId === pick.courseId);
    const lecture = course?.lectures.find((lecture) => lecture.lectureId === pick.lectureId);
    if (!course || !lecture) return refuse(404, "course_not_found", "course not found");
    // A lab picked twice is served once: attendees find a lab by its scenario.
    if (lecture.scenarioId && scenarios.has(lecture.scenarioId)) continue;
    if (lecture.scenarioId) scenarios.add(lecture.scenarioId);
    const base = {
      lectureId: String(lectures.length + 1),
      title: lecture.title,
      bodyMarkdown: lecture.bodyMarkdown,
      courseTitle: course.title,
    };
    if (!lecture.scenarioId) {
      lectures.push({ ...base, lab: null });
      continue;
    }
    // A public catalog's lab must be public; an organization's may be its own or public.
    const revision = await liveScenarioRevision(workerEnv.DB, lecture.scenarioId, pick.organizationId);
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
    // A lab that cannot be served is read as a lecture; one whose images are
    // not all built yet is listed as waiting for them.
    if (!revision) {
      lectures.push({ ...base, lab: null });
      continue;
    }
    if (!machines || machines.some((machine) => !machine.image)) {
      lectures.push({ ...base, lab: null, waiting: true });
      continue;
    }
    for (const machine of machines) {
      grants.push({
        organizationId: pick.organizationId, courseId: pick.courseId,
        scenarioId: revision.scenarioId, image: machine.image!, spec: machine.spec, kino: machine.kino,
      });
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
    // Each preparation replaces the host's last one, even with nothing to pull.
    workerEnv.DB.prepare("DELETE FROM workshop_grants WHERE user_id = ?1").bind(caller.userId),
    ...grants.map((grant) => workerEnv.DB.prepare(
      `INSERT INTO workshop_grants (id, user_id, organization_id, course_id, scenario_id, image_digest, spec_digest,
         kino_digest, expires_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`,
    ).bind(crypto.randomUUID(), caller.userId, grant.organizationId, grant.courseId, grant.scenarioId, grant.image, grant.spec,
      grant.kino, expiresAt)),
  ]);
  audit({
    event: "workshop.bundle",
    user_id: caller.userId,
    architecture,
    picks: picks.length,
    lectures: lectures.length,
    images: new Set(grants.map((grant) => grant.image)).size,
  });
  return jsonResponse({
    protocol: DESKTOP_PROTOCOL,
    expiresAtUnixMs: expiresAt,
    course: { courseId: crypto.randomUUID(), title, bodyMarkdown: "", lectures },
  }, { headers: { "cache-control": "no-store" } });
}
