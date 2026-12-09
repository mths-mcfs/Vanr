// The conversation's routes the client's fake lacks: a channel's directory (who can be mentioned),
// opening a direct message, the live runs of a channel, a run with its saved steps, and stopping a
// run; editing and deleting a message, sending a queued one into the run, the agents' private drafts
// (`addDraft`), the recap (the server's sample without a model), muting an agent in a thread, and the
// person's threads with the Principal Agent (listed from their own DM with it, started from a first
// message). Who may stop a run follows the real server: whoever manages agents, the agent's owner, or
// the person who asked for the run. A run that already ended answers 409 `run.already_ended`. Tests start
// a run with `startRun` and drive it with the fake server's `emit`. Never part of the production build.
import type * as T from "@vanr/contract";
import type { FilesHost, FilesReply } from "./fake-files.ts";

type Scope = { workspaceId: string; user: T.User; role: T.Role };
type Room = { id: string; workspaceId: string; visibility: string; memberIds: string[] };

export type ChatHost = FilesHost & {
  channels: () => (Room & Omit<T.Channel, "isMember" | "unreadCount">)[];
  people: (workspaceId: string) => { userId: string; name: string; handle: string }[];
  agents: (workspaceId: string) => T.Agent[];
  dms: (workspaceId: string) => T.DirectMessage[];
  messages: () => T.Message[];
  /** The mode saved for the agent in that channel (its profile's channel list), if any. */
  replyMode: (agentId: string, channelId: string) => T.ReplyMode | undefined;
};

type StoredRun = { workspaceId: string; active: T.ActiveRun | null; run: T.Run; steps: T.RunStep[] };

const reply = (status: number, body: unknown): FilesReply => ({ status, body });
const fail = (status: number, code: string, message: string) => reply(status, { error: { code, message } });
const manages = (role: T.Role) => role === "owner" || role === "admin";

export class FakeChat {
  runs: StoredRun[] = [];
  /** Threads with a record: one was answered or followed. Ids are their first message's. */
  threads: T.ThreadInfo[] = [];
  /** Who follows each thread, by thread id: following is each person's own. */
  followers = new Map<string, Set<string>>();
  /** The agents' answers waiting as one person's private draft. */
  drafts: (T.ReplyDraft & {
    workspaceId: string;
    forUserId: string;
    status: "pending" | "posted" | "discarded";
  })[] = [];
  /** Corrections sent to agents' answers, newest last. */
  feedback: { messageId: string; body: string }[] = [];
  /** The agents of each channel, by channel id. */
  agentMembers = new Map<string, Set<string>>();
  /** Each channel's pins, newest first. */
  pins: T.MessagePin[] = [];

  /** A thread's record, made from its first message as the server makes it. */
  /** A channel's agents, kept from its first change on; until then every active agent, as seeded. */
  private agentsIn(workspaceId: string, channelId: string): ReadonlySet<string> {
    return (
      this.agentMembers.get(channelId) ??
      new Set(
        this.host
          .agents(workspaceId)
          .filter((agent) => agent.archivedAt === null)
          .map((agent) => agent.id),
      )
    );
  }

  /** The same agents, kept from now on so a change can be made to them. */
  private roster(workspaceId: string, channelId: string): Set<string> {
    const kept = new Set(this.agentsIn(workspaceId, channelId));
    this.agentMembers.set(channelId, kept);
    return kept;
  }

