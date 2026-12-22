/**
 * Open Badges 3.0 credentials: build, sign and verify with an embedded
 * Data Integrity proof (eddsa-rdfc-2022, Ed25519), and bake into SVG.
 *
 * Ported and trimmed from the Cloud Native Days Norway website
 * (https://github.com/CloudNativeBergen/website, src/lib/openbadges),
 * MIT License, Copyright (c) 2024 Hans Kristian Flaatten.
 *
 * @see https://www.imsglobal.org/spec/ob/v3p0/
 */
import { DataIntegrityProof } from "@digitalbazaar/data-integrity";
import * as Ed25519Multikey from "@digitalbazaar/ed25519-multikey";
import { cryptosuite as eddsaRdfc2022 } from "@digitalbazaar/eddsa-rdfc-2022-cryptosuite";
import { securityLoader } from "@digitalbazaar/security-document-loader";
import * as vc from "@digitalbazaar/vc";
import jsigs from "jsonld-signatures";
import obContext from "./ob-v3p0-context-3.0.3.json";

const OB_CONTEXT_URL =
  "https://purl.imsglobal.org/spec/ob/v3p0/context-3.0.3.json";
export const OB_CONTEXT = [
  "https://www.w3.org/ns/credentials/v2",
  OB_CONTEXT_URL,
] as const;

export interface Profile {
  id: string;
  type: ["Profile"];
  name: string;
  url: string;
  description?: string;
  image?: { id: string; type: "Image" };
}

/** OB 3.0 IdentityObject; `type` is a plain string per the normative schema. */
export interface IdentityObject {
  type: "IdentityObject";
  hashed: boolean;
  identityHash: string;
  identityType: "emailAddress";
  salt?: string;
}

export interface Credential {
  "@context": readonly string[];
  id: string;
  type: ["VerifiableCredential", "OpenBadgeCredential"];
  name: string;
  issuer: Profile;
  validFrom: string;
  credentialSubject: {
    type: ["AchievementSubject"];
    identifier: IdentityObject[];
    achievement: {
      id: string;
      type: ["Achievement"];
      name: string;
      description: string;
      criteria: { id?: string; narrative: string };
      image: { id: string; type: "Image"; caption?: string };
      // OB 3.0: an Achievement names its "creator", not its "issuer".
      creator: Profile;
    };
  };
  // VC 2.0 / OB 3.0: evidence lives at the credential top level.
  evidence?: { id: string; type: ["Evidence"]; name: string; description?: string }[];
}

export interface DataIntegrityProofValue {
  type: "DataIntegrityProof";
  cryptosuite: "eddsa-rdfc-2022";
  created: string;
  verificationMethod: string;
  proofPurpose: "assertionMethod";
  proofValue: string;
}

export interface SignedCredential extends Credential {
  proof: DataIntegrityProofValue[];
}

// Every context resolves from the bundle; the Worker never fetches one.
function documentLoader(documents: [string, object][] = []) {
  const loader = securityLoader();
  loader.addStatic(OB_CONTEXT_URL, obContext);
  for (const [url, document] of documents) loader.addStatic(url, document);
  return loader.build() as (url: string) => Promise<unknown>;
}

function keyPairFromSeed(seedHex: string) {
  if (!/^[0-9a-f]{64}$/i.test(seedHex)) {
    throw new Error("Open Badges signing seed must be 64 hex characters");
  }
  const seed = new Uint8Array(32);
  for (let i = 0; i < 32; i++) seed[i] = parseInt(seedHex.slice(i * 2, i * 2 + 2), 16);
  return Ed25519Multikey.generate({ seed });
}

/** The issuer's public key as a multibase Multikey ("z6Mk…"). */
export async function publicKeyMultibase(seedHex: string): Promise<string> {
  const keyPair = await keyPairFromSeed(seedHex);
  return keyPair.publicKeyMultibase as string;
}

