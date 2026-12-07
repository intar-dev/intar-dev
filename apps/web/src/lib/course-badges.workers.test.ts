/// <reference types="@cloudflare/vitest-plugin/types" />

import { env } from "cloudflare:workers";
import { drizzle } from "drizzle-orm/d1";
import { beforeEach, describe, expect, it } from "vitest";
import { courseCatalogs, user } from "@/db/schema";
import {
  badgeKey,
  bakedBadgeSvg,
  claimCourseBadge,
  loadCourseBadge,
} from "@/lib/course-badges";
import { completePureCourseLectureForUser } from "@/lib/course-catalogs";
import { extractBadge, verifyCredential } from "@/lib/openbadges";
import { resetD1Database } from "@/test/d1-migrations";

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
});
