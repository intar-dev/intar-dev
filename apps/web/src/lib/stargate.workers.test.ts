/// <reference types="@cloudflare/vitest-plugin/types" />

import { env } from "cloudflare:workers";
import { jwtVerify } from "jose";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  deleteStargateRoute,
  deleteStargateRunMirror,
  putStargateRunMirror,
  stargateRelayAdminRequest,
} from "@/lib/stargate";

describe("Stargate admin calls", () => {
  afterEach(() => vi.restoreAllMocks());

  it("gives up on a call that Stargate does not answer in time", async () => {
    vi.spyOn(AbortSignal, "timeout").mockReturnValue(AbortSignal.abort(new Error("timed out")));
    await expect(deleteStargateRoute("route")).rejects.toThrow("timed out");
    await expect(deleteStargateRunMirror("run", "share")).rejects.toThrow("timed out");
  });

  it("starts no second timer for a call with its own timeout", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    await (await stargateRelayAdminRequest("revoke", {})).body?.cancel();
    expect(timeout.mock.calls).toEqual([[5_000]]);
  });

  it("signs a one minute admin assertion", async () => {
    const fetch = vi.spyOn(env.STARGATE_ADMIN_SERVICE!, "fetch")
      .mockResolvedValue(new Response(null, { status: 204 }));
    await putStargateRunMirror("run", {} as Parameters<typeof putStargateRunMirror>[1]);
    const token = new Headers(fetch.mock.calls[0]![1]!.headers).get("cf-access-jwt-assertion")!;
    const { payload, protectedHeader } = await jwtVerify(token, new TextEncoder().encode("test-stargate-secret"));
    expect(protectedHeader).toEqual({ alg: "HS256", typ: "JWT" });
    expect(payload).toMatchObject({ iss: "intar.dev", aud: "stargate-admin", sub: "intar-admin", nbf: payload.iat });
    expect(payload.exp! - payload.iat!).toBe(60);
    expect(payload.jti).toBeTruthy();
  });
});
