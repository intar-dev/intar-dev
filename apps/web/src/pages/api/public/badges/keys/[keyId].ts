import type { APIRoute } from "astro";
import { appError } from "@/lib/app-error";
import { badgeJson, badgeResponse } from "@/lib/badge-responses";
import { BADGE_KEY_ID, badgeKey, badgeUrls } from "@/lib/course-badges";
import { multikeyDocument } from "@/lib/openbadges";

export const prerender = false;

// Public: the Multikey document each proof's `verificationMethod` names.
export const GET: APIRoute = ({ params }) =>
  badgeResponse(async () => {
    if (params.keyId !== BADGE_KEY_ID) throw appError(404, "key_not_found", "key not found");
    const key = await badgeKey();
    return badgeJson(
      multikeyDocument({
        id: key.verificationMethod,
        controller: badgeUrls.issuer(),
        publicKeyMultibase: key.publicKeyMultibase,
      }),
    );
  });
