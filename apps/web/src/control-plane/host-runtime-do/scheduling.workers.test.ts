/// <reference types="@cloudflare/vitest-plugin/types" />

import { runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const buildMocks = vi.hoisted(() => ({ maintainMachineBuilds: vi.fn() }));

vi.mock("@/lib/machine-builds", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/machine-builds")>();
  buildMocks.maintainMachineBuilds.mockImplementation(original.maintainMachineBuilds);
  return { ...original, maintainMachineBuilds: buildMocks.maintainMachineBuilds };
});
import {
  testImageDigest,
  desiredRunningVm,
  hostDesiredState,
  seedRun,
  upsertDesiredVm,
  seedHost,
  connectHost,
  sendBridge,
  waitForBridgeMessage,
  runDurableObjectAlarm,
  runNextScheduledAlarm,
  waitForMessageCount,
  waitForHostActualState,
  stateReport,
  env,
  eq,
  drizzle,
  mutateDesiredState,
  resetHostRuntimeTestDatabase,
  sleep,
  type BridgeMessageV9,
  settleHostRuntimeSockets,
} from "./test-fixtures";
import {
  DESIRED_VERSION_LAG_REPUSH_AFTER_MS,
  RUNTIME_ALARM_KEY,
  type SocketAttachment,
} from "./base";
import { agentHosts } from "@/db/schema";

describe("HostRuntimeDO desired-state re-push", () => {
  beforeEach(resetHostRuntimeTestDatabase);
  afterEach(settleHostRuntimeSockets);

  it("re-pushes a lagging desired version from the alarm loop after the dispatch threshold", async () => {
    const { messages, stub, ws } = await connectLaggingHost("host-lag-repush");
    // Run the alarm loop once, just past the threshold since the last dispatch.
    // Waiting in real time instead lets the Durable Object's own alarms fire,
    // so the number of re-pushes would depend on milliseconds between a
    // dispatch and the alarm armed around it.
    const clock = vi
      .spyOn(Date, "now")
      .mockReturnValue(Date.now() + DESIRED_VERSION_LAG_REPUSH_AFTER_MS + 1);
    try {
      expect(await runDurableObjectAlarm(stub)).toBe(true);
    } finally {
      clock.mockRestore();
    }
    expect(await waitForMessageCount(messages, isLaggingVersion, 2, 2_000)).toBe(2);
    ws.close();
  });

  it("re-pushes at the threshold when a fallback alarm armed before the dispatch fires first", async () => {
    const hostId = "host-lag-early-alarm";
    const { messages, stub, ws } = await connectLaggingHost(hostId);
    const lastDispatch = await runInDurableObject(stub, (_instance, state) => {
      const [socket] = state.getWebSockets(`host:${hostId}`);
      return (socket?.deserializeAttachment() as SocketAttachment | null)
        ?.lastDesiredDispatchAtMs;
    });
    if (typeof lastDispatch !== "number") throw new Error("no desired-state dispatch recorded");

    // The wake, hello, and VM-report paths arm a fallback alarm from their own
    // clock reading, which can predate the dispatch it backs up.
    const early = lastDispatch + DESIRED_VERSION_LAG_REPUSH_AFTER_MS - 5;
    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.put(RUNTIME_ALARM_KEY, early);
      await state.storage.setAlarm(early);
    });
    await runNextScheduledAlarm(stub);
    // Short of the threshold it does not re-push, and it re-arms for one tick
    // past the threshold rather than a whole threshold later.
    expect(
      await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm()),
    ).toBe(lastDispatch + DESIRED_VERSION_LAG_REPUSH_AFTER_MS + 1);
    await runNextScheduledAlarm(stub);
    expect(await waitForMessageCount(messages, isLaggingVersion, 2, 2_000)).toBe(2);
    ws.close();
  });
});

