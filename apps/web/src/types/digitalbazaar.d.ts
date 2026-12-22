// The Digital Bazaar Data Integrity stack ships no types; src/lib/openbadges.ts
// wraps every value it uses in typed functions.
declare module "@digitalbazaar/vc" {
  export function issue(options: {
    credential: Record<string, unknown>;
    suite: unknown;
    documentLoader: (url: string) => Promise<unknown>;
  }): Promise<Record<string, unknown>>;

  export function verifyCredential(options: {
    credential: Record<string, unknown>;
    suite: unknown;
    documentLoader: (url: string) => Promise<unknown>;
    purpose?: unknown;
  }): Promise<{ verified: boolean; error?: unknown }>;
}
declare module "@digitalbazaar/data-integrity";
declare module "@digitalbazaar/eddsa-rdfc-2022-cryptosuite";
declare module "@digitalbazaar/ed25519-multikey";
declare module "@digitalbazaar/security-document-loader";
declare module "jsonld-signatures";
