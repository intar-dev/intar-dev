import { env } from "cloudflare:workers";
import { and, eq, isNotNull, max } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import { agentHosts, courseBadges, courseUnitCompletions, scenarioRuns, user } from "@/db/schema";
import { appError } from "@/lib/app-error";
import {
  listCourseCatalogForUser,
  PUBLIC_COURSE_CATALOG_SCOPE,
} from "@/lib/course-catalogs";
import {
  bakeBadge,
  type Credential,
  OB_CONTEXT,
  type Profile,
  publicKeyMultibase,
  signCredential,
  type SignedCredential,
} from "@/lib/openbadges";

export const BADGE_KEY_ID = "key-ed25519";

function baseUrl(): string {
  return (env.BETTER_AUTH_URL ?? "http://localhost:4321").replace(/\/+$/, "");
}

export const badgeUrls = {
  issuer: () => `${baseUrl()}/api/public/badges/issuer`,
  key: () => `${baseUrl()}/api/public/badges/keys/${BADGE_KEY_ID}`,
  credential: (id: string) => `${baseUrl()}/api/public/badges/${id}`,
  image: (id: string) => `${baseUrl()}/api/public/badges/${id}/image`,
  page: (id: string) => `${baseUrl()}/badges/${id}`,
};

export function issuerProfile(): Profile {
  return {
    id: badgeUrls.issuer(),
    type: ["Profile"],
    name: "intar",
    url: baseUrl(),
    description: "Hands-on courses that end in real systems to repair.",
    image: { id: `${baseUrl()}/favicon.svg`, type: "Image" },
  };
}

/**
 * The issuer document served at `issuer.id`. It is the controller of the
 * signing key, and verifiers accept the proof only if it lists the key.
 */
// The DID context defines `assertionMethod` at the top level; the VC context
// defines it only inside a proof.
export const ISSUER_DOCUMENT_CONTEXT = [...OB_CONTEXT, "https://www.w3.org/ns/did/v1"];

export function issuerDocument() {
  return { "@context": ISSUER_DOCUMENT_CONTEXT, ...issuerProfile(), assertionMethod: [badgeUrls.key()] };
}

