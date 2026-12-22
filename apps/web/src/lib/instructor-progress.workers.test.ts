/// <reference types="@cloudflare/vitest-plugin/types" />

import { env } from "cloudflare:workers";
import { drizzle } from "drizzle-orm/d1";
import { expect, it } from "vitest";
import { organization, scenarioAssignments } from "@/db/schema";
import { getOrganizationProgress } from "@/lib/instructor-progress";
import { resetD1Database } from "@/test/d1-migrations";

it("covers an organization with more members than D1 binds parameters", async () => {
  await resetD1Database();
  const db = drizzle(env.DB);
  await db.insert(organization).values({ id: "org", name: "Org", slug: "org", createdAt: new Date(0) });
  await env.DB.batch(Array.from({ length: 101 }, (_, index) => [
    env.DB.prepare("INSERT INTO user (id, name, email) VALUES (?1, ?1, ?1 || '@example.test')").bind(`user-${index}`),
    env.DB.prepare("INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES (?1, 'org', ?1, ?2, 0)")
      .bind(`user-${index}`, index === 0 ? "owner" : "member"),
  ]).flat());
  await db.insert(scenarioAssignments).values({
    id: "assignment", organizationId: "org", scenarioId: "task", assignedBy: "user-0", createdAt: 1,
  });

  const progress = await getOrganizationProgress({ organizationId: "org", userId: "user-0" });
  expect(progress.rows).toHaveLength(101);
  expect(progress.rows.every((row) => row.cells[0]?.status === "not_started")).toBe(true);
});
