import type { Route } from "@playwright/test";
import { buildTemporaryNativeSshCommand } from "@/lib/native-ssh";
import {
  FIXED_NOW,
  makeRun,
  type MockApiState,
  type RunFixtureState,
} from "./data";
import { sessionFor } from "./sessions";
import type { HeliopolisUsage } from "@/control-plane/image-registry/heliopolis";
import type { PublicCourseDetail } from "@/lib/public-courses";

/** What the public catalog routes answer: this repository's sample course and a second one. */
const PUBLIC_COURSES: readonly PublicCourseDetail[] = [
  {
    courseId: "linux-operations",
    title: "Linux operations",
    summary: "Practice diagnosing and repairing common Linux service failures.",
    lectureCount: 2,
    scenarioCount: 1,
    totalMinutes: 23,
    bodyMarkdown:
      "Linux services depend on clear checks and safe repairs. This course teaches a repeatable method: understand the service, inspect its state, make the needed change, and verify the result.",
    sequential: true,
    lectures: [
      { title: "Operate before you repair", category: "linux", difficulty: null, estimatedMinutes: 8, hasScenario: false },
      { title: "Broken Nginx", category: "web", difficulty: "easy", estimatedMinutes: 15, hasScenario: true },
    ],
    excerpt: {
      lectureTitle: "Operate before you repair",
      markdown:
        "Reliable repairs start with evidence. Before you change a service, establish what should happen, what is happening now, and what changed. This method makes repairs safer and makes the result easier to verify.",
    },
  },
  {
    courseId: "network-basics",
    title: "Network basics",
    summary: "Find out why two machines cannot reach each other, one layer at a time.",
    lectureCount: 4,
    scenarioCount: 3,
    totalMinutes: 95,
    bodyMarkdown: "A connection fails at one layer. This course teaches how to find which one.",
    sequential: false,
    lectures: [
      { title: "Names and addresses", category: "network", difficulty: null, estimatedMinutes: 10, hasScenario: false },
      { title: "A host that cannot resolve", category: "network", difficulty: "easy", estimatedMinutes: 20, hasScenario: true },
      { title: "A closed port", category: "network", difficulty: "medium", estimatedMinutes: 30, hasScenario: true },
      { title: "A route that leads nowhere", category: "network", difficulty: "hard", estimatedMinutes: 35, hasScenario: true },
    ],
    excerpt: {
      lectureTitle: "Names and addresses",
      markdown:
        "## Theory\n\nA name is looked up before a packet is sent. Check the lookup first:\n\n```sh\n# ask the resolver the machine uses\ngetent hosts intar.example\n```",
    },
  },
];

export interface MockApiServer {
  state: MockApiState;
  unhandled: string[];
  requests: string[];
  nativeSshRequests: Array<{
    pathname: string;
    body: Record<string, unknown>;
  }>;
  expectedNativeSshNoProfileConflicts: number;
  /** Stale sign-up limit saves the mock answered with 409. */
  expectedSignupLimitConflicts: number;
  /** Other requests a test answered with 409 on purpose. */
  expectedConflicts: number;
  /** Requests a test answered with 404 on purpose. */
  expectedNotFound: number;
  /** Requests a test answered with 503 on purpose. */
  expectedUnavailable: number;
  nativeSshResponseDelayMs: number;
  scenarioRunStatusRevision: number;
  /** Links the share route has handed out; each new share is a new link. */
  shareLinks: number;
  handle(route: Route): Promise<void>;
  setRunState(state: RunFixtureState): void;
}

function json(route: Route, body: unknown, status = 200) {
  return route.fulfill({ status, json: body });
}

function noContent(route: Route, headers?: Record<string, string>) {
  return route.fulfill({
    status: 204,
    body: "",
    ...(headers ? { headers } : {}),
  });
}

function nativeSshSessionFixture(input: {
  routeUsername: string;
  clientPublicKeyOpenssh: string | null;
}) {
  const knownHostsLine =
    "[stargate.example.test]:2222 ssh-ed25519 test-only-host-key";
  const issuedKey = input.clientPublicKeyOpenssh !== null;
  const keyFilename = `intar-${input.routeUsername}.key`;

  return {
    routeUsername: input.routeUsername,
    expiresAt: FIXED_NOW + 15 * 60_000,
    native: {
      authMode: issuedKey ? ("issued_key" as const) : ("profile_keys" as const),
      authorizedKeyCount: 1,
      host: "stargate.example.test",
      port: 2222,
      username: input.routeUsername,
      command: issuedKey
        ? buildTemporaryNativeSshCommand({
            username: input.routeUsername,
            host: "stargate.example.test",
            port: 2222,
            keyFilename,
            knownHostsLine,
          })
        : `ssh -p 2222 ${input.routeUsername}@stargate.example.test`,
      publicHostKeyOpenssh: "ssh-ed25519 test-only-host-key",
      publicHostKeyFingerprintSha256: "SHA256:test-only-fingerprint",
      knownHostsLine,
      ...(issuedKey ? { keyFilename } : {}),
    },
  };
}

type CourseFixture = MockApiState["courseCatalog"][number];
type CourseLectureFixture = CourseFixture["lectures"][number];

function courseCatalogResponse(
  courses: readonly CourseFixture[],
  capacityPressure: number | null,
  resourceCapacity: MockApiState["resourceCapacity"],
) {
  return {
    courses: courses.map(({ lectures, ...course }) => ({
      ...course,
      lectures: lectures.map(courseLectureSummary),
    })),
    capacityPressure: courses.length ? capacityPressure : null,
    resourceCapacity,
  };
}

function courseLectureSummary({ bodyMarkdown, ...lecture }: CourseLectureFixture) {
  return lecture;
}

function findFixtureCourse(
  courses: readonly CourseFixture[],
  courseId: string,
) {
  return courses.find((course) => course.courseId === courseId) ?? null;
}

function organizationScopedCourses(
  courses: readonly CourseFixture[],
  organizationId: string,
  scope: "public" | "private",
) {
  return courses.filter((course) =>
    scope === "public"
      ? course.organizationId === null
      : course.organizationId === organizationId,
  );
}

