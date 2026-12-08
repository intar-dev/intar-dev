/// <reference types="@cloudflare/vitest-plugin/types" />

import { env } from "cloudflare:workers";
import { drizzle } from "drizzle-orm/d1";
import { beforeEach, describe, expect, it } from "vitest";
import { courseCatalogs, courseUnitCompletions, scenarioRuns, user } from "@/db/schema";
import {
  badgeKey,
  bakedBadgeSvg,
  claimCourseBadge,
  loadCourseBadge,
} from "@/lib/course-badges";
import { completePureCourseLectureForUser } from "@/lib/course-catalogs";
import { extractBadge, verifyCredential } from "@/lib/openbadges";
import { resetD1Database } from "@/test/d1-migrations";
import { seedReadyPlatformHost } from "@/lib/scenario-runs/revision-test-fixtures";

const userId = "learner";
const lecture = (lectureId: string) => ({
  lectureId,
  title: lectureId,
  summary: "",
  bodyMarkdown: "",
  category: "test",
  tags: [],
  estimatedMinutes: 5,
});

describe("course badges", () => {
  beforeEach(async () => {
    await resetD1Database();
    const db = drizzle(env.DB);
    await db.insert(user).values({
      id: userId,
      name: "Ada Learner",
      email: "Ada@Example.test",
      emailVerified: true,
      createdAt: new Date(0),
      updatedAt: new Date(0),
    });
    await db.insert(courseCatalogs).values({
      scopeKey: "public",
      organizationId: null,
      sourceRevision: "r1",
      catalogJson: {
        version: 2,
        courses: [
          {
            courseId: "linux",
            title: "Linux <basics> & more",
            summary: "Repair a Linux box; $$ is the shell PID and $& or $\' stay literal.",
            bodyMarkdown: "",
            sequential: true,
            lectures: [lecture("one"), lecture("two")],
          },
          {
            courseId: "labs",
            title: "Labs",
            summary: "",
            bodyMarkdown: "",
            sequential: false,
            lectures: [lecture("theory"), { ...lecture("lab"), scenarioId: "intar/lab" }],
          },
        ],
      },
      createdAt: 1,
      updatedAt: 1,
    });
  });

  it("issues one verifiable badge once every lecture is complete", async () => {
    const db = drizzle(env.DB);
    const claim = () => claimCourseBadge({ db, userId, courseId: "linux" });

    await expect(claim()).rejects.toMatchObject({ status: 409, code: "course_not_completed" });
    await expect(
      claimCourseBadge({ db, userId, courseId: "missing" }),
    ).rejects.toMatchObject({ status: 404 });

    for (const lectureId of ["one", "two"]) {
      await completePureCourseLectureForUser({
        db, userId, organizationId: null, courseId: "linux", lectureId, nowUnixMs: 1_700_000_000_000,
      });
    }
    const badgeId = await claim();
    await expect(claim()).resolves.toBe(badgeId);

    const badge = await loadCourseBadge(db, badgeId);
    expect(badge.recipientName).toBe("Ada Learner");
    expect(badge.credential.validFrom).toBe("2023-11-14T22:13:20.000Z");
    expect(JSON.stringify(badge.credential).toLowerCase()).not.toContain("ada@example.test");
    const [identity] = badge.credential.credentialSubject.identifier;
    const digest = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(`ada@example.test${identity?.salt}`),
    );
    expect(identity?.identityHash).toBe(
      `sha256$${[...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("")}`,
    );

    expect(await verifyCredential(badge.credential, await badgeKey())).toBe(true);
    const svg = bakedBadgeSvg(badge);
    expect(svg).toContain("Linux &#60;basics&#62;");
    expect(extractBadge(svg)).toEqual(badge.credential);
  });

  // A local or self-hosted run reports its own checks, so its lab completion
  // is progress, never a badge: only a solved run on intar's servers of the
  // lecture's current scenario counts, even after the lab was first completed
  // elsewhere (the first completion row is kept forever).
  it("issues a badge for a lab only when an intar-hosted run solved it", async () => {
    const db = drizzle(env.DB);
    await seedReadyPlatformHost("platform-host", []);
    await env.DB.prepare(
      `INSERT INTO agent_hosts (id, user_id, name, scope, role, credential_generation, scenario_enabled, disabled,
          connected, created_at, updated_at)
        VALUES ('own-host', ?1, 'own', 'personal', 'agent', 1, 1, 0, 1, 1, 1)`,
    ).bind(userId).run();
    const runLab = async (
      runId: string,
      hostId: string,
      runtime: "platform" | "local",
      { scenarioId = "intar/lab", solvedAt = 1_000 as number | null } = {},
    ) => {
      await db.insert(scenarioRuns).values({
        runId, userId, organizationId: null, hostId, runtime, scenarioId, scenarioName: "lab",
        courseScopeKey: "public", courseId: "labs", courseTitle: "Labs", lectureId: "lab", lectureTitle: "lab",
        lectureSummary: "", lectureBodyMarkdown: "", lectureOrdinal: 2, lectureCount: 2, title: "lab", tagline: "",
        briefingMarkdown: "", objectivesJson: "[]", difficulty: "easy", estimatedMinutes: 5, tagsJson: [], hintsJson: [],
        solutionMarkdown: "", revealedHintsJson: [], solutionAssisted: false, vmCount: 1, state: "completed",
        stateRank: 1, activeKey: null, stateJson: "{}", solvedAt, completedAt: 1_000, createdAt: 1, updatedAt: 1,
      });
    };
    await runLab("local-run", "platform-host", "local");
    await db.insert(courseUnitCompletions).values([
      { userId, scopeKey: "public", courseId: "labs", lectureId: "theory", completedAt: 1_000 },
      { userId, scopeKey: "public", courseId: "labs", lectureId: "lab", sourceRunId: "local-run", completedAt: 1_000 },
    ]);
    const claim = () => claimCourseBadge({ db, userId, courseId: "labs" });
    const unverified = { status: 409, code: "course_labs_unverified" };

    await expect(claim()).rejects.toMatchObject(unverified);
    await runLab("own-host-run", "own-host", "platform");
    await expect(claim()).rejects.toMatchObject(unverified);
    await runLab("old-scenario-run", "platform-host", "platform", { scenarioId: "intar/old-lab" });
    await expect(claim()).rejects.toMatchObject(unverified);
    await runLab("unsolved-run", "platform-host", "platform", { solvedAt: null });
    await expect(claim()).rejects.toMatchObject(unverified);
    await runLab("intar-run", "platform-host", "platform");
    await expect(claim()).resolves.toEqual(expect.any(String));
  });
});