  thread(rootId: string, by: string, fields: Partial<T.ThreadInfo> = {}): T.ThreadInfo {
    const existing = this.threads.find((each) => each.id === rootId);
    if (existing !== undefined) return existing;
    const root = this.host.messages().find((message) => message.id === rootId);
    const room = this.host.channels().find((each) => each.id === root?.channelId);
    const at = this.host.now().toISOString();
    const info: T.ThreadInfo = {
      id: rootId,
      actionNeeded: false,
      assignment: null,
      channelId: root?.channelId ?? "",
      channelName: room?.name ?? "",
      context: {
        channelId: root?.channelId ?? "",
        count: 0,
        lastMessageId: null,
        moved: false,
        omittedMessageIds: [],
        rootMessageId: rootId,
      },
      createdBy: { type: "person", id: by },
      firstReplyAt: null,
      following: false,
      lastMessage: null,
      lastTouchedAt: at,
      manageable: false,
      mutedAgentIds: [],
      opener: root?.author ?? { type: "person", id: by },
      openingText: root?.body ?? "",
      participants: [],
      replyCount: this.host.messages().filter((message) => message.threadId === rootId).length,
      resolvedSuggestion: false,
      state: "open",
      title: "",
      venue: "channel",
      working: false,
      ...fields,
    };
    this.threads.push(info);
    return info;
  }

  constructor(private readonly host: ChatHost) {}

  /** A run of an agent in a channel, live until `endRun`. */
  startRun(input: {
    workspaceId: string;
    runId: string;
    agentId: string;
    channelId: string;
    initiatedBy: string | null;
    threadId?: string | null;
  }): T.ActiveRun {
    const at = this.host.now().toISOString();
    const active: T.ActiveRun = {
      agentId: input.agentId,
      browser: false,
      channelId: input.channelId,
      initiatedBy: input.initiatedBy,
      lastPingAt: at,
      runId: input.runId,
      sourceMessageId: null,
      startedAt: at,
      status: "running",
      threadId: input.threadId ?? null,
    };
    this.runs.push({
      workspaceId: input.workspaceId,
      active,
      steps: [],
      run: {
        id: input.runId,
        agentId: input.agentId,
        blockedRepo: null,
        cachedTokens: 0,
        channelId: input.channelId,
        costUsd: 0,
        createdAt: at,
        error: null,
        errorCode: null,
        errorVars: null,
        finishedAt: null,
        inputTokens: 0,
        outputTokens: 0,
        repo: null,
        sourceMessageId: null,
        status: "running",
        threadId: input.threadId ?? null,
        what: "",
      },
    });
    return active;
  }

  /** Ends a run, keeping its saved steps. */
  endRun(runId: string, steps: T.RunStep[] = []): void {
    const stored = this.runs.find((each) => each.run.id === runId);
    if (stored === undefined) return;
    stored.active = null;
    stored.steps = steps;
    stored.run = { ...stored.run, status: "done", finishedAt: this.host.now().toISOString() };
  }

  /** An agent's answer waiting as `forUserId`'s draft, as a draft-first run leaves it. */
  addDraft(
    workspaceId: string,
    draft: Omit<T.ReplyDraft, "id" | "createdAt"> & { forUserId: string },
  ): T.ReplyDraft {
    const { forUserId, ...fields } = draft;
    const made: T.ReplyDraft = {
      ...fields,
      id: this.host.id("drf"),
      createdAt: this.host.now().toISOString(),
    };
    this.drafts.push({ ...made, workspaceId, forUserId, status: "pending" });
    return made;
  }

  private replaceMessage(id: string, change: (message: T.Message) => T.Message): T.Message | undefined {
    const list = this.host.messages();
    const at = list.findIndex((message) => message.id === id);
    const found = list[at];
    if (found === undefined) return undefined;
    const next = change(found);
    list[at] = next;
    return next;
  }

  private isDm(scope: Scope, channelId: string): boolean {
    return this.host.dms(scope.workspaceId).some((dm) => dm.channelId === channelId);
  }

  private room(scope: Scope, channelId: unknown): Room | undefined {
    const room = this.host
      .channels()
      .find((each) => each.id === channelId && each.workspaceId === scope.workspaceId);
    if (room === undefined) return undefined;
    // A private channel answers as if it did not exist to someone who is not in it.
    if (room.visibility === "private" && !room.memberIds.includes(scope.user.id)) return undefined;
    return room;
  }

  /** The workspace's Principal Agent: its one active agent marked primary. */
  private principal(workspaceId: string): T.Agent | undefined {
    return this.host.agents(workspaceId).find((agent) => agent.isPrimary && agent.archivedAt === null);
  }

