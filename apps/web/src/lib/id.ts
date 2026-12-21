import { createId as createCuid2Id } from "@paralleldrive/cuid2";

export function createAppId(): string {
  return createCuid2Id();
}
