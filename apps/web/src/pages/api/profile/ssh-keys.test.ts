import { expect, it, vi } from "vitest";

vi.mock("@/lib/agent-bridge", () => ({
  jsonResponse: (body: unknown, init?: ResponseInit) =>
    Response.json(body, init),
  requireUserContext: async () => ({ ok: true, context: { userId: "user" } }),
}));
vi.mock("@/lib/scenario-runs", () => ({}));
vi.mock("cloudflare:workers", () => ({
  env: {
    DB: {
      prepare: () => ({ bind: () => ({ raw: async () => [] }) }),
    },
  },
}));

import { POST } from "./ssh-keys";

it("answers a null body like a missing key", async () => {
  const response = await POST({
    request: new Request("http://localhost/api/profile/ssh-keys", {
      method: "POST",
      body: "null",
    }),
  } as never);

  expect(response.status).toBe(400);
  await expect(response.json()).resolves.toMatchObject({
    code: "user_ssh_key_invalid",
  });
});
