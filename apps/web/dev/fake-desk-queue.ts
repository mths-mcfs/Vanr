import type { StoredBridge, StoredConversation } from "./fake-desk.ts";
import type { FilesReply } from "./fake-files.ts";

type QueueCursor = { v: 1; d: "asc" | "desc"; t: string; id: string };

const str = (v: unknown) => (typeof v === "string" ? v : undefined);

const encodeCursor = (d: "asc" | "desc", t: string, id: string) =>
  btoa(JSON.stringify({ v: 1, d, t, id } satisfies QueueCursor))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

const decodeCursor = (raw: string): QueueCursor | null => {
  if (!/^[A-Za-z0-9_-]+={0,2}$/.test(raw)) return null;
  try {
    const pad = raw + "=".repeat((4 - (raw.length % 4)) % 4);
    const v = JSON.parse(atob(pad.replace(/-/g, "+").replace(/_/g, "/"))) as Record<string, unknown>;
    if (
      v?.v !== 1 ||
      (v.d !== "asc" && v.d !== "desc") ||
      typeof v.t !== "string" ||
      typeof v.id !== "string"
    ) {
      return null;
    }
    return Number.isNaN(Date.parse(v.t)) ? null : { v: 1, d: v.d, t: v.t, id: v.id };
  } catch {
    return null;
  }
};

const sortKey = (c: StoredConversation) => c.lastMessageAt ?? c.createdAt;
const compareAscii = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

const compareRows = (a: StoredConversation, b: StoredConversation, asc: boolean) => {
  const diff = Date.parse(sortKey(a)) - Date.parse(sortKey(b));
  const cmp = diff !== 0 ? diff : compareAscii(a.id, b.id);
  return asc ? cmp : -cmp;
};

export function listFakeDeskConversations<T>(opts: {
  workspaceId: string;
  userId: string;
  params: Record<string, unknown>;
  bridges: readonly StoredBridge[];
  conversations: readonly StoredConversation[];
  queuePageLimit: number;
  strip: (row: StoredConversation) => T;
}): FilesReply {
  const { workspaceId, userId, params: p, bridges, conversations, queuePageLimit, strip } = opts;
  const mine = p.mine === "true" || p.mine === true;
  const unassigned = p.unassigned === "true" || p.unassigned === true;
  const assignedUserId = str(p.assignedUserId);
  if ((mine && unassigned) || (unassigned && assignedUserId) || (mine && assignedUserId)) {
    return {
      status: 400,
      body: { error: { code: "invalid_request", message: "Conflicting assignee filters" } },
    };
  }
  const status = str(p.status);
  const asc = status === "pending";
  const rawCursor = str(p.cursor);
  const cursor = rawCursor !== undefined ? decodeCursor(rawCursor) : null;
  if (rawCursor !== undefined && (!cursor || cursor.d !== (asc ? "asc" : "desc"))) {
    return { status: 400, body: { error: { code: "invalid_request", message: "Invalid cursor" } } };
  }
  const sectorId = str(p.sectorId);
  const pauseReason = str(p.pauseReason);
  const platform = str(p.platform);
  const bridgeId = str(p.bridgeId);
  const q = str(p.q)?.trim().toLowerCase();
  const bridgeSectors = new Map(
    bridges.filter((b) => b.workspaceId === workspaceId).map((b) => [b.id, b.sectorId ?? null]),
  );
  const filtered = conversations
    .filter(
      (c) =>
        c.workspaceId === workspaceId &&
        (!platform || c.platform === platform) &&
        (!bridgeId || c.bridgeId === bridgeId) &&
        (!status || c.status === status) &&
        (!mine || c.assignedUserId === userId) &&
        (!unassigned || c.assignedUserId === null) &&
        (!assignedUserId || c.assignedUserId === assignedUserId) &&
        (!sectorId || bridgeSectors.get(c.bridgeId) === sectorId) &&
        (!pauseReason || c.pauseReason === pauseReason) &&
        (!q ||
          [c.contactName, c.contactHandle, c.subject, c.lastMessagePreview]
            .filter(Boolean)
            .join(" ")
            .toLowerCase()
            .includes(q)),
    )
    .sort((a, b) => compareRows(a, b, asc));
  const sliced = cursor
    ? filtered.filter((c) => {
        const diff = Date.parse(sortKey(c)) - Date.parse(cursor.t);
        return (asc ? 1 : -1) * (diff !== 0 ? diff : compareAscii(c.id, cursor.id)) > 0;
      })
    : filtered;
  const limit = Math.max(1, Math.min(Number(p.limit) || queuePageLimit, queuePageLimit, 200));
  const page = sliced.slice(0, limit);
  const last = page.at(-1);
  const nextCursor =
    sliced.length > limit && last ? encodeCursor(asc ? "asc" : "desc", sortKey(last), last.id) : null;
  return { status: 200, body: { conversations: page.map(strip), nextCursor } };
}
