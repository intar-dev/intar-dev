import { isLocalHostId } from "@/lib/local-runs";
import { env } from "cloudflare:workers";
import {
  HOST_RUNTIME_WAKE_TIMEOUT_MS,
  tryWakeHostRuntimeViaNamespace,
  wakeHostRuntimeViaNamespace,
  withTimeout,
} from "@/lib/host-runtime-wake-client";

export async function wakeHostRuntime(hostId: string): Promise<void> {
  // A local run's placeholder host has no runtime to wake.
  if (isLocalHostId(hostId)) return;
  await wakeHostRuntimeViaNamespace(env.HOST_RUNTIME, hostId);
}

export async function tryWakeHostRuntime(hostId: string): Promise<void> {
  if (isLocalHostId(hostId)) return;
  await tryWakeHostRuntimeViaNamespace(env.HOST_RUNTIME, hostId);
}

/** Each connected platform agent rebuilds its desired state, whose `cached_images` follow the live and candidate revisions. */
export async function wakePlatformAgents(): Promise<void> {
  const { results } = await env.DB.prepare(
    `SELECT id FROM agent_hosts WHERE scope = 'platform' AND role = 'agent' AND disabled = 0 AND connected = 1`,
  ).all<{ id: string }>();
  await Promise.all(results.map((host) => tryWakeHostRuntime(host.id)));
}

export async function retireHostRuntime(hostId: string): Promise<void> {
  const stub = env.HOST_RUNTIME.get(env.HOST_RUNTIME.idFromName(hostId));
  const response = await withTimeout(
    stub.fetch(
      new Request("https://host-runtime.internal/_internal/retire", {
        method: "POST",
        headers: { "x-agent-host-id": hostId },
      }),
    ),
    HOST_RUNTIME_WAKE_TIMEOUT_MS,
    `host runtime retirement timed out for ${hostId}`,
  );
  if (!response.ok) {
    throw new Error(
      `host runtime retirement failed for ${hostId}: ${response.status}`,
    );
  }
}
