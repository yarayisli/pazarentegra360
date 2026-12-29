import { createHash } from "node:crypto";

/** Orders store the marketplace package id as a number; non-numeric ids get a stable 48-bit hash. */
export function externalIdToNumber(externalId: string): number {
  if (/^\d+$/.test(externalId) && Number.isSafeInteger(Number(externalId))) return Number(externalId);
  return parseInt(createHash("sha256").update(externalId).digest("hex").slice(0, 12), 16);
}
