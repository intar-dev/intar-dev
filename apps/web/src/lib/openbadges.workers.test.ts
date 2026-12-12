import { describe, expect, it } from "vitest";
import {
  bakeBadge,
  type Credential,
  extractBadge,
  OB_CONTEXT,
  publicKeyMultibase,
  signCredential,
  verifyCredential,
} from "./openbadges";

const seedHex = "11".repeat(32);
const verificationMethod = "https://intar.test/api/public/badges/keys/key-ed25519";
const issuer = {
  id: "https://intar.test/api/public/badges/issuer",
  type: ["Profile"] as ["Profile"],
  name: "intar",
  url: "https://intar.test",
};
const credential: Credential = {
  "@context": OB_CONTEXT,
  id: "https://intar.test/api/public/badges/b1",
  type: ["VerifiableCredential", "OpenBadgeCredential"],
  name: "Linux basics",
  issuer,
  validFrom: "2026-12-07T00:00:00Z",
  credentialSubject: {
    type: ["AchievementSubject"],
    identifier: [
      { type: "IdentityObject", hashed: true, identityHash: "sha256$00", identityType: "emailAddress", salt: "s" },
    ],
    achievement: {
      id: "https://intar.test/catalog/linux",
      type: ["Achievement"],
      name: "Linux basics",
      description: "Completed the course.",
      criteria: { narrative: "Completed every lecture." },
      image: { id: "https://intar.test/api/public/badges/b1/image", type: "Image" },
      creator: issuer,
    },
  },
};

describe("open badges in workerd", () => {
  it("signs, verifies, rejects tampering and round-trips through SVG", async () => {
    const signed = await signCredential(credential, { seedHex, verificationMethod });
    expect(signed.proof).toHaveLength(1);
    expect(signed.proof[0]?.cryptosuite).toBe("eddsa-rdfc-2022");

    const key = {
      verificationMethod,
      publicKeyMultibase: await publicKeyMultibase(seedHex),
      issuerDocument: { "@context": [...OB_CONTEXT, "https://www.w3.org/ns/did/v1"], ...issuer, assertionMethod: [verificationMethod] },
    };
    expect(await verifyCredential(signed, key)).toBe(true);
    expect(await verifyCredential({ ...signed, name: "Forged" }, key)).toBe(false);
    expect(
      await verifyCredential(signed, { ...key, publicKeyMultibase: await publicKeyMultibase("22".repeat(32)) }),
    ).toBe(false);

    // A key its controller does not list is refused.
    expect(await verifyCredential(signed, { ...key, issuerDocument: { ...key.issuerDocument, assertionMethod: [] } })).toBe(false);

    const svg = bakeBadge('<svg xmlns="http://www.w3.org/2000/svg"></svg>', signed);
    expect(extractBadge(svg)).toEqual(signed);
  });
});