function courseLectureDetail(
  courses: readonly CourseFixture[],
  courseId: string,
  lectureId: string,
) {
  const course = findFixtureCourse(courses, courseId);
  const lectureIndex = course?.lectures.findIndex(
    (lecture) => lecture.lectureId === lectureId,
  ) ?? -1;
  const lecture = lectureIndex >= 0 ? course?.lectures[lectureIndex] : null;
  if (!course || !lecture) return null;
  if (lecture.state === "locked") {
    return { locked: true as const, blockedBy: lecture.blockedBy };
  }
  const previous = course.lectures[lectureIndex - 1] ?? null;
  const next = course.lectures[lectureIndex + 1] ?? null;
  const courseSummary = {
    courseId: course.courseId,
    organizationId: course.organizationId,
    title: course.title,
    summary: course.summary,
    sequential: course.sequential,
  };
  return {
    locked: false as const,
    detail: {
      course: courseSummary,
      lecture: {
        ...courseLectureSummary(lecture),
        bodyMarkdown: lecture.bodyMarkdown,
        previousLecture: previous
          ? {
              courseId: course.courseId,
              lectureId: previous.lectureId,
              title: previous.title,
            }
          : null,
        nextLecture: next
          ? {
              courseId: course.courseId,
              lectureId: next.lectureId,
              title: next.title,
            }
          : null,
        lectureOrdinal: lectureIndex + 1,
        lectureCount: course.lectures.length,
      },
    },
  };
}

function completeFixtureCourseLecture(
  courses: CourseFixture[],
  courseId: string,
  lectureId: string,
) {
  const course = findFixtureCourse(courses, courseId);
  const lecture = course?.lectures.find(
    (candidate) => candidate.lectureId === lectureId,
  );
  if (!course || !lecture) return null;
  if (lecture.state === "locked") {
    return { locked: true as const, blockedBy: lecture.blockedBy };
  }
  if (lecture.scenarioId) return { linked: true as const };

  lecture.state = "completed";
  lecture.activeRunId = null;
  for (const next of course.lectures) {
    if (next.blockedBy?.lectureId !== lecture.lectureId) continue;
    next.blockedBy = null;
    next.state =
      next.scenarioReady === false ? "waiting_for_scenario" : "available";
  }
  return courseLectureDetail(courses, courseId, lectureId);
}

function updateFixtureLinkedLectureState(
  courses: readonly CourseFixture[],
  scenarioId: string,
  runState: RunFixtureState,
) {
  const active = makeRun(runState).activity === "foreground";
  const completed = ["archived", "replay", "replay-failed"].includes(
    runState,
  );
  for (const course of courses) {
    for (const lecture of course.lectures) {
      if (lecture.scenarioId !== scenarioId || lecture.state === "locked") {
        continue;
      }
      lecture.state = active
        ? "in_progress"
        : completed
          ? "completed"
          : "available";
      lecture.activeRunId = active ? "run-active" : null;
    }
  }
}

function courseLecturePath(
  pathname: string,
  pattern: RegExp,
): { organizationId: string | null; courseId: string; lectureId: string } | null {
  const match = pathname.match(pattern);
  if (!match) return null;
  const [, organizationId, courseId, lectureId] = match;
  if (lectureId === undefined) {
    return {
      organizationId: null,
      courseId: decodeURIComponent(organizationId ?? ""),
      lectureId: decodeURIComponent(courseId ?? ""),
    };
  }
  return {
    organizationId: decodeURIComponent(organizationId ?? ""),
    courseId: decodeURIComponent(courseId ?? ""),
    lectureId: decodeURIComponent(lectureId),
  };
}

type FixtureRecord = Record<string, unknown>;

function records(value: unknown): FixtureRecord[] {
  return Array.isArray(value)
    ? value.filter(
        (entry): entry is FixtureRecord =>
          entry !== null && typeof entry === "object",
      )
    : [];
}

/**
 * Match the bounded fleet DTO. The fixture keeps the legacy rich archive
 * records so other tests can still exercise the old host endpoints; this
 * projection is what the new dashboard is allowed to receive initially.
 */
function fleetSnapshot(
  state: MockApiState,
  archiveOffset = 0,
  includeArchiveSummaries = true,
) {
  const hostRuns = state.hostRuns as {
    liveVms?: FixtureRecord[];
    archivedRuns?: FixtureRecord[];
  };
  const archivedRuns = records(hostRuns.archivedRuns);
  const archiveSummaries = archivedRuns.map((run) => {
    const { artifacts, events, ...summary } = run;
    return {
      ...summary,
      artifactCount: records(artifacts).length,
      eventCount: records(events).length,
    };
  });
  const archiveTotalCount = archiveSummaries.length;
  const archivePage = includeArchiveSummaries
    ? archiveSummaries.slice(archiveOffset, archiveOffset + 100)
    : [];
  const archiveNextOffset =
    includeArchiveSummaries &&
    archiveOffset + archivePage.length < archiveTotalCount
      ? archiveOffset + archivePage.length
      : null;
  const liveVms = records(hostRuns.liveVms);

  return {
    liveLoadedCount: liveVms.length,
    liveTotalCount: liveVms.length,
    archiveTotalCount,
    archiveOffset,
    archiveNextOffset,
    hasMoreArchives: archiveNextOffset !== null,
    hasMoreLive: false,
    hostRecords: records(state.hosts)
      .filter((host) => host.disabled !== true)
      .map((host) => ({
        host,
        hostVms: liveVms,
        hostRuns: archivePage,
        archiveTotalCount,
        capacity:
          host.actualState && typeof host.actualState === "object"
            ? ((host.actualState as FixtureRecord).capacity ?? null)
            : null,
      })),
  };
}

function fleetArchiveDetail(state: MockApiState, runId: string) {
  const hostRuns = state.hostRuns as { archivedRuns?: FixtureRecord[] };
  const run = records(hostRuns.archivedRuns).find((entry) => entry.id === runId);
  if (!run) return null;
  return {
    ...run,
    artifactCount: records(run.artifacts).length,
    eventCount: records(run.events).length,
  };
}

function adminRunArchive(state: MockApiState) {
  const hostRuns = state.hostRuns as { archivedRuns?: FixtureRecord[] };
  const hosts = records(state.hosts);
  const runs = records(hostRuns.archivedRuns).map((run) => {
    const { artifacts, events, ...summary } = run;
    const host = hosts.find((entry) => entry.id === run.hostId);
    return {
      host: {
        id: String(run.hostId ?? "unknown-host"),
        name: String(host?.name ?? run.hostId ?? "Unknown host"),
      },
      run: {
        ...summary,
        artifactCount: records(artifacts).length,
        eventCount: records(events).length,
      },
    };
  });
  return { runs, totalCount: runs.length, nextCursor: null };
}

/** The revision the status route reports now, as the stream pushes it. */
export function scenarioRunStatusRevision(server: MockApiServer): number {
  return scenarioRunStatus(server.state.run, server.scenarioRunStatusRevision)
    .updatedAt;
}