/**
 * The verification method document. The proof's `verificationMethod` must
 * dereference to this bare document, not to a fragment of the issuer profile:
 * the 1EdTech validator reads `controller` and `publicKeyMultibase` off the
 * root of whatever the URL returns.
 */
export function multikeyDocument(input: {
  id: string;
  controller: string;
  publicKeyMultibase: string;
}) {
  return {
    "@context": "https://w3id.org/security/multikey/v1",
    id: input.id,
    type: "Multikey",
    controller: input.controller,
    publicKeyMultibase: input.publicKeyMultibase,
  };
}

export async function signCredential(
  credential: Credential,
  key: { seedHex: string; verificationMethod: string },
): Promise<SignedCredential> {
  const keyPair = await keyPairFromSeed(key.seedHex);
  keyPair.id = key.verificationMethod;
  const signed = await vc.issue({
    credential: JSON.parse(JSON.stringify(credential)),
    suite: new DataIntegrityProof({
      signer: keyPair.signer(),
      cryptosuite: eddsaRdfc2022,
    }),
    documentLoader: documentLoader(),
  });
  const proof = Array.isArray(signed.proof) ? signed.proof : [signed.proof];
  return { ...(signed as unknown as Credential), proof };
}

/**
 * Verifies a credential against our own key, the way an outside verifier
 * does: the key's controller is the issuer document, which must list the key
 * under `assertionMethod`. A credential we did not sign, or whose bytes
 * changed, is false; we only ever issue exactly one proof.
 */
export async function verifyCredential(
  credential: SignedCredential,
  key: {
    verificationMethod: string;
    publicKeyMultibase: string;
    issuerDocument: { id: string; assertionMethod: string[] };
  },
): Promise<boolean> {
  const proof = credential.proof;
  if (
    !Array.isArray(proof) ||
    proof.length !== 1 ||
    proof[0]?.type !== "DataIntegrityProof" ||
    proof[0].cryptosuite !== "eddsa-rdfc-2022" ||
    proof[0].verificationMethod !== key.verificationMethod ||
    credential.issuer?.id !== key.issuerDocument.id
  ) {
    return false;
  }
  try {
    const result = await vc.verifyCredential({
      credential: JSON.parse(JSON.stringify(credential)),
      suite: new DataIntegrityProof({ cryptosuite: eddsaRdfc2022 }),
      documentLoader: documentLoader([
        [
          key.verificationMethod,
          multikeyDocument({
            id: key.verificationMethod,
            controller: key.issuerDocument.id,
            publicKeyMultibase: key.publicKeyMultibase,
          }),
        ],
        [key.issuerDocument.id, key.issuerDocument],
      ]),
      purpose: new jsigs.purposes.AssertionProofPurpose(),
    });
    return result.verified === true;
  } catch {
    return false;
  }
}

const OB_NAMESPACE = "https://purl.imsglobal.org/ob/v3p0";

/** Bakes the credential into the SVG (OB 3.0 baking, section 5.3). */
export function bakeBadge(svg: string, credential: SignedCredential): string {
  const open = /<svg[^>]*>/.exec(svg)?.[0];
  if (!open) throw new Error("badge SVG has no <svg> element");
  const json = JSON.stringify(credential).replaceAll("]]>", "]]]]><![CDATA[>");
  // A function replacement: a string one would expand "$$" or "$&" in the JSON.
  return svg.replace(
    open,
    () =>
      `${open.replace(">", ` xmlns:openbadges="${OB_NAMESPACE}">`)}\n<openbadges:credential><![CDATA[${json}]]></openbadges:credential>`,
  );
}

export function extractBadge(svg: string): SignedCredential | null {
  const body = /<openbadges:credential[^>]*>([\s\S]*?)<\/openbadges:credential>/.exec(svg)?.[1];
  if (!body) return null;
  const json = [...body.matchAll(/<!\[CDATA\[([\s\S]*?)\]\]>/g)]
    .map((section) => section[1])
    .join("");
  return JSON.parse(json) as SignedCredential;
}