  /** The caller's direct message with an agent or a person, if it is open. */
  private dmWith(scope: Scope, otherId: string, type: "agent" | "person" = "agent"): string | undefined {
    // A direct message is the caller's with the other side: someone else's with the same person is not it.
    return this.host.dms(scope.workspaceId).find(
      (dm) =>
        dm.with.id === otherId &&
        dm.with.type === type &&
        (this.host
          .channels()
          .find((each) => each.id === dm.channelId)
          ?.memberIds.includes(scope.user.id) ??
          false),
    )?.channelId;
  }

  /** Finds or opens the caller's direct message with an agent or a person; undefined for no such member. */
  private openDm(
    scope: Scope,
    other: { agentId: string } | { userId: string | undefined },
  ): string | undefined {
    const agentId = "agentId" in other ? other.agentId : undefined;
    const userId = "userId" in other ? other.userId : undefined;
    const otherId = agentId ?? userId;
    if (otherId === undefined) return undefined;
    const existing = this.dmWith(scope, otherId, agentId === undefined ? "person" : "agent");
    if (existing !== undefined) return existing;
    const name =
      agentId !== undefined
        ? this.host.agents(scope.workspaceId).find((agent) => agent.id === agentId)?.name
        : this.host.people(scope.workspaceId).find((person) => person.userId === userId)?.name;
    if (name === undefined) return undefined;
    const channelId = this.host.id("dm");
    const memberIds =
      userId === undefined || userId === scope.user.id ? [scope.user.id] : [scope.user.id, userId];
    this.host.channels().push({
      id: channelId,
      workspaceId: scope.workspaceId,
      name: `dm-${channelId}`,
      topic: "",
      isGeneral: false,
      visibility: "private",
      budgetPerMonthUsd: null,
      createdAt: this.host.now().toISOString(),
      memberIds,
    });
    this.host.dms(scope.workspaceId).push({
      channelId,
      unread: 0,
      with: { id: otherId, name, type: agentId === undefined ? "person" : "agent" },
    });
    return channelId;
  }

