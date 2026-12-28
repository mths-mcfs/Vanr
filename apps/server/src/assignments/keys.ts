import { createHash } from "node:crypto";

const hash = (s: string, n = 22) => createHash("sha256").update(s).digest("base64url").slice(0, n);

export const workIdOf = (assignmentId: string, itemId: string, n: number) =>
  `aw_${hash(`${assignmentId}|${itemId}|${n}`)}`;
export const jobIdOf = (workId: string) => `aj_${workId.slice(3)}`;
export const workIdOfJob = (jobId: string) => (jobId.startsWith("aj_") ? `aw_${jobId.slice(3)}` : null);
/** `epoch` prevents round 1 after reset from colliding with an earlier finished fix item. */
export function fixIdOf(itemId: string, epoch: number, round: number): string {
  const tag = epoch ? `e${epoch}-fix${round}` : `fix${round}`;
  const id = `${itemId}-${tag}`;
  return id.length <= 40 ? id : `fix-${hash(itemId, 12)}-${tag}`;
}