describe("HostRuntimeDO alarm failures", () => {
  beforeEach(resetHostRuntimeTestDatabase);
  afterEach(settleHostRuntimeSockets);

  /** A disconnected host whose only VM ran past its lease, and its due alarm. */
  async function seedOverdueHost(hostId: string) {
    const db = drizzle(env.DB);
    const now = Date.now();
    await seedHost(hostId);
    await seedRun({ db, hostId, runId: "run", runtimeVmName: "vm", now });
    await mutateDesiredState(db, hostId, now, (draft) => {
      upsertDesiredVm(draft, { ...desiredRunningVm("run", "vm", now), lease_expires_at_unix_ms: now - 1 });
    });
    const stub = env.HOST_RUNTIME.get(env.HOST_RUNTIME.idFromName(hostId));
    const alarm = (failReconcile: boolean) => runInDurableObject(stub, async (instance, state) => {
      const runtime = instance as unknown as {
        alarm(): Promise<void>;
        persistKnownHostId(hostId: string): Promise<void>;
        computeNextAlarm(hostId: string): Promise<number | null>;
      };
      await runtime.persistKnownHostId(hostId);
      await state.storage.put(RUNTIME_ALARM_KEY, Date.now() - 1);
      if (failReconcile) vi.spyOn(runtime, "computeNextAlarm").mockRejectedValueOnce(new Error("injected D1 failure"));
      await runtime.alarm();
      return state.storage.getAlarm();
    });
    return { db, alarm };
  }

  it("keeps an alarm after a failed reconcile, so a disconnected host's leases still expire", async () => {
    const { alarm } = await seedOverdueHost("host-reconcile-failure");
    const before = Date.now();
    expect(await alarm(true)).toBeGreaterThan(before);
  });

  it("drops the alarm of a deleted host", async () => {
    const { db, alarm } = await seedOverdueHost("host-deleted");
    await env.DB.prepare("DELETE FROM scenario_runs").run();
    await db.delete(agentHosts).where(eq(agentHosts.id, "host-deleted"));
    expect(await alarm(false)).toBeNull();
  });

  it("still expires leases when machine build maintenance fails", async () => {
    const hostId = "host-build-failure";
    const { db, alarm } = await seedOverdueHost(hostId);
    buildMocks.maintainMachineBuilds.mockRejectedValueOnce(new Error("injected build failure"));
    expect(await alarm(false)).not.toBeNull();
    const [desired] = await db.select().from(hostDesiredState).where(eq(hostDesiredState.hostId, hostId));
    expect(desired?.docJson.vms.map((vm) => vm.desired_phase)).toEqual(["absent"]);
  });
});

let laggingVersion = 0;

function isLaggingVersion(message: BridgeMessageV9): boolean {
  return message.type === "desired_state" && message.desired_state.version === laggingVersion;
}

/**
 * Connect a platform host, deliver a new desired version, and have the host report
 * version 0 applied, so the host runtime sees it lagging.
 */
async function connectLaggingHost(hostId: string) {
  await seedHost(hostId);
  const db = drizzle(env.DB);
  // Platform hosts retain manually staged cache entries during reconciliation.
  await db.update(agentHosts).set({ scope: "platform" }).where(eq(agentHosts.id, hostId));
  const connection = await connectHost(hostId);
  const { messages, ws } = connection;
  await waitForBridgeMessage(messages, (message) => message.type === "server_hello");

  await mutateDesiredState(db, hostId, Date.now(), (draft) => {
    draft.cached_images = [testImageDigest];
  });
  sendBridge(ws, {
    type: "sync_request",
    protocol_version: 9,
    host_id: hostId,
    reason: "operator_requested",
  });
  // The reconcile that follows the change may publish a newer version still.
  await waitForBridgeMessage(
    messages,
    (message) => message.type === "desired_state" && message.desired_state.version > 0,
  );
  await sleep(50);
  laggingVersion = Math.max(...messages.flatMap((message) =>
    message.type === "desired_state" ? [message.desired_state.version] : []));

  const stub = env.HOST_RUNTIME.get(env.HOST_RUNTIME.idFromName(hostId));
  const reconcileRequests = () => runInDurableObject(stub, (instance) =>
    (instance as unknown as { reconcileRequests: number }).reconcileRequests);
  const requestsBefore = await reconcileRequests();
  sendBridge(ws, stateReport(hostId, { observedAt: Date.now(), appliedDesiredVersion: 0 }));
  await waitForHostActualState(db, hostId, (row) => row.appliedDesiredVersion === 0);
  // The report's reconcile runs in the alarm it arms. Wait until the report
  // has asked for it, and then until that reconcile has replaced the
  // deadline the report stored ("now") with its fallback ahead, so the
  // tests drive a settled object.
  let settled = false;
  for (let attempt = 0; attempt < 250 && !settled; attempt += 1) {
    const deadline = await runInDurableObject(stub, (_instance, state) => state.storage.get<number | null>(RUNTIME_ALARM_KEY));
    settled = (await reconcileRequests()) > requestsBefore && typeof deadline === "number" && deadline > Date.now();
    if (!settled) await sleep(20);
  }
  if (!settled) throw new Error("the state report's reconcile did not run");
  return connection;
}
