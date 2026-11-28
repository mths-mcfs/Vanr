// The expected version a whole-list write carries (an agent's scopes, a mailbox's or a database's rules, an
// agent's setting on one of them). The version is a hash of the value as saved, so it needs no column: a write
// made from a read that someone else's save has since replaced gets 409 and changes nothing.
import { createHash } from "node:crypto";
import { z } from "zod";
import { conflict } from "../http";

const canonical = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(canonical);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, canonical((value as Record<string, unknown>)[key])]),
  );
};

export const versionOf = (value: unknown): string =>
  createHash("sha256")
    .update(JSON.stringify(canonical(value)))
    .digest("base64url")
    .slice(0, 22);

export const expectedVersion = z.string().min(1).max(64);

/** Call it under the lock the write takes. `current` null: nothing is saved yet, and only `null` expects that. */
export function checkVersion(expected: string | null, current: unknown) {
  if (expected !== (current === null ? null : versionOf(current)))
    throw conflict("version.stale", "Someone else changed this since you read it");
}