  operations(): Record<string, (params: Record<string, unknown>, session: string | undefined) => FilesReply> {
    const within =
      (handler: (scope: Scope, params: Record<string, unknown>) => FilesReply) =>
      (params: Record<string, unknown>, session: string | undefined) => {
        const scope = this.host.scope(params, session);
        return "status" in scope ? scope : handler(scope, params);
      };
    const notFound = () => fail(404, "not_found", "Channel not found");
    const readableThread = (scope: Scope, threadId: unknown) => {
      const info = this.threads.find((each) => each.id === threadId);
      return info === undefined || this.room(scope, info.channelId) === undefined ? undefined : info;
    };
    // Whoever started a thread, or whoever configures the workspace, manages it.
    const shown = (scope: Scope, info: T.ThreadInfo): T.ThreadInfo => ({
      ...info,
      following: this.followers.get(info.id)?.has(scope.user.id) ?? false,
      manageable:
        (info.createdBy.type === "person" && info.createdBy.id === scope.user.id) || manages(scope.role),
    });
    const readableMessage = (scope: Scope, messageId: unknown) => {
      const found = this.host.messages().find((message) => message.id === messageId);
      return found === undefined || this.room(scope, found.channelId) === undefined ? undefined : found;
    };
    const myDraft = (scope: Scope, draftId: unknown) =>
      this.drafts.find(
        (each) =>
          each.id === draftId && each.workspaceId === scope.workspaceId && each.forUserId === scope.user.id,
      );
    const setMute = (scope: Scope, params: Record<string, unknown>, muted: boolean) => {
      const root = readableMessage(scope, params.threadId);
      if (root === undefined || root.threadId !== null) return fail(404, "not_found", "Thread not found");
      const agentId = String(params.agentId);
      if (!this.host.agents(scope.workspaceId).some((agent) => agent.id === agentId))
        return fail(404, "not_found", "Agent not found");
      const info = this.thread(root.id, scope.user.id);
      const others = info.mutedAgentIds.filter((id) => id !== agentId);
      info.mutedAgentIds = muted ? [...others, agentId] : others;
      return reply(200, shown(scope, info));
    };
    return {
      editMessage: within((scope, params) => {
        const found = readableMessage(scope, params.messageId);
        if (found === undefined) return fail(404, "not_found", "Message not found");
        if (found.author.type !== "person" || found.author.id !== scope.user.id)
          return fail(403, "forbidden", "Only the author edits a message");
        if (found.deletedAt != null) return fail(409, "message.deleted", "This message was deleted");
        const body = typeof params.body === "string" ? params.body.trim() : "";
        if (body === "") return fail(400, "invalid_request", "Message is empty");
        const edited = this.replaceMessage(found.id, (message) => ({
          ...message,
          body,
          editedAt: this.host.now().toISOString(),
        }));
        if (edited !== undefined)
          this.pins = this.pins.map((pin) =>
            pin.messageId === edited.id ? { ...pin, message: edited } : pin,
          );
        this.host.emit(scope.workspaceId, { type: "message.updated", message: edited });
        return reply(200, edited);
      }),
      deleteMessage: within((scope, params) => {
        const found = readableMessage(scope, params.messageId);
        if (found === undefined) return fail(404, "not_found", "Message not found");
        const mine = found.author.type === "person" && found.author.id === scope.user.id;
        if (!mine && !manages(scope.role)) return fail(403, "forbidden", "Not allowed");
        this.replaceMessage(found.id, (message) => ({
          ...message,
          body: "",
          agentMentionIds: [],
          deletedAt: message.deletedAt ?? this.host.now().toISOString(),
          meta: {},
          reactions: [],
        }));
        this.pins = this.pins.filter((pin) => pin.messageId !== found.id);
        this.host.emit(scope.workspaceId, {
          type: "message.deleted",
          messageId: found.id,
          channelId: found.channelId,
          threadId: found.threadId,
        });
        return reply(204, null);
      }),
      steerMessage: within((scope, params) => {
        const found = readableMessage(scope, params.messageId);
        if (found === undefined) return fail(404, "not_found", "Message not found");
        if (found.author.type !== "person" || found.author.id !== scope.user.id)
          return fail(403, "forbidden", "Only the author sends it now");
        const waiting = found.receipts.queuedBy ?? [];
        this.replaceMessage(found.id, (message) => ({
          ...message,
          receipts: { ...message.receipts, queuedBy: [] },
        }));
        for (const agentId of waiting)
          this.host.emit(scope.workspaceId, { type: "run.steered", agentId, messageId: found.id });
        return reply(200, { steered: waiting.length > 0 });
      }),
      listChannelDrafts: within((scope, params) => {
        const room = this.room(scope, params.channelId);
        if (room === undefined) return notFound();
        const drafts = this.drafts
          .filter(
            (each) =>
              each.channelId === room.id && each.forUserId === scope.user.id && each.status === "pending",
          )
          .map(({ workspaceId: _w, forUserId: _f, status: _s, ...draft }) => draft);
        return reply(200, { drafts });
      }),
      postDraft: within((scope, params) => {
        const draft = myDraft(scope, params.draftId);
        if (draft === undefined) return fail(404, "not_found", "Draft not found");
        if (draft.status !== "pending")
          return fail(409, "draft.gone", "This draft was already posted or discarded");
        const text =
          typeof params.body === "string" && params.body.trim() !== "" ? params.body.trim() : draft.body;
        draft.status = "posted";
        const message: T.Message = {
          id: this.host.id("msg"),
          actions: [],
          agentMentionIds: [],
          author: { type: "agent", id: draft.agentId },
          body: text,
          channelId: draft.channelId,
          clientId: `draft:${draft.id}`,
          createdAt: this.host.now().toISOString(),
          editedAt: null,
          memories: [],
          meta: { draft: { by: scope.user.id, edited: text !== draft.body } },
          reactions: [],
          receipts: { claimedBy: [], handled: [], viewedBy: [] },
          replyCount: 0,
          runId: draft.runId,
          threadId: draft.threadId,
          usage: null,
        };
        this.host.messages().push(message);
        this.host.emit(scope.workspaceId, { type: "message.posted", message });
        this.host.emit(scope.workspaceId, {
          type: "draft.updated",
          draftId: draft.id,
          channelId: draft.channelId,
          status: "posted",
        });
        return reply(200, message);
      }),
      discardDraft: within((scope, params) => {
        const draft = myDraft(scope, params.draftId);
        if (draft === undefined) return fail(404, "not_found", "Draft not found");
        if (draft.status !== "pending")
          return fail(409, "draft.gone", "This draft was already posted or discarded");
        draft.status = "discarded";
        this.host.emit(scope.workspaceId, {
          type: "draft.updated",
          draftId: draft.id,
          channelId: draft.channelId,
          status: "discarded",
        });
        return reply(204, null);
      }),
      recapChannel: within((scope, params) => {
        const room = this.room(scope, params.channelId);
        if (room === undefined) return notFound();
        const threadId = typeof params.threadId === "string" ? params.threadId : null;
        const read = this.host
          .messages()
          .filter(
            (message) =>
              message.channelId === room.id &&
              message.deletedAt == null &&
              message.body.trim() !== "" &&
              (threadId === null
                ? message.threadId === null
                : message.threadId === threadId || message.id === threadId),
          );
        const sources = read.map((message, index) => ({
          n: index + 1,
          messageId: message.id,
          author: message.author,
          excerpt: message.body.slice(0, 160),
          createdAt: message.createdAt,
        }));
        const points = sources.slice(-5).map((source) => ({ text: source.excerpt, sources: [source.n] }));
        return reply(200, { points, sources, covered: read.length, testModel: true });
      }),
      muteThreadAgent: within((scope, params) => setMute(scope, params, true)),
      unmuteThreadAgent: within((scope, params) => setMute(scope, params, false)),
      listChannelMessages: within((scope, params) => {
        const room = this.room(scope, params.channelId);
        if (room === undefined) return notFound();
        const threadId = typeof params.threadId === "string" ? params.threadId : null;
        const limit = Math.min(Number(params.limit ?? 100) || 100, 200);
        let list = this.host.messages().filter((m) => m.channelId === room.id && m.threadId === threadId);
        if (typeof params.before === "string") {
          const at = list.findIndex((m) => m.id === params.before);
          if (at >= 0) list = list.slice(0, at);
        }
        list = list.slice(-limit);
        // In a thread, its first message comes before the first page.
        const root = threadId === null ? undefined : this.host.messages().find((m) => m.id === threadId);
        // As on the server: only a root of this very channel, and only a root (not a reply).
        if (
          root !== undefined &&
          root.channelId === room.id &&
          root.threadId === null &&
          params.before === undefined
        )
          list = [root, ...list];
        return reply(200, { messages: list });
      }),
      getThread: within((scope, params) => {
        const info = readableThread(scope, params.threadId);
        return info === undefined
          ? fail(404, "not_found", "Thread not found")
          : reply(200, shown(scope, info));
      }),
      listThreads: within((scope, params) => {
        const tab = typeof params.tab === "string" ? params.tab : "all";
        const q = typeof params.q === "string" ? params.q.toLowerCase() : "";
        const list = this.threads.filter(
          (info) =>
            this.room(scope, info.channelId) !== undefined &&
            (tab === "all"
              ? info.state !== "archived"
              : tab === "working"
                ? info.working
                : tab === "assignments"
                  ? info.assignment !== null
                  : info.state === tab) &&
            (params.actionNeeded === undefined || info.actionNeeded) &&
            (params.mine === undefined || info.createdBy.id === scope.user.id) &&
            (q === "" || info.title.toLowerCase().includes(q) || info.openingText.toLowerCase().includes(q)),
        );
        const limit = Number(params.limit ?? 30) || 30;
        const start = typeof params.cursor === "string" ? Number(params.cursor) : 0;
        const page = list.slice(start, start + limit);
        const next = start + limit < list.length ? String(start + limit) : null;
        return reply(200, { threads: page.map((info) => shown(scope, info)), nextCursor: next });
      }),
      followThread: within((scope, params) => {
        const root = this.host.messages().find((m) => m.id === params.threadId && m.threadId === null);
        if (root === undefined || this.room(scope, root.channelId) === undefined)
          return fail(404, "not_found", "Thread not found");
        this.thread(root.id, scope.user.id);
        this.followers.set(root.id, new Set(this.followers.get(root.id)).add(scope.user.id));
        return reply(200, { threadId: root.id, following: true });
      }),
      unfollowThread: within((scope, params) => {
        const info = readableThread(scope, params.threadId);
        if (info === undefined) return fail(404, "not_found", "Thread not found");
        this.followers.get(info.id)?.delete(scope.user.id);
        return reply(200, { threadId: info.id, following: false });
      }),
      runActionOnThread: within((scope, params) => {
        const info = readableThread(scope, params.threadId);
        if (info === undefined) return fail(404, "not_found", "Thread not found");
        if (!shown(scope, info).manageable)
          return fail(403, "forbidden", "Only who started the thread or an admin can change it");
        const next = { close: "closed", reopen: "open", unarchive: "open", archive: "archived" } as const;
        const state = next[params.action as keyof typeof next];
        if (state === undefined) return fail(400, "invalid_request", "Unknown action");
        info.state = state;
        return reply(200, shown(scope, info));
      }),
      listChannelMembers: within((scope, params) => {
        const room = this.room(scope, params.channelId);
        if (room === undefined) return notFound();
        const agents = [...this.agentsIn(scope.workspaceId, room.id)].map((id) => ({ id, type: "agent" }));
        return reply(200, { members: [...room.memberIds.map((id) => ({ id, type: "person" })), ...agents] });
      }),
      createChannelMember: within((scope, params) => {
        const room = this.room(scope, params.channelId);
        if (room === undefined) return notFound();
        // As on the server: a direct message keeps its two, and only someone in the channel adds.
        if (this.isDm(scope, room.id)) return fail(403, "forbidden", "Direct messages have fixed members");
        if (!room.memberIds.includes(scope.user.id))
          return fail(403, "forbidden", "Join the channel to add people");
        if (typeof params.agentId === "string") {
          const agent = this.host.agents(scope.workspaceId).find((each) => each.id === params.agentId);
          if (agent === undefined || agent.archivedAt !== null)
            return fail(404, "not_found", "Agent not found");
          this.roster(scope.workspaceId, room.id).add(agent.id);
          return reply(204, null);
        }
        const person = this.host.people(scope.workspaceId).find((each) => each.userId === params.userId);
        if (person === undefined) return fail(404, "not_found", "Member not found");
        if (!room.memberIds.includes(person.userId)) room.memberIds.push(person.userId);
        return reply(204, null);
      }),
      deleteChannelMemberPerson: within((scope, params) => {
        const room = this.room(scope, params.channelId);
        if (room === undefined) return notFound();
        if (this.isDm(scope, room.id)) return fail(403, "forbidden", "Direct messages have fixed members");
        const self = params.personId === scope.user.id;
        if (!self && !manages(scope.role)) return fail(403, "forbidden", "Forbidden");
        const general = this.host.channels().find((each) => each.id === room.id)?.isGeneral ?? false;
        if (general) return fail(409, "channel.general", "Everyone stays in #general");
        if (!room.memberIds.includes(String(params.personId)))
          return fail(404, "not_found", "Member not found");
        room.memberIds = room.memberIds.filter((id) => id !== params.personId);
        return reply(204, null);
      }),
      deleteChannelMemberAgent: within((scope, params) => {
        const room = this.room(scope, params.channelId);
        if (room === undefined) return notFound();
        if (this.isDm(scope, room.id)) return fail(403, "forbidden", "Direct messages have fixed members");
        if (!manages(scope.role)) return fail(403, "forbidden", "Forbidden");
        if (!this.agentsIn(scope.workspaceId, room.id).has(String(params.agentId)))
          return fail(404, "not_found", "Member not found");
        this.roster(scope.workspaceId, room.id).delete(String(params.agentId));
        return reply(204, null);
      }),
      listChannelPinnedMessages: within((scope, params) => {
        const room = this.room(scope, params.channelId);
        if (room === undefined) return notFound();
        return reply(200, { pins: this.pins.filter((pin) => pin.channelId === room.id) });
      }),
      updateChannelPinnedMessage: within((scope, params) => {
        const room = this.room(scope, params.channelId);
        const message = this.host.messages().find((each) => each.id === params.messageId);
        if (room === undefined || message === undefined || message.channelId !== room.id)
          return fail(404, "not_found", "Message not found");
        const existing = this.pins.find((pin) => pin.messageId === message.id);
        if (existing !== undefined) return reply(200, existing);
        const pin: T.MessagePin = {
          channelId: room.id,
          message,
          messageId: message.id,
          pinnedAt: this.host.now().toISOString(),
          pinnedBy: scope.user.id,
        };
        this.pins.unshift(pin);
        return reply(200, pin);
      }),
      deleteChannelPinnedMessage: within((scope, params) => {
        if (this.room(scope, params.channelId) === undefined) return notFound();
        const before = this.pins.length;
        this.pins = this.pins.filter(
          (pin) => !(pin.channelId === params.channelId && pin.messageId === params.messageId),
        );
        return before === this.pins.length ? fail(404, "not_found", "Pin not found") : reply(204, null);
      }),
      createMessageFeedback: within((scope, params) => {
        const target = this.host.messages().find((m) => m.id === params.messageId);
        if (target === undefined || this.room(scope, target.channelId) === undefined)
          return fail(404, "not_found", "Message not found");
        if (target.author.type !== "agent")
          return fail(400, "invalid_request", "Only agent replies take feedback");
        const body = typeof params.body === "string" ? params.body.trim() : "";
        if (body === "" || body.length > 4000)
          return fail(400, "invalid_request", "Feedback must be 1 to 4000 characters");
        this.feedback.push({ messageId: target.id, body });
        return reply(200, target);
      }),
      getChannelDirectory: within((scope, params) => {
        const room = this.room(scope, params.channelId);
        if (room === undefined) return notFound();
        const people = this.host
          .people(scope.workspaceId)
          .filter((person) => room.memberIds.includes(person.userId))
          .map((person) => ({ id: person.userId, type: "person", name: person.name, handle: person.handle }));
        // A direct message with an agent has that agent alone, answering every message (as the server opens it).
        const dm = this.host.dms(scope.workspaceId).find((each) => each.channelId === room.id);
        const roster =
          dm === undefined
            ? this.agentsIn(scope.workspaceId, room.id)
            : new Set(dm.with.type === "agent" ? [dm.with.id] : []);
        const agents = this.host
          .agents(scope.workspaceId)
          .filter((agent) => agent.archivedAt === null && roster.has(agent.id))
          .map((agent) => ({
            id: agent.id,
            type: "agent",
            name: agent.name,
            handle: agent.handle,
            replyMode: dm === undefined ? (this.host.replyMode(agent.id, room.id) ?? "mention") : "auto",
          }));
        return reply(200, { members: [...agents, ...people] });
      }),
      listChannelActiveRuns: within((scope, params) => {
        if (this.room(scope, params.channelId) === undefined) return notFound();
        const runs = this.runs.flatMap((each) =>
          each.workspaceId === scope.workspaceId && each.active?.channelId === params.channelId
            ? [each.active]
            : [],
        );
        return reply(200, { runs });
      }),
      getRun: within((scope, params) => {
        const stored = this.runs.find(
          (each) => each.workspaceId === scope.workspaceId && each.run.id === params.runId,
        );
        if (stored === undefined || this.room(scope, stored.run.channelId) === undefined)
          return fail(404, "not_found", "Run not found");
        return reply(200, { run: stored.run, steps: stored.steps });
      }),
      cancelRun: within((scope, params) => {
        const stored = this.runs.find(
          (each) => each.workspaceId === scope.workspaceId && each.run.id === params.runId,
        );
        if (stored === undefined) return fail(404, "not_found", "Run not found");
        if (stored.active === null) return fail(409, "run.already_ended", "This run already finished");
        const owner = this.host
          .agents(scope.workspaceId)
          .find((agent) => agent.id === stored.run.agentId)?.ownerUserId;
        const allowed =
          manages(scope.role) || owner === scope.user.id || stored.active.initiatedBy === scope.user.id;
        if (!allowed) return fail(403, "forbidden", "Forbidden");
        const { channelId, agentId, threadId } = stored.active;
        this.endRun(stored.run.id);
        stored.run = { ...stored.run, status: "canceled" };
        this.host.emit(scope.workspaceId, {
          type: "run.stopped",
          runId: stored.run.id,
          agentId,
          channelId,
          threadId,
        });
        return reply(204, null);
      }),
      createDm: within((scope, params) => {
        const agentId = typeof params.agentId === "string" ? params.agentId : undefined;
        const userId = typeof params.userId === "string" ? params.userId : undefined;
        const channelId = this.openDm(scope, agentId === undefined ? { userId } : { agentId });
        return channelId === undefined
          ? fail(404, "not_found", "Member not found")
          : reply(200, { channelId });
      }),
      listPrincipalThreads: within((scope) => {
        const principal = this.principal(scope.workspaceId);
        if (principal === undefined) return fail(404, "not_found", "The workspace has no Principal Agent");
        // Only the threads of the caller's own DM with it, as the server filters them (newest first).
        const dm = this.dmWith(scope, principal.id);
        const list = this.threads
          .filter((info) => dm !== undefined && info.channelId === dm && info.state !== "archived")
          .sort((a, b) =>
            a.lastTouchedAt < b.lastTouchedAt ? 1 : a.lastTouchedAt > b.lastTouchedAt ? -1 : 0,
          );
        return reply(200, { threads: list.map((info) => shown(scope, info)), nextCursor: null });
      }),
      createPrincipalThread: within((scope, params) => {
        const principal = this.principal(scope.workspaceId);
        if (principal === undefined) return fail(404, "not_found", "The workspace has no Principal Agent");
        const body = typeof params.body === "string" ? params.body.trim() : "";
        const clientId = typeof params.clientId === "string" ? params.clientId : "";
        if (body === "") return fail(400, "invalid_request", "Message is empty");
        const channelId = this.openDm(scope, { agentId: principal.id });
        if (channelId === undefined) return fail(404, "not_found", "Member not found");
        // A resend with the same clientId answers the same thread.
        const existing = this.host
          .messages()
          .find((each) => each.clientId === clientId && each.author.id === scope.user.id);
        if (existing !== undefined) return reply(200, shown(scope, this.thread(existing.id, scope.user.id)));
        const at = this.host.now().toISOString();
        const root: T.Message = {
          id: this.host.id("msg"),
          actions: [],
          agentMentionIds: [],
          author: { type: "person", id: scope.user.id },
          body,
          channelId,
          clientId,
          createdAt: at,
          editedAt: null,
          memories: [],
          meta: { spawnsThread: true },
          reactions: [],
          receipts: { claimedBy: [], handled: [], viewedBy: [] },
          replyCount: 0,
          runId: null,
          threadId: null,
          usage: null,
        };
        this.host.messages().push(root);
        const title = typeof params.title === "string" ? params.title.trim() : "";
        const info = this.thread(root.id, scope.user.id, { venue: "dm", title, lastTouchedAt: at });
        this.followers.set(root.id, new Set([scope.user.id]));
        this.host.emit(scope.workspaceId, { type: "message.posted", message: root });
        return reply(201, shown(scope, info));
      }),
    };
  }
}
