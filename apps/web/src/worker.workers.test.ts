/// <reference types="@cloudflare/vitest-plugin/types" />

import { env } from "cloudflare:workers";
import { drizzle } from "drizzle-orm/d1";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  oauthAccessToken,
  oauthClient,
  oauthRefreshToken,
  session,
} from "@/db/schema";
import { createFixtureMember } from "@/test/account-fixtures";
import { resetD1Database } from "@/test/d1-migrations";

vi.mock("@astrojs/cloudflare/handler", () => ({ handle: vi.fn() }));

import worker from "./worker";

const DAY_MS = 24 * 60 * 60_000;
const TABLES = ["oauth_access_token", "oauth_refresh_token", "session"];

describe("daily purge of expired credentials", () => {
  afterEach(() => vi.restoreAllMocks());
  beforeEach(async () => {
    await resetD1Database();
    await createFixtureMember({ d1: env.DB, userId: "member" });
    const db = drizzle(env.DB);
    await db.insert(oauthClient).values({
      id: "client-row",
      clientId: "client",
      redirectUris: ["http://127.0.0.1/callback"],
    });
    for (const [id, age] of [["old", 8], ["recent", 6]] as const) {
      const expiresAt = new Date(Date.now() - age * DAY_MS);
      await db.insert(session).values({
        id, token: id, userId: "member", expiresAt, updatedAt: expiresAt,
      });
      const token = {
        id, token: id, clientId: "client", sessionId: id, userId: "member",
        scopes: ["offline_access"], expiresAt,
      };
      await db.insert(oauthRefreshToken).values(token);
      await db.insert(oauthAccessToken).values({ ...token, refreshId: id });
    }
  });

  it("deletes only what expired over a week ago", async () => {
    await runCron("03:17");
    for (const table of TABLES) expect(await ids(table)).toEqual(["recent"]);
  });

  it("runs at no other minute", async () => {
    await runCron("03:16");
    for (const table of TABLES) {
      expect(await ids(table)).toEqual(["old", "recent"]);
    }
  });

  it("logs a failed purge instead of failing the cron", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    await env.DB.prepare(
      `CREATE TRIGGER refuse_purge BEFORE DELETE ON session
       BEGIN SELECT RAISE(ABORT, 'refused'); END`,
    ).run();
    try {
      await runCron("03:17");
    } finally {
      await env.DB.prepare("DROP TRIGGER refuse_purge").run();
    }
    expect(logged).toHaveBeenCalledWith(
      expect.stringContaining("expired_credential_purge_failed"),
    );
  });
});

async function runCron(time: string): Promise<void> {
  await worker.scheduled(
    { scheduledTime: Date.parse(`2026-12-22T${time}:00Z`) } as ScheduledController,
    env,
  );
}

async function ids(table: string): Promise<string[]> {
  const { results } = await env.DB.prepare(
    `SELECT id FROM ${table} ORDER BY id`,
  ).all<{ id: string }>();
  return results.map((row) => row.id);
}