/** The signing key; while OPENBADGES_ED25519_SEED is unset, badges answer 503. */
export async function badgeKey() {
  const seedHex = env.OPENBADGES_ED25519_SEED?.trim();
  if (!seedHex) {
    throw appError(503, "badges_unavailable", "badges are not configured");
  }
  return {
    seedHex,
    verificationMethod: badgeUrls.key(),
    publicKeyMultibase: await publicKeyMultibase(seedHex),
    issuerDocument: issuerDocument(),
  };
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function findCourseBadgeId(
  db: DrizzleD1Database,
  userId: string,
  courseId: string,
): Promise<string | null> {
  const [row] = await db
    .select({ id: courseBadges.id })
    .from(courseBadges)
    .where(
      and(
        eq(courseBadges.userId, userId),
        eq(courseBadges.scopeKey, PUBLIC_COURSE_CATALOG_SCOPE),
        eq(courseBadges.courseId, courseId),
      ),
    )
    .limit(1);
  return row?.id ?? null;
}

/**
 * The lab lectures of a public course the user solved in a run intar can vouch
 * for: one on intar's own servers, of the scenario the lecture uses now. A
 * local desktop run, or one on a learner's or an organization's server,
 * reports its own checks, so it counts as progress but never toward a badge.
 * This reads the runs, not the completion rows: a lecture's first completion
 * is kept forever, so a lab first done locally can still earn the badge by a
 * later run on intar's servers.
 */
async function verifiedLabLectureIds(
  db: DrizzleD1Database,
  userId: string,
  courseId: string,
  labs: { lectureId: string; scenarioId: string | null }[],
): Promise<Set<string>> {
  const rows = await db
    .selectDistinct({ lectureId: scenarioRuns.lectureId, scenarioId: scenarioRuns.scenarioId })
    .from(scenarioRuns)
    .innerJoin(agentHosts, eq(agentHosts.id, scenarioRuns.hostId))
    .where(
      and(
        eq(scenarioRuns.userId, userId),
        eq(scenarioRuns.courseScopeKey, PUBLIC_COURSE_CATALOG_SCOPE),
        eq(scenarioRuns.courseId, courseId),
        eq(scenarioRuns.state, "completed"),
        isNotNull(scenarioRuns.solvedAt),
        eq(scenarioRuns.runtime, "platform"),
        eq(agentHosts.scope, "platform"),
      ),
    );
  const solved = new Set(rows.map((row) => `${row.lectureId}\n${row.scenarioId}`));
  return new Set(
    labs
      .filter((lab) => solved.has(`${lab.lectureId}\n${lab.scenarioId}`))
      .map((lab) => lab.lectureId),
  );
}

/**
 * Issues the badge for a public course whose every lecture the user completed,
 * every lab among them on intar's servers.
 * A second claim returns the badge already issued.
 */
export async function claimCourseBadge(input: {
  db: DrizzleD1Database;
  userId: string;
  courseId: string;
}): Promise<string> {
  const { db, userId, courseId } = input;
  const existing = await findCourseBadgeId(db, userId, courseId);
  if (existing) return existing;

  const { courses } = await listCourseCatalogForUser({ db, userId, organizationId: null });
  const course = courses.find(
    (candidate) => candidate.organizationId === null && candidate.courseId === courseId,
  );
  if (!course) throw appError(404, "course_not_found", "course not found");
  if (
    course.lectures.length === 0 ||
    course.lectures.some((lecture) => lecture.state !== "completed")
  ) {
    throw appError(409, "course_not_completed", "complete every lecture first");
  }
  const labs = course.lectures.filter((lecture) => lecture.scenarioId !== null);
  if (labs.length > 0) {
    const verified = await verifiedLabLectureIds(db, userId, courseId, labs);
    if (labs.some((lab) => !verified.has(lab.lectureId))) {
      throw appError(
        409,
        "course_labs_unverified",
        "finish every lab in a run on intar's servers to earn the badge",
      );
    }
  }

  const key = await badgeKey();
  const [recipient] = await db
    .select({ email: user.email })
    .from(user)
    .where(eq(user.id, userId))
    .limit(1);
  const [completion] = await db
    .select({ at: max(courseUnitCompletions.completedAt) })
    .from(courseUnitCompletions)
    .where(
      and(
        eq(courseUnitCompletions.userId, userId),
        eq(courseUnitCompletions.scopeKey, PUBLIC_COURSE_CATALOG_SCOPE),
        eq(courseUnitCompletions.courseId, courseId),
      ),
    );
  if (!recipient) throw appError(404, "user_not_found", "user not found");
  const issuedAt = completion?.at ?? Date.now();

  // The credential is public, so the recipient is a salted email hash, never
  // the address itself.
  const salt = crypto.randomUUID();
  const email = recipient.email.trim().toLowerCase();
  const id = crypto.randomUUID();
  const issuer = issuerProfile();
  const coursePage = `${baseUrl()}/catalog/${encodeURIComponent(courseId)}`;
  const credential: Credential = {
    "@context": OB_CONTEXT,
    id: badgeUrls.credential(id),
    type: ["VerifiableCredential", "OpenBadgeCredential"],
    name: `${course.title} on intar`,
    issuer,
    validFrom: new Date(issuedAt).toISOString(),
    credentialSubject: {
      type: ["AchievementSubject"],
      identifier: [
        {
          type: "IdentityObject",
          hashed: true,
          identityHash: `sha256$${await sha256Hex(email + salt)}`,
          identityType: "emailAddress",
          salt,
        },
      ],
      achievement: {
        id: coursePage,
        type: ["Achievement"],
        name: course.title,
        description: course.summary || `Completed the intar course ${course.title}.`,
        criteria: {
          id: coursePage,
          narrative: `Completed every lecture and lab of the intar course "${course.title}".`,
        },
        image: { id: badgeUrls.image(id), type: "Image", caption: `${course.title} badge` },
        creator: issuer,
      },
    },
    evidence: [
      { id: coursePage, type: ["Evidence"], name: course.title, ...(course.summary && { description: course.summary }) },
    ],
  };

  const signed = await signCredential(credential, key);
  await db
    .insert(courseBadges)
    .values({
      id,
      userId,
      scopeKey: PUBLIC_COURSE_CATALOG_SCOPE,
      courseId,
      courseTitle: course.title,
      issuedAt,
      credential: signed,
    })
    .onConflictDoNothing();
  // A concurrent claim may have won the unique index.
  return (await findCourseBadgeId(db, userId, courseId)) ?? id;
}

export async function loadCourseBadge(db: DrizzleD1Database, id: string) {
  const [row] = await db
    .select({
      id: courseBadges.id,
      courseId: courseBadges.courseId,
      courseTitle: courseBadges.courseTitle,
      issuedAt: courseBadges.issuedAt,
      credential: courseBadges.credential,
      recipientName: user.name,
      recipientUsername: user.displayUsername,
    })
    .from(courseBadges)
    .innerJoin(user, eq(user.id, courseBadges.userId))
    .where(eq(courseBadges.id, id))
    .limit(1);
  if (!row) throw appError(404, "badge_not_found", "badge not found");
  return row;
}

function escapeXml(value: string): string {
  return value.replace(/[<>&"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

/** Wraps the title into at most three lines of about 18 characters. */
function titleLines(title: string): string[] {
  const lines: string[] = [];
  for (const word of title.split(/\s+/).filter(Boolean)) {
    const last = lines.at(-1);
    if (last !== undefined && `${last} ${word}`.length <= 18) lines[lines.length - 1] = `${last} ${word}`;
    else lines.push(word);
  }
  if (lines.length > 3) lines.splice(2, lines.length - 2, `${lines.slice(2).join(" ").slice(0, 16)}…`);
  return lines;
}

export function badgeSvg(courseTitle: string): string {
  const lines = titleLines(courseTitle);
  const top = 300 - ((lines.length - 1) * 46) / 2;
  const text = lines
    .map(
      (line, i) =>
        `<text x="300" y="${top + i * 46}" font-size="40" font-weight="700" fill="#1f1a14" text-anchor="middle" dominant-baseline="middle">${escapeXml(line)}</text>`,
    )
    .join("\n  ");
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 600 600" width="600" height="600" font-family="Inter, system-ui, sans-serif">
  <defs><linearGradient id="g" x1="0" x2="1" y1="0" y2="1"><stop offset="0" stop-color="#ee2540"/><stop offset="1" stop-color="#ffb001"/></linearGradient></defs>
  <circle cx="300" cy="300" r="296" fill="url(#g)"/>
  <circle cx="300" cy="300" r="236" fill="#f9f5ee"/>
  <text x="300" y="150" font-size="34" font-weight="800" fill="#c74700" text-anchor="middle" letter-spacing="6">INTAR</text>
  ${text}
  <text x="300" y="462" font-size="24" font-weight="600" fill="#c74700" text-anchor="middle" letter-spacing="3">COURSE COMPLETED</text>
</svg>`;
}

export function bakedBadgeSvg(badge: { courseTitle: string; credential: SignedCredential }): string {
  return bakeBadge(badgeSvg(badge.courseTitle), badge.credential);
}