/** Build the small run projection used after the first full run response. */
function scenarioRunStatus(run: FixtureRecord, revision: number) {
  const baseUpdatedAt =
    typeof run.updatedAt === "number" ? run.updatedAt : FIXED_NOW - 60_000;
  const updatedAt = baseUpdatedAt + revision;
  const vms = records(run.vms).map((vm) => ({
    id: vm.id,
    phase: vm.phase,
    phaseTitle: vm.phaseTitle,
    phaseDetail: vm.phaseDetail,
    progressPercent: vm.progressPercent,
    terminalPhase: vm.terminalPhase,
    canOpenTerminal: vm.canOpenTerminal,
    terminalTarget: vm.terminalTarget,
    bootProbes: records(vm.bootProbes),
    scenarioProbes: records(vm.scenarioProbes),
    sessionTimeline: vm.sessionTimeline ?? null,
    ...(vm.hasRecording === undefined ? {} : { hasRecording: vm.hasRecording }),
  }));
  return {
    version: String(updatedAt),
    updatedAt,
    phase: run.phase,
    phaseTitle: run.phaseTitle,
    phaseDetail: run.phaseDetail,
    progressPercent: run.progressPercent,
    terminalPhase: run.terminalPhase,
    canOpenTerminal: run.canOpenTerminal,
    canDestroy: run.canDestroy,
    terminalTarget: run.terminalTarget,
    outcome: run.outcome,
    active: run.active,
    activity: run.activity,
    deleteRequestedAt: run.deleteRequestedAt,
    solvedAt: run.solvedAt,
    solveDurationMs: run.solveDurationMs,
    savingStage: run.savingStage,
    replayState: run.replayState,
    hasReplay: run.hasReplay,
    ...(run.machineUnreachable === undefined
      ? {}
      : { machineUnreachable: run.machineUnreachable }),
    vms,
  };
}

/** The access history of a fixture user, created on first use. */
function historyOf(
  state: MockApiState,
  userId: string,
): Array<Record<string, unknown>> {
  const details = (state.userDetails[userId] ??= {});
  const history = (details.history ??= { events: [], truncated: false }) as {
    events: Array<Record<string, unknown>>;
  };
  return history.events;
}

/** What GET /api/admin/users/:id answers, built from the listed user. */
function platformUserDetails(state: MockApiState, userId: string) {
  const listed = state.users.find((entry) => entry.id === userId);
  if (!listed) return null;
  const extra = state.userDetails[userId] ?? {};
  const access = listed.access === "revoked" ? "revoked" : "active";
  const revocationId =
    typeof listed.revocationId === "string" ? listed.revocationId : null;
  const revokedAt = typeof listed.revokedAt === "number" ? listed.revokedAt : null;
  const cleanupCompletedAt =
    typeof listed.cleanupCompletedAt === "number" ? listed.cleanupCompletedAt : null;
  const signInMethods = (extra.signInMethods as unknown[] | undefined) ?? [
    {
      providerId: "github",
      kind: "github",
      organization: null,
      linkedAt: Date.parse(String(listed.createdAt)),
      blocker: null,
    },
  ];
  return {
    id: listed.id,
    name: listed.name,
    email: listed.email,
    image: listed.image ?? null,
    username: listed.username ?? null,
    role: listed.role === "admin" ? "admin" : "user",
    createdAt: Date.parse(String(listed.createdAt)),
    origin: listed.origin ?? { kind: "github" },
    access,
    canSignIn:
      access === "active" &&
      (signInMethods as Array<{ blocker?: unknown }>).some(
        (method) => method.blocker === null,
      ),
    signInMethods,
    memberships: extra.memberships ?? [],
    removals: extra.removals ?? [],
    revocation:
      access === "revoked" && revocationId !== null && revokedAt !== null
        ? {
            revocationId,
            revokedAt,
            revokedBy: { id: "user-admin", name: "Ada Administrator" },
            reason: "admin_revoked",
            cleanup: cleanupCompletedAt === null ? "pending" : "completed",
            cleanupStartedAt: cleanupCompletedAt === null ? null : revokedAt,
            cleanupCompletedAt,
          }
        : null,
    sshKeyCount: extra.sshKeyCount ?? 0,
    appCount: extra.appCount ?? 0,
    history: extra.history ?? { events: [], truncated: false },
  };
}

function segment(pathname: string, pattern: RegExp): string | null {
  const match = pathname.match(pattern);
  return match?.[1] ? decodeURIComponent(match[1]) : null;
}

function signupStatus(limit: number, taken: number) {
  const remaining = Math.max(0, limit - taken);
  return { limit, taken, remaining, open: remaining > 0 };
}

function adminSignupStatus(signups: MockApiState["signups"]) {
  return {
    ...signupStatus(signups.limit, signups.taken),
    version: signups.version,
    updatedAt: signups.updatedAt,
  };
}

/**
 * Only the run view says whether sharing is offered. The other responses that
 * carry the run (the start, a hint, the solution, ending it) leave it out.
 */
function withoutShareOffer(run: Record<string, unknown>) {
  const { canShare: _omitted, ...rest } = run;
  return rest;
}

/** A link in the shape of a real one: the page path and a 22-character id. */
export function shareFixtureUrl(origin: string, ordinal: number): string {
  return `${origin}/watch#${`share${ordinal}`.padEnd(22, "A")}`;
}

async function requestBody(route: Route): Promise<Record<string, unknown>> {
  try {
    return (route.request().postDataJSON() ?? {}) as Record<string, unknown>;
  } catch {
    return {};
  }
}

