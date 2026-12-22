/// <reference types="@cloudflare/vitest-plugin/types" />

import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { createFixtureMember } from "@/test/account-fixtures";
import { resetD1Database } from "@/test/d1-migrations";
import { generateSshEd25519KeyPair } from "./ssh-ed25519";
import {
  createUserSshKeyForUser,
  listUserAuthorizedSshKeysForNativeRoutes,
  normalizeTemporaryNativeSshPublicKey,
} from "./user-ssh-keys";

const SK_TYPE = "sk-ssh-ed25519@openssh.com";

function openSshKey(keyType: string, ...fields: string[]): string {
  const payload = [keyType, ...fields]
    .map((field) => `\0\0\0${String.fromCharCode(field.length)}${field}`)
    .join("");
  return `${keyType} ${btoa(payload)}`;
}

describe("profile SSH public keys", () => {
  beforeEach(async () => {
    await resetD1Database();
    await createFixtureMember({ d1: env.DB, userId: "key-owner" });
  });

  it.each([
    openSshKey("ssh-ed25519", "k".repeat(32)),
    openSshKey(SK_TYPE, "k".repeat(32), "ssh:"),
  ])("stores a complete key: %s", async (publicKey) => {
    await expect(
      createUserSshKeyForUser({ userId: "key-owner", publicKey }),
    ).resolves.toMatchObject({ publicKeyOpenssh: publicKey });
  });

  it.each([
    openSshKey("ssh-ed25519"),
    openSshKey("ssh-ed25519", "k".repeat(31)),
    openSshKey("ssh-ed25519", "k".repeat(32), "extra"),
    openSshKey(SK_TYPE, "k".repeat(32)),
  ])("refuses a malformed key: %s", async (publicKey) => {
    await expect(
      createUserSshKeyForUser({ userId: "key-owner", publicKey }),
    ).rejects.toMatchObject({ status: 400, code: "user_ssh_key_invalid" });
  });

  it("leaves a malformed key stored earlier out of native routes", async () => {
    const good = openSshKey("ssh-ed25519", "k".repeat(32));
    await createUserSshKeyForUser({ userId: "key-owner", publicKey: good });
    await env.DB.prepare(
      "INSERT INTO user_ssh_keys (id, user_id, key_type, public_key_openssh, fingerprint_sha256, created_at, updated_at)" +
        " VALUES ('truncated', 'key-owner', 'ssh-ed25519', ?1, 'SHA256:truncated', 1, 1)",
    ).bind(openSshKey("ssh-ed25519", "k".repeat(31))).run();
    const keys = await listUserAuthorizedSshKeysForNativeRoutes("key-owner");
    expect(keys.map((key) => key.publicKeyOpenssh)).toEqual([good]);
  });
});

describe("temporary native SSH public keys", () => {
  it("accepts one browser-generated Ed25519 public key", async () => {
    const key = generateSshEd25519KeyPair("temporary browser route");

    await expect(
      normalizeTemporaryNativeSshPublicKey(key.publicKeyOpenssh),
    ).resolves.toBe(key.publicKeyOpenssh);
  });

  it.each([
    "",
    "ssh-rsa AAAATEST unsupported",
    "ssh-ed25519 not-base64",
    "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5 truncated",
    "ssh-ed25519 AAAATEST first\nssh-ed25519 AAAATEST second",
  ])("rejects an invalid temporary route key", async (value) => {
    await expect(
      normalizeTemporaryNativeSshPublicKey(value),
    ).rejects.toMatchObject({
      status: 400,
      code: "native_ssh_public_key_invalid",
    });
  });
});
