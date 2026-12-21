import { and, eq, exists, isNull, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import {
  agentBootstrapTokens, agentHosts,
  runtimeExecutions,
} from "@/db/schema";
import { activeAdministrator } from "@/lib/platform-admin-authority";

/** Invalidate a platform host even if its creator or control socket is gone. */
export async function revokePlatformHost(input: {
  d1: D1Database;
  hostId: string;
  actorUserId: string;
}): Promise<boolean> {
  const db = drizzle(input.d1);
  const now = Date.now();
  const currentAdmin = activeAdministrator(input.actorUserId);
  const revokedHost = exists(db.select({ id: agentHosts.id }).from(agentHosts)
    .where(and(
      eq(agentHosts.id, input.hostId),
      eq(agentHosts.scope, "platform"),
      eq(agentHosts.disabled, true),
      currentAdmin,
    )));
  const [hosts] = await db.batch([
    db.update(agentHosts).set({
      disabled: true,
      scenarioEnabled: false,
      // Repeated cleanup attempts must not create new credential generations.
      credentialGeneration: sql`case when ${agentHosts.disabled} = 0 then ${agentHosts.credentialGeneration} + 1 else ${agentHosts.credentialGeneration} end`,
      connected: false,
      activeSessionId: null,
      disconnectedAt: now,
      updatedAt: now,
    }).where(and(
      eq(agentHosts.id, input.hostId),
      eq(agentHosts.scope, "platform"),
      currentAdmin,
    )).returning({ id: agentHosts.id }),
    db.update(agentBootstrapTokens).set({ revokedAt: now }).where(and(
      eq(agentBootstrapTokens.hostId, input.hostId),
      isNull(agentBootstrapTokens.revokedAt),
      revokedHost,
    )),
    // An execution not yet issued a workload lease needs no grace period.
    // Keep all existing deadlines unchanged, including on repeated requests.
    db.update(runtimeExecutions).set({ leaseExpiresAt: now, updatedAt: now }).where(and(
      eq(runtimeExecutions.hostId, input.hostId),
      isNull(runtimeExecutions.leaseExpiresAt),
      sql`${runtimeExecutions.state} <> 'archived'`,
      revokedHost,
    )),
  ]);
  return hosts.length === 1;
}
