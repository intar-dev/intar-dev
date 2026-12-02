/// <reference types="@cloudflare/vitest-plugin/types" />

import { env } from "cloudflare:workers";
import { drizzle } from "drizzle-orm/d1";
import { beforeEach, describe, expect, it } from "vitest";
import { KINO_CONFIG_MEDIA_TYPE } from "@/control-plane/image-registry/push";
import { readLocalRunGrant } from "@/control-plane/image-registry/oci";
import { member, organization, user } from "@/db/schema";
import { hashStoredOAuthToken } from "@/lib/auth";
import { DESKTOP_OAUTH_CLIENT_ID } from "@/lib/desktop-channel";
import { workshopBundleRequest } from "@/lib/workshop";
import { ensureFixtureMember } from "@/test/account-fixtures";
import { resetD1Database } from "@/test/d1-migrations";
import desktopClientSeed from "../../seeds/desktop-oauth-client.sql?raw";
import {
  HINT_BODY, KINO, LEARNER, ORIGIN, SOLUTION, STRANGER, machineImage, revisionDoc, seedScenario, specBlob, store,
} from "./scenario-runs/revision-test-fixtures";

const ORG = "org-acme";
let allow = true;
const channelEnv = {
  ...env,
  ACCESS_INVITE_RATE_LIMITER: { limit: async () => ({ success: allow }) },
} as unknown as Cloudflare.Env;