export function createMockApiServer(initial: MockApiState): MockApiServer {
  // Claimed course badges: course id to badge id.
  const courseBadges = new Map<string, string>();
  const server: MockApiServer = {
    state: initial,
    unhandled: [],
    requests: [],
    nativeSshRequests: [],
    expectedNativeSshNoProfileConflicts: 0,
    expectedSignupLimitConflicts: 0,
    expectedConflicts: 0,
    expectedNotFound: 0,
    expectedUnavailable: 0,
    nativeSshResponseDelayMs: 0,
    scenarioRunStatusRevision: 0,
    shareLinks: 0,
    setRunState(runState) {
      server.scenarioRunStatusRevision += 1;
      server.state.runState = runState;
      // Sharing belongs to the run, not to the state it is in.
      const { share, canShare } = server.state.run;
      server.state.run = makeRun(runState);
      server.state.run.share = share ?? null;
      server.state.run.canShare = canShare ?? false;
      const listedRun = server.state.runs.find(
        (run) => run.runId === "run-active",
      );
      if (listedRun) {
        const projected = server.state.run;
        listedRun.phase = projected.phase;
        listedRun.outcome = projected.outcome;
        listedRun.active = projected.active;
        listedRun.activity = projected.activity;
        listedRun.deleteRequestedAt = projected.deleteRequestedAt;
        listedRun.replayState = projected.replayState;
        listedRun.hasReplay = projected.hasReplay;
        listedRun.finishedAt =
          projected.activity === "settled" ? FIXED_NOW : null;
      }
      updateFixtureLinkedLectureState(
        server.state.courseCatalog,
        "intar/repair-nginx",
        runState,
      );
      updateFixtureLinkedLectureState(
        server.state.organizationCourseCatalog,
        "intar/repair-nginx",
        runState,
      );
      server.state.terminalMode =
        runState === "disconnected"
          ? "disconnected"
          : runState === "failed"
            ? "error"
            : "connected";
    },
    async handle(route) {
      const request = route.request();
      const method = request.method();
      const url = new URL(request.url());
      const pathname = url.pathname.replace(/\/$/, "") || "/";
      const signature = `${method} ${pathname}`;
      server.requests.push(signature);

      if (pathname === "/api/app/bootstrap" && method === "GET") {
        const session = sessionFor(server.state.sessionRole);
        await json(route, {
          session,
          access: session ? "active" : "inactive",
          // On unless a test turns it off, so the admin pages show what they did.
          builderOperations: session !== null && server.state.builderOperations !== false,
        });
        return;
      }
      if (pathname === "/api/public/courses" && method === "GET") {
        await json(route, {
          courses: PUBLIC_COURSES.map(
            ({ bodyMarkdown, sequential, lectures, excerpt, ...summary }) => summary,
          ),
        });
        return;
      }
      const publicCourseId = /^\/api\/public\/courses\/([^/]+)$/.exec(pathname)?.[1];
      if (publicCourseId && method === "GET") {
        const course = PUBLIC_COURSES.find(
          (candidate) => candidate.courseId === publicCourseId,
        );
        if (course) await json(route, { course });
        else {
          server.expectedNotFound += 1;
          await json(route, { error: "course not found" }, 404);
        }
        return;
      }
      if (pathname === "/api/local/app-release" && method === "GET") {
        await json(route, {
          protocol: 1,
          release: {
            version: "0.8.0",
            sha256: "0".repeat(64),
            url: "https://github.com/intar-dev/intar-dev/releases/download/desktop%2Fv0.8.0/intar-desktop_0.8.0_macos_arm64.zip",
          },
        });
        return;
      }
      if (pathname === "/api/signups" && method === "GET") {
        const { limit, taken } = server.state.signups;
        await json(route, signupStatus(limit, taken));
        return;
      }
      if (pathname === "/api/auth/get-session" && method === "GET") {
        await json(route, sessionFor(server.state.sessionRole));
        return;
      }
      if (pathname === "/api/auth/sign-in/social" && method === "POST") {
        await json(route, { redirect: false, url: "/courses" });
        return;
      }
      if (pathname === "/api/account-links" && method === "GET") {
        // Fixture sessions signed up with GitHub; tests that need other sign-in
        // methods route this themselves.
        const session = sessionFor(server.state.sessionRole);
        await json(route, {
          identities: session
            ? [
                {
                  providerId: "github",
                  kind: "github",
                  organization: null,
                  linkedAt: FIXED_NOW - 30 * 24 * 60 * 60_000,
                  usable: true,
                  removed: false,
                },
              ]
            : [],
        });
        return;
      }
      if (pathname === "/api/auth/sign-out" && method === "POST") {
        await json(route, { success: true });
        return;
      }
      if (
        pathname === "/api/auth/organization/set-active" &&
        method === "POST"
      ) {
        await json(route, { session: sessionFor(server.state.sessionRole) });
        return;
      }
      if (pathname === "/api/admin/users" && method === "GET") {
        await json(route, {
          users: server.state.users,
        });
        return;
      }
      if (
        /^\/api\/admin\/users\/[^/]+\/role$/.test(pathname) &&
        method === "POST"
      ) {
        const body = await requestBody(route);
        const userId = segment(
          pathname,
          /^\/api\/admin\/users\/([^/]+)\/role$/,
        );
        const target = server.state.users.find((user) => user.id === userId);
        if (target) {
          if (typeof body.role === "string") {
            target.role = body.role;
          }
        }
        await json(route, { user: target ?? null });
        return;
      }
      const revokedUserId = segment(
        pathname,
        /^\/api\/admin\/users\/([^/]+)\/revoke$/,
      );
      if (revokedUserId && method === "POST") {
        const target = server.state.users.find(
          (entry) => entry.id === revokedUserId,
        );
        if (target?.access === "revoked") {
          server.expectedConflicts += 1;
          await json(
            route,
            { error: "Access is already revoked", code: "access_already_revoked" },
            409,
          );
          return;
        }
        if (target) {
          target.access = "revoked";
          target.revokedAt = FIXED_NOW;
          target.cleanupCompletedAt = FIXED_NOW;
          target.revocationId = `revocation-${revokedUserId}`;
          server.state.signups.taken = Math.max(0, server.state.signups.taken - 1);
          historyOf(server.state, revokedUserId).unshift({
            id: `event-revoked-${revokedUserId}`,
            type: "access.blocked",
            at: FIXED_NOW,
            actor: { id: "user-admin", name: "Ada Administrator" },
            reason: "admin_revoked",
          });
        }
        await json(route, {
          userId: revokedUserId,
          access: "revoked",
          revocationId: `revocation-${revokedUserId}`,
          cleanupCompleted: true,
        });
        return;
      }
      const cleanupUserId = segment(
        pathname,
        /^\/api\/admin\/users\/([^/]+)\/revocation-cleanup$/,
      );
      if (cleanupUserId && method === "POST") {
        const body = await requestBody(route);
        const target = server.state.users.find(
          (entry) => entry.id === cleanupUserId,
        );
        if (!target || target.revocationId !== body.revocationId) {
          server.expectedConflicts += 1;
          await json(
            route,
            {
              error: "The access revocation is no longer current",
              code: "stale_access_revocation",
            },
            409,
          );
          return;
        }
        target.cleanupCompletedAt = FIXED_NOW;
        await json(route, {
          userId: cleanupUserId,
          access: "revoked",
          revocationId: target.revocationId,
          cleanupCompleted: true,
        });
        return;
      }
      const restoredUserId = segment(
        pathname,
        /^\/api\/admin\/users\/([^/]+)\/restore$/,
      );
      if (restoredUserId && method === "POST") {
        const body = await requestBody(route);
        const target = server.state.users.find(
          (entry) => entry.id === restoredUserId,
        );
        if (!target) {
          server.expectedNotFound += 1;
          await json(route, { error: "User not found", code: "user_not_found" }, 404);
          return;
        }
        const refusal =
          target.access !== "revoked"
            ? { error: "Their access isn't revoked", code: "access_not_revoked" }
            : target.revocationId !== body.revocationId
              ? {
                  error: "The access revocation is no longer current",
                  code: "stale_access_revocation",
                }
              : target.cleanupCompletedAt === null
                ? {
                    error: "Finish revoking access before restoring it",
                    code: "access_cleanup_incomplete",
                  }
                : null;
        if (refusal) {
          server.expectedConflicts += 1;
          await json(route, refusal, 409);
          return;
        }
        target.access = "active";
        target.role = "user";
        target.revocationId = null;
        target.revokedAt = null;
        target.cleanupCompletedAt = null;
        server.state.signups.taken += 1;
        const details = server.state.userDetails[restoredUserId];
        if (details) {
          details.sshKeyCount = 0;
          details.appCount = 0;
          // An organization they alone own keeps them as its owner.
          details.memberships = (
            (details.memberships as Array<{ soleOwner?: boolean }> | undefined) ?? []
          ).filter((membership) => membership.soleOwner === true);
        }
        historyOf(server.state, restoredUserId).unshift({
          id: `event-restored-${restoredUserId}`,
          type: "access.restored",
          at: FIXED_NOW,
          actor: { id: "user-admin", name: "Ada Administrator" },
          reason: "admin_restored",
        });
        await json(route, {
          userId: restoredUserId,
          access: "active",
          serversPendingCleanup: 0,
        });
        return;
      }
      const deletedUserId = segment(pathname, /^\/api\/admin\/users\/([^/]+)$/);
      if (deletedUserId && method === "DELETE") {
        const target = server.state.users.find(
          (entry) => entry.id === deletedUserId,
        );
        if (target?.access === "active") {
          server.state.signups.taken = Math.max(0, server.state.signups.taken - 1);
        }
        server.state.users = server.state.users.filter(
          (entry) => entry.id !== deletedUserId,
        );
        await json(route, { deleted: true });
        return;
      }
      if (
        pathname === "/api/auth/oauth2/public-client-prelogin" &&
        method === "POST"
      ) {
        await json(route, {
          client_id: "intar-cli",
          client_name: "Intar Run CLI",
          client_uri: "https://docs.intar.dev/cli",
          logo_uri: null,
          redirect_uris: ["https://cli.example.test/callback"],
        });
        return;
      }
      if (pathname === "/api/auth/oauth2/consent" && method === "POST") {
        await json(route, {
          url: "https://cli.example.test/callback?code=test-only-code&state=fixed",
        });
        return;
      }

      if (server.state.variant === "loading" && method === "GET") {
        await new Promise((resolve) => setTimeout(resolve, 5_000));
      }

      if (server.state.variant === "error" && method === "GET") {
        await json(route, { error: "Deterministic fixture failure" }, 503);
        return;
      }

      const detailUserId = segment(pathname, /^\/api\/admin\/users\/([^/]+)$/);
      if (detailUserId && method === "GET") {
        const details = platformUserDetails(server.state, detailUserId);
        if (!details) {
          await json(route, { error: "User not found", code: "user_not_found" }, 404);
          return;
        }
        await json(route, { user: details });
        return;
      }

      if (pathname === "/api/courses" && method === "GET") {
        await json(
          route,
          courseCatalogResponse(
            server.state.courseCatalog,
            server.state.capacityPressure,
            server.state.resourceCapacity,
          ),
        );
        return;
      }
      const courseBadge = /^\/api\/courses\/([^/]+)\/badge$/.exec(pathname);
      if (courseBadge?.[1] && (method === "GET" || method === "POST")) {
        const courseId = decodeURIComponent(courseBadge[1]);
        if (method === "POST") courseBadges.set(courseId, `badge-${courseId}`);
        await json(route, { badgeId: courseBadges.get(courseId) ?? null });
        return;
      }
      if (/^\/api\/public\/badges\/[^/]+\/image$/.test(pathname) && method === "GET") {
        await route.fulfill({
          contentType: "image/svg+xml",
          body: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><circle cx="5" cy="5" r="5" fill="#c74700"/></svg>',
        });
        return;
      }
      const publicBadge = /^\/api\/public\/badges\/([^/]+)\/verify$/.exec(pathname);
      if (publicBadge?.[1] && method === "GET") {
        const badgeId = decodeURIComponent(publicBadge[1]);
        await json(route, {
          badgeId,
          courseId: "network-basics",
          courseTitle: "Network basics",
          issuedAt: FIXED_NOW,
          recipientName: "Ada Learner",
          verified: true,
          credentialUrl: `/api/public/badges/${badgeId}`,
          imageUrl: `/api/public/badges/${badgeId}/image`,
        });
        return;
      }
      const publicCourseLectureComplete = courseLecturePath(
        pathname,
        /^\/api\/courses\/([^/]+)\/lectures\/([^/]+)\/complete$/,
      );
      if (publicCourseLectureComplete && method === "POST") {
        const result = completeFixtureCourseLecture(
          server.state.courseCatalog,
          publicCourseLectureComplete.courseId,
          publicCourseLectureComplete.lectureId,
        );
        if (!result) {
          await json(route, { error: "lecture not found" }, 404);
        } else if ("linked" in result) {
          await json(
            route,
            { error: "only theory lectures can be completed directly" },
            400,
          );
        } else if (result.locked) {
          await json(
            route,
            {
              locked: true,
              blockedBy: result.blockedBy,
            },
          );
        } else {
          await json(route, result.detail);
        }
        return;
      }
      const publicCourseLecture = courseLecturePath(
        pathname,
        /^\/api\/courses\/([^/]+)\/lectures\/([^/]+)$/,
      );
      if (publicCourseLecture && method === "GET") {
        const result = courseLectureDetail(
          server.state.courseCatalog,
          publicCourseLecture.courseId,
          publicCourseLecture.lectureId,
        );
        if (!result) {
          await json(route, { error: "lecture not found" }, 404);
        } else if (result.locked) {
          await json(
            route,
            {
              locked: true,
              blockedBy: result.blockedBy,
            },
          );
        } else {
          await json(route, result.detail);
        }
        return;
      }
      if (
        pathname === "/api/organizations/my-assignments" &&
        method === "GET"
      ) {
        await json(route, {
          assignments: server.state.assignments.map((assignment) => {
            for (const course of server.state.organizationCourseCatalog) {
              const lecture = course.lectures.find(
                (candidate) => candidate.scenarioId === assignment.scenarioId,
              );
              if (!lecture) continue;
              return {
                ...assignment,
                scenarioTitle: lecture.title,
                lecture: {
                  courseId: course.courseId,
                  lectureId: lecture.lectureId,
                  title: lecture.title,
                  state: lecture.state,
                  blockedBy: lecture.blockedBy,
                  scope:
                    course.organizationId === assignment.organizationId
                      ? "organization-private"
                      : "organization-public",
                },
              };
            }
            return { ...assignment, lecture: null };
          }),
        });
        return;
      }
      if (pathname === "/api/scenarios/runs/summary" && method === "GET") {
        const activeRuns = server.state.runs.filter(
          (run) => run.active === true || run.activity === "background",
        );
        const foreground = activeRuns.find(
          (run) => run.activity === "foreground",
        );
        await json(route, {
          activeCount: activeRuns.length,
          activeRunId:
            typeof foreground?.runId === "string" ? foreground.runId : null,
        });
        return;
      }
      if (pathname === "/api/scenarios/runs" && method === "GET") {
        await json(route, { runs: server.state.runs });
        return;
      }
      if (
        /^\/api\/scenarios\/[^/]+\/[^/]+\/start$/.test(pathname) &&
        method === "POST"
      ) {
        await json(
          route,
          {
            accepted: true,
            runId: "run-active",
            scenarioId: "intar/repair-nginx",
            acceptedAt: FIXED_NOW,
            reused: false,
            run: withoutShareOffer(server.state.run),
          },
          202,
        );
        return;
      }
      const runId = segment(pathname, /^\/api\/scenarios\/runs\/([^/]+)$/);
      if (runId && method === "GET") {
        await json(route, { run: server.state.run });
        return;
      }
      if (runId && method === "DELETE") {
        server.state.runs = server.state.runs.filter(
          (run) => run.runId !== runId,
        );
        await noContent(route);
        return;
      }
      if (
        /^\/api\/scenarios\/runs\/[^/]+\/destroy$/.test(pathname) &&
        method === "POST"
      ) {
        server.setRunState("ending");
        await json(
          route,
          {
            accepted: true,
            runId: "run-active",
            acceptedAt: FIXED_NOW,
            activeSlotReleased: true,
            run: withoutShareOffer(server.state.run),
          },
          202,
        );
        return;
      }
      if (
        /^\/api\/scenarios\/runs\/[^/]+\/hints\/reveal$/.test(pathname) &&
        method === "POST"
      ) {
        const body = await requestBody(route);
        const hints = server.state.run.hints as Array<Record<string, unknown>>;
        for (const hint of hints) {
          if (hint.key === body.hintKey) {
            hint.revealed = true;
            hint.unlocked = false;
            hint.title = "Inspect the service boundary";
            hint.bodyMarkdown = "Start with `systemctl status nginx`.";
          }
        }
        await json(route, { run: withoutShareOffer(server.state.run) });
        return;
      }
      if (
        /^\/api\/scenarios\/runs\/[^/]+\/share$/.test(pathname) &&
        method === "POST"
      ) {
        const body = await requestBody(route);
        // Like the control plane: sharing again after a stop is a new link.
        server.shareLinks += body.enabled === true ? 1 : 0;
        const shareUrl =
          body.enabled === true
            ? shareFixtureUrl(url.origin, server.shareLinks)
            : null;
        server.state.run.share = shareUrl ? { url: shareUrl } : null;
        await json(route, { shareUrl });
        return;
      }
      if (
        /^\/api\/scenarios\/runs\/[^/]+\/solution\/reveal$/.test(pathname) &&
        method === "POST"
      ) {
        server.state.run.solution = {
          unlocked: true,
          revealed: true,
          assisted: true,
          revealedAt: FIXED_NOW,
          bodyMarkdown:
            "Validate the nginx configuration, restore the unit, and restart it.",
        };
        await json(route, { run: withoutShareOffer(server.state.run) });
        return;
      }
      if (
        /^\/api\/scenarios\/runs\/[^/]+\/ssh$/.test(pathname) &&
        method === "POST"
      ) {
        const body = await requestBody(route);
        if (body.mode === "native") {
          const clientPublicKeyOpenssh =
            typeof body.clientPublicKeyOpenssh === "string"
              ? body.clientPublicKeyOpenssh
              : null;
          server.nativeSshRequests.push({ pathname, body });
          if (!clientPublicKeyOpenssh && server.state.sshKeys.length === 0) {
            server.expectedNativeSshNoProfileConflicts += 1;
            await json(
              route,
              {
                code: "scenario_native_ssh_key_required",
                error:
                  "provide a temporary SSH key or add an SSH key to your profile before opening a native SSH route",
              },
              409,
            );
            return;
          }
          if (server.nativeSshResponseDelayMs > 0) {
            await new Promise((resolve) =>
              setTimeout(resolve, server.nativeSshResponseDelayMs),
            );
          }
          await json(
            route,
            nativeSshSessionFixture({
              routeUsername: "route-test-only",
              clientPublicKeyOpenssh,
            }),
          );
          return;
        }
        await json(route, {
          routeUsername: "route-test-only",
          expiresAt: FIXED_NOW + 15 * 60_000,
          browser: {
            websocketUrl: "ws://terminal.example.test/terminal/run-active",
          },
        });
        return;
      }
      const statusRunId = segment(
        pathname,
        /^\/api\/scenarios\/runs\/([^/]+)\/status$/,
      );
      if (statusRunId && method === "GET") {
        const status = scenarioRunStatus(
          server.state.run,
          server.scenarioRunStatusRevision,
        );
        if (url.searchParams.get("version") === status.version) {
          await noContent(route, { "cache-control": "private, no-store" });
          return;
        }
        await json(route, { status });
        return;
      }

      if (
        /^\/api\/runs\/[^/]+\/vms\/[^/]+\/sessions\/\d+\/transcript$/.test(
          pathname,
        ) &&
        method === "GET"
      ) {
        await route.fulfill({
          status: 200,
          contentType: "text/plain; charset=utf-8",
          body: "$ systemctl status nginx\nnginx.service: failed\n$ sudo systemctl restart nginx\n$ curl -fsS localhost/health\nok\n",
        });
        return;
      }
      if (
        /^\/api\/runs\/[^/]+\/artifacts\/[^/]+\/content$/.test(pathname) &&
        method === "GET"
      ) {
        await route.fulfill({
          status: 200,
          contentType: "text/plain; charset=utf-8",
          body: '{"version":2,"width":120,"height":30,"timestamp":1783670400,"env":{"TERM":"xterm-256color"}}\n[0.05,"o","$ "]\n[0.1,"i","systemctl status nginx\\r"]\n[0.2,"o","systemctl status nginx\\r\\n"]\n',
        });
        return;
      }
      if (
        /^\/api\/admin\/runs\/[^/]+\/artifacts\/[^/]+\/content$/.test(
          pathname,
        ) &&
        method === "GET"
      ) {
        await route.fulfill({
          status: 200,
          contentType: "text/plain; charset=utf-8",
          body: '{"version":2,"width":120,"height":30,"timestamp":1783670400,"env":{"TERM":"xterm-256color"}}\n[0.05,"o","$ "]\n[0.1,"i","systemctl status nginx\\r"]\n[0.2,"o","systemctl status nginx\\r\\n"]\n',
        });
        return;
      }

      if (pathname === "/api/organizations" && method === "GET") {
        await json(route, {
          organizations: server.state.organizations,
          creation: server.state.organizationCreation,
        });
        return;
      }
      if (pathname === "/api/organizations" && method === "POST") {
        const body = await requestBody(route);
        const organization = {
          id: "org-new",
          name: String(body.name ?? "New organization"),
          slug: "new-organization-ab12cd",
          role: "owner",
          memberCount: 1,
          createdAt: FIXED_NOW,
        };
        server.state.organizations.push(organization);
        await json(route, { organization }, 201);
        return;
      }
      const organizationId = segment(
        pathname,
        /^\/api\/organizations\/([^/]+)$/,
      );
      if (organizationId && method === "GET") {
        await json(route, { organization: server.state.organizationDetail });
        return;
      }
      if (organizationId && method === "PATCH") {
        const body = await requestBody(route);
        if (typeof body.name === "string") {
          server.state.organizationDetail.name = body.name;
        }
        await json(route, { organization: server.state.organizationDetail });
        return;
      }
      if (organizationId && method === "DELETE") {
        await noContent(route);
        return;
      }
      if (
        /^\/api\/organizations\/[^/]+\/members\/[^/]+$/.test(pathname) &&
        (method === "DELETE" || method === "PATCH")
      ) {
        await noContent(route);
        return;
      }
      if (
        /^\/api\/organizations\/[^/]+\/assignments$/.test(pathname) &&
        method === "GET"
      ) {
        await json(route, { assignments: server.state.assignments });
        return;
      }
      if (
        /^\/api\/organizations\/[^/]+\/assignments$/.test(pathname) &&
        method === "POST"
      ) {
        await json(
          route,
          { assignment: server.state.assignments[0] ?? null },
          201,
        );
        return;
      }
      if (
        /^\/api\/organizations\/[^/]+\/assignments\/[^/]+$/.test(pathname) &&
        method === "DELETE"
      ) {
        await noContent(route);
        return;
      }
      if (
        /^\/api\/organizations\/[^/]+\/progress$/.test(pathname) &&
        method === "GET"
      ) {
        await json(route, { progress: server.state.progress });
        return;
      }
      if (
        /^\/api\/organizations\/[^/]+\/(transfer-ownership|leave)$/.test(
          pathname,
        ) &&
        method === "POST"
      ) {
        await noContent(route);
        return;
      }
      if (
        /^\/api\/organizations\/[^/]+\/courses$/.test(pathname) &&
        method === "GET"
      ) {
        await json(
          route,
          courseCatalogResponse(
            server.state.organizationCourseCatalog,
            server.state.capacityPressure,
            server.state.resourceCapacity,
          ),
        );
        return;
      }
      const organizationCourseLectureComplete = courseLecturePath(
        pathname,
        /^\/api\/organizations\/([^/]+)\/courses\/([^/]+)\/lectures\/([^/]+)\/complete$/,
      );
      if (organizationCourseLectureComplete && method === "POST") {
        const scope = url.searchParams.get("scope");
        if (scope !== "public" && scope !== "private") {
          await json(route, { error: "scope must be public or private" }, 400);
          return;
        }
        const result = completeFixtureCourseLecture(
          organizationScopedCourses(
            server.state.organizationCourseCatalog,
            organizationCourseLectureComplete.organizationId ?? "",
            scope,
          ),
          organizationCourseLectureComplete.courseId,
          organizationCourseLectureComplete.lectureId,
        );
        if (!result) {
          await json(route, { error: "lecture not found" }, 404);
        } else if ("linked" in result) {
          await json(
            route,
            { error: "only theory lectures can be completed directly" },
            400,
          );
        } else if (result.locked) {
          await json(
            route,
            {
              error: "complete the required lecture first",
              code: "course_lecture_locked",
              blockedBy: result.blockedBy,
            },
            409,
          );
        } else {
          await json(route, result.detail);
        }
        return;
      }
      const organizationCourseLecture = courseLecturePath(
        pathname,
        /^\/api\/organizations\/([^/]+)\/courses\/([^/]+)\/lectures\/([^/]+)$/,
      );
      if (organizationCourseLecture && method === "GET") {
        const scope = url.searchParams.get("scope");
        if (scope !== "public" && scope !== "private") {
          await json(route, { error: "scope must be public or private" }, 400);
          return;
        }
        const result = courseLectureDetail(
          organizationScopedCourses(
            server.state.organizationCourseCatalog,
            organizationCourseLecture.organizationId ?? "",
            scope,
          ),
          organizationCourseLecture.courseId,
          organizationCourseLecture.lectureId,
        );
        if (!result) {
          await json(route, { error: "lecture not found" }, 404);
        } else if (result.locked) {
          await json(
            route,
            {
              error: "complete the required lecture first",
              code: "course_lecture_locked",
              blockedBy: result.blockedBy,
            },
            409,
          );
        } else {
          await json(route, result.detail);
        }
        return;
      }
      if (
        /^\/api\/organizations\/[^/]+\/runners$/.test(pathname) &&
        method === "GET"
      ) {
        await json(route, { runners: server.state.organizationRunners });
        return;
      }
      if (
        /^\/api\/organizations\/[^/]+\/sso$/.test(pathname) &&
        method === "GET"
      ) {
        await json(route, { provider: server.state.organizationOidc });
        return;
      }
      // Scenario sources stay dark: no flag and no binding hide the card.
      if (
        /^\/api\/organizations\/[^/]+\/scenario-source$/.test(pathname) &&
        method === "GET"
      ) {
        await json(route, { enabled: false, appSlug: null, source: null });
        return;
      }
      if (
        /^\/api\/admin\/organizations\/[^/]+\/sso-policy$/.test(pathname) &&
        method === "PUT"
      ) {
        const body = await requestBody(route);
        const allowExternalEmailSignups = body.allowExternalEmailSignups === true;
        server.state.organizationOidc = {
          ...server.state.organizationOidc,
          allowExternalEmailSignups,
        };
        server.state.adminOrganizations = server.state.adminOrganizations.map(
          (entry) =>
            entry.oidc
              ? {
                  ...entry,
                  oidc: {
                    ...(entry.oidc as Record<string, unknown>),
                    allowExternalEmailSignups,
                  },
                }
              : entry,
        );
        await json(route, { provider: server.state.organizationOidc });
        return;
      }

      if (pathname === "/api/servers" && method === "GET") {
        await json(route, {
          placement: "platform",
          installerCommand: "curl -fsSL https://intar.dev/install.sh | sudo sh",
          servers: [],
          enrollments: [],
        });
        return;
      }
      if (pathname === "/api/profile/ssh-keys" && method === "GET") {
        await json(route, { keys: server.state.sshKeys });
        return;
      }
      if (pathname === "/api/profile/ssh-keys" && method === "POST") {
        const key = {
          id: "key-new",
          label: "New key",
          keyType: "ssh-ed25519",
          comment: null,
          publicKeyOpenssh: "ssh-ed25519 test-only",
          fingerprintSha256: "SHA256:TestOnly",
          createdAt: FIXED_NOW,
        };
        server.state.sshKeys.push(key);
        await json(route, { key }, 201);
        return;
      }
      if (
        /^\/api\/profile\/ssh-keys\/[^/]+$/.test(pathname) &&
        method === "DELETE"
      ) {
        const keyId = decodeURIComponent(pathname.split("/").pop() ?? "");
        server.state.sshKeys = server.state.sshKeys.filter(
          (key) => key.id !== keyId,
        );
        await json(route, { deleted: true });
        return;
      }

      if (pathname === "/api/admin/runs" && method === "GET") {
        const cursor = url.searchParams.get("cursor");
        if (cursor === "invalid") {
          await json(route, { error: "cursor is invalid" }, 400);
          return;
        }
        await json(route, adminRunArchive(server.state));
        return;
      }
      const adminRunId = segment(pathname, /^\/api\/admin\/runs\/([^/]+)$/);
      if (adminRunId && method === "GET") {
        const run = fleetArchiveDetail(server.state, adminRunId);
        if (!run) {
          await json(route, { error: "archived run not found" }, 404);
          return;
        }
        await json(route, { run });
        return;
      }
      if (adminRunId && method === "DELETE") {
        const hostRuns = server.state.hostRuns as {
          archivedRuns?: FixtureRecord[];
        };
        hostRuns.archivedRuns = records(hostRuns.archivedRuns).filter(
          (run) => run.id !== adminRunId,
        );
        await noContent(route, { "cache-control": "private, no-store" });
        return;
      }
      const fleetDetailRunId = segment(
        pathname,
        /^\/api\/admin\/fleet-snapshot\/runs\/([^/]+)$/,
      );
      if (fleetDetailRunId && method === "GET") {
        const run = fleetArchiveDetail(server.state, fleetDetailRunId);
        if (!run) {
          await json(route, { error: "archived run not found" }, 404);
          return;
        }
        await json(route, { run });
        return;
      }
      if (pathname === "/api/admin/fleet-snapshot" && method === "GET") {
        const requestedOffset = url.searchParams.get("archiveOffset");
        const archiveOffset =
          requestedOffset === null || requestedOffset === ""
            ? 0
            : /^\d+$/.test(requestedOffset)
              ? Number(requestedOffset)
              : null;
        if (archiveOffset === null || !Number.isSafeInteger(archiveOffset)) {
          await json(route, { error: "archiveOffset must be a non-negative integer" }, 400);
          return;
        }
        await json(
          route,
          fleetSnapshot(
            server.state,
            archiveOffset,
            url.searchParams.get("includeArchiveSummaries") !== "0",
          ),
        );
        return;
      }
      if (pathname === "/api/admin/registry-usage" && method === "GET") {
        const usage: HeliopolisUsage = {
          stored: 187_904_819_200,
          images: {
            [`sha256:${"a".repeat(64)}`]: 3_435_973_837,
            [`sha256:${"b".repeat(64)}`]: 2_147_483_648,
            [`sha256:${"c".repeat(64)}`]: 1_288_490_189,
          },
        };
        await json(route, { usage });
        return;
      }
      if (pathname === "/api/servers/enrollments" && method === "POST") {
        await json(route, {
          hostId: "host-enrolled",
          enrollmentToken: "test-only-enrollment-token",
          expiresAt: FIXED_NOW + 15 * 60_000,
        }, 201);
        return;
      }
      const revokeHostId = segment(
        pathname,
        /^\/api\/admin\/hosts\/([^/]+)\/revoke$/,
      );
      if (revokeHostId && method === "POST") {
        const host = server.state.hosts.find(
          (candidate) => candidate.id === revokeHostId,
        );
        if (!host) {
          await json(route, { error: "Host not found" }, 404);
          return;
        }
        host.disabled = true;
        await json(route, { ok: true, hostId: revokeHostId, accessRevoked: true }, 202);
        return;
      }

      if (pathname === "/api/admin/scenario-source" && method === "GET") {
        await json(route, {
          enabled: false,
          configured: false,
          appSlug: null,
          source: null,
        });
        return;
      }
      if (pathname === "/api/admin/scenario-revisions" && method === "GET") {
        await json(route, { scenarios: server.state.scenarioRevisions });
        return;
      }
      const revisionScenarioId = segment(
        pathname,
        /^\/api\/admin\/scenario-revisions\/([^/]+\/[^/]+)$/,
      );
      // Only a read: the route has no POST any more (#494).
      if (revisionScenarioId && method === "GET") {
        const scenario = server.state.scenarioRevisions.find(
          (candidate) => candidate.id === revisionScenarioId,
        );
        if (!scenario) {
          await json(route, { error: "scenario not found", code: "scenario_not_found" }, 404);
          return;
        }
        await json(route, { scenario });
        return;
      }
      if (pathname === "/api/admin/machine-builds" && method === "GET") {
        await json(route, { builds: server.state.machineBuilds });
        return;
      }
      if (/^\/api\/admin\/machine-builds\/[^/]+\/log$/.test(pathname) && method === "GET") {
        await route.fulfill({
          status: 200,
          contentType: "text/plain; charset=utf-8",
          body: "builder: downloading bundle\nbuilder: converting image\nbuilder: done\n",
        });
        return;
      }
      if (pathname === "/api/admin/signups" && method === "GET") {
        await json(route, adminSignupStatus(server.state.signups));
        return;
      }
      if (pathname === "/api/admin/signups" && method === "PUT") {
        const body = await requestBody(route);
        const limit = body.limit;
        if (
          typeof limit !== "number" ||
          !Number.isSafeInteger(limit) ||
          limit < 0 ||
          limit > 1_000_000
        ) {
          await json(
            route,
            {
              error: "The sign-up limit must be a whole number from 0 to 1,000,000",
              code: "signup_limit_invalid",
            },
            400,
          );
          return;
        }
        if (body.expectedVersion !== server.state.signups.version) {
          server.expectedSignupLimitConflicts += 1;
          await json(
            route,
            {
              error: "The limit changed in another session. Review it and save again.",
              code: "signups_stale_version",
            },
            409,
          );
          return;
        }
        server.state.signups = {
          ...server.state.signups,
          limit,
          version: server.state.signups.version + 1,
          updatedAt: FIXED_NOW,
        };
        await json(route, adminSignupStatus(server.state.signups));
        return;
      }
      if (pathname === "/api/admin/organizations" && method === "GET") {
        await json(route, {
          organizations: server.state.adminOrganizations,
        });
        return;
      }

      server.unhandled.push(signature);
      await json(
        route,
        { error: `Unhandled deterministic UI fixture: ${signature}` },
        501,
      );
    },
  };

  return server;
}