describe("the workshop bundle", () => {
  let images: Record<string, string>;
  let specs: Record<string, string>;

  async function token(id: string, userId: string): Promise<string> {
    const secret = `secret-${id}-0123456789abcdef`;
    await env.DB.prepare(
      `INSERT INTO oauth_access_token (id, token, client_id, user_id, expires_at, scopes)
       VALUES (?1, ?2, ?3, ?4, 9999999999999, '["offline_access","local-runs"]')`,
    ).bind(id, await hashStoredOAuthToken(secret), DESKTOP_OAUTH_CLIENT_ID, userId).run();
    return secret;
  }
  type Pick = { organizationId: string | null; courseId: string; lectureId: string };
  const ORG_LAB: Pick = { organizationId: ORG, courseId: "course", lectureId: "web" };
  const PUBLIC_LAB: Pick = { organizationId: null, courseId: "course", lectureId: "public" };
  const bundle = (secret: string, lectures: Pick[] = [ORG_LAB], arch = "x86_64") =>
    workshopBundleRequest(new Request(`${ORIGIN}/api/local/workshop`, {
      method: "POST",
      headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
      body: JSON.stringify({ title: "Friday", arch, lectures }),
    }), channelEnv);
  const pull = (userId: string, image: string) =>
    readLocalRunGrant(env, userId, { kind: "machines", image }, true, image);

  beforeEach(async () => {
    allow = true;
    await resetD1Database();
    const db = drizzle(env.DB);
    for (const id of [LEARNER, STRANGER]) {
      await db.insert(user).values({ id, name: id, email: `${id}@example.test` });
      await ensureFixtureMember({ d1: env.DB, userId: id });
    }
    await env.DB.prepare(desktopClientSeed).run();
    await db.insert(organization).values({ id: ORG, name: "Acme", slug: "acme", createdAt: new Date() });
    await db.insert(member).values([
      { id: "m-admin", organizationId: ORG, userId: LEARNER, role: "admin", createdAt: new Date() },
      { id: "m-member", organizationId: ORG, userId: STRANGER, role: "member", createdAt: new Date() },
    ]);
    expect(await store("application/vnd.intar.kino.v1", KINO_CONFIG_MEDIA_TYPE, { guest_contract: 3, version: "run-test" },
      [["application/octet-stream", "kino binary"]])).toBe(KINO);
    images = { web: await machineImage("web"), client: await machineImage("client") };
    specs = { web: await specBlob("web"), client: await specBlob("client") };
    await seedScenario("acme/web", ORG, revisionDoc(images, specs));
  });

  it("gives an organization admin its own lab with everything it boots from", async () => {
    const response = await bundle(await token("admin", LEARNER));
    expect(response.status).toBe(200);
    const body = await response.json() as {
      course: { title: string; lectures: Array<{ lectureId: string; courseTitle: string; lab: {
        scenarioId: string; solution: string; tasks: Array<{ hints: Array<{ body: string }> }>;
        machines: Array<{ name: string; image: string; spec: string; kino: string; peers: string[] }>;
      } | null }> };
    };
    expect(body.course.title).toBe("Friday");
    const [lecture] = body.course.lectures;
    expect(lecture).toMatchObject({ lectureId: "1", courseTitle: "Course" });
    expect(lecture?.lab?.scenarioId).toBe("acme/web");
    expect(lecture?.lab?.solution).toBe(SOLUTION);
    expect(lecture?.lab?.tasks[0]?.hints[0]?.body).toBe(HINT_BODY);
    for (const machine of lecture?.lab?.machines ?? []) {
      expect(machine).toMatchObject({ image: images[machine.name], spec: specs[machine.name], kino: KINO });
    }

    // The host may now pull exactly those digests, and nobody else may.
    expect(await pull(LEARNER, images.web!)).not.toBeNull();
    expect(await pull(STRANGER, images.web!)).toBeNull();
    // Only while they are an admin of the organization, and the grant lasts.
    await env.DB.prepare("UPDATE member SET role = 'member' WHERE id = 'm-admin'").run();
    expect(await pull(LEARNER, images.web!)).toBeNull();
    await env.DB.prepare("UPDATE member SET role = 'owner' WHERE id = 'm-admin'").run();
    expect(await pull(LEARNER, images.web!)).not.toBeNull();
    // Only while the lab is enabled and still in the course it came from.
    await env.DB.prepare("UPDATE scenarios SET enabled = 0 WHERE id = 'acme/web'").run();
    expect(await pull(LEARNER, images.web!)).toBeNull();
    await env.DB.prepare("UPDATE scenarios SET enabled = 1 WHERE id = 'acme/web'").run();
    expect(await pull(LEARNER, images.web!)).not.toBeNull();
    await env.DB.prepare(
      `UPDATE course_catalogs SET catalog_json = json_set(catalog_json, '$.courses[0].lectures[0].scenarioId', 'acme/other')
        WHERE organization_id = ?1`,
    ).bind(ORG).run();
    expect(await pull(LEARNER, images.web!)).toBeNull();
    await env.DB.prepare(
      `UPDATE course_catalogs SET catalog_json = json_set(catalog_json, '$.courses[0].lectures[0].scenarioId', 'acme/web')
        WHERE organization_id = ?1`,
    ).bind(ORG).run();
    await env.DB.prepare("UPDATE workshop_grants SET expires_at = 1").run();
    expect(await pull(LEARNER, images.web!)).toBeNull();
  });

  it("lets anyone host the public catalog, and only its public labs", async () => {
    await seedScenario("intar/public", null, revisionDoc(images, specs));
    // A plain member, and nobody's admin: the public catalog is theirs to host.
    const member = await token("member", STRANGER);
    const response = await bundle(member, [PUBLIC_LAB]);
    expect(response.status).toBe(200);
    const body = await response.json() as { course: { lectures: Array<{ lab: { scenarioId: string } | null }> } };
    expect(body.course.lectures[0]?.lab?.scenarioId).toBe("intar/public");
    expect(await pull(STRANGER, images.web!)).not.toBeNull();
    // Their organization's catalog is not: the whole request is refused.
    expect((await bundle(member, [PUBLIC_LAB, ORG_LAB])).status).toBe(404);
    // A public grant holds only while the lab stays public, enabled, and in
    // the public catalog's course.
    expect((await bundle(member, [PUBLIC_LAB])).status).toBe(200);
    await env.DB.prepare("UPDATE scenarios SET organization_id = ?1 WHERE id = 'intar/public'").bind(ORG).run();
    expect(await pull(STRANGER, images.web!)).toBeNull();
    await env.DB.prepare("UPDATE scenarios SET organization_id = NULL WHERE id = 'intar/public'").run();
    expect(await pull(STRANGER, images.web!)).not.toBeNull();
    await env.DB.prepare(
      `UPDATE course_catalogs SET catalog_json = json_set(catalog_json, '$.courses[0].lectures[0].scenarioId', 'intar/other')
        WHERE organization_id IS NULL`,
    ).run();
    expect(await pull(STRANGER, images.web!)).toBeNull();
  });

  it("refuses an organization's own lab in the public catalog", async () => {
    // The public catalog names a lab that is the organization's: nobody may host it from there.
    await env.DB.prepare(
      `INSERT INTO course_catalogs (scope_key, organization_id, source_revision, catalog_json)
       VALUES ('public', NULL, 'test', json(?1))`,
    ).bind(JSON.stringify({ version: 2, courses: [{ courseId: "course", title: "Public", summary: "", bodyMarkdown: "",
      sequential: false, lectures: [{ lectureId: "public", scenarioId: "acme/web", title: "Lab", summary: "",
        bodyMarkdown: "", category: "test", tags: [], estimatedMinutes: 10 }] }] })).run();
    const body = await (await bundle(await token("member", STRANGER), [PUBLIC_LAB])).json() as {
      course: { lectures: Array<{ lab: unknown }> };
    };
    expect(body.course.lectures[0]?.lab).toBeNull();
    expect(await env.DB.prepare("SELECT count(*) AS n FROM workshop_grants").first("n")).toBe(0);
  });

  it("mixes catalogs, serves a lab once, and replaces the host's last preparation", async () => {
    await seedScenario("intar/public", null, revisionDoc(images, specs));
    const admin = await token("admin", LEARNER);
    const response = await bundle(admin, [ORG_LAB, PUBLIC_LAB, ORG_LAB]);
    expect(response.status).toBe(200);
    const body = await response.json() as { course: { lectures: Array<{ lectureId: string; lab: { scenarioId: string } | null }> } };
    expect(body.course.lectures.map((lecture) => [lecture.lectureId, lecture.lab?.scenarioId]))
      .toEqual([["1", "acme/web"], ["2", "intar/public"]]);
    const scopes = await env.DB.prepare("SELECT DISTINCT organization_id FROM workshop_grants ORDER BY 1")
      .all<{ organization_id: string | null }>();
    expect(scopes.results.map((row) => row.organization_id)).toEqual([null, ORG]);
    // The next preparation replaces them all, even with nothing to pull.
    await env.DB.prepare("UPDATE scenarios SET enabled = 0").run();
    expect((await bundle(admin, [ORG_LAB])).status).toBe(200);
    expect(await env.DB.prepare("SELECT count(*) AS n FROM workshop_grants").first("n")).toBe(0);
  });

  it("lets an admin host a public lab their organization's course links", async () => {
    await seedScenario("intar/public", null, revisionDoc(images, specs));
    await env.DB.prepare(
      `UPDATE course_catalogs SET catalog_json = json_set(catalog_json, '$.courses[0].lectures[0].scenarioId', 'intar/public')
        WHERE organization_id = ?1`,
    ).bind(ORG).run();
    const body = await (await bundle(await token("admin", LEARNER))).json() as {
      course: { lectures: Array<{ lab: { scenarioId: string } | null }> };
    };
    expect(body.course.lectures[0]?.lab?.scenarioId).toBe("intar/public");
    expect(await pull(LEARNER, images.web!)).not.toBeNull();
  });

  it("refuses bad requests and unknown lectures", async () => {
    const admin = await token("admin", LEARNER);
    expect((await bundle(admin, [])).status).toBe(400);
    expect((await bundle(admin, Array.from({ length: 51 }, () => ORG_LAB))).status).toBe(400);
    expect((await bundle(admin, [ORG_LAB], "sparc")).status).toBe(409);
    expect((await bundle(admin, [{ ...ORG_LAB, lectureId: "nope" }])).status).toBe(404);
    expect((await bundle(admin, [{ ...ORG_LAB, organizationId: "org-other" }])).status).toBe(404);
  });
});
