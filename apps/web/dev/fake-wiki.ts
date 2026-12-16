// The wiki for the fake server: pages with versions, the tree and a search by title, body and tag,
// renames, moves, pins and locks, the trash, properties, the panel of links, a line diff between two
// versions, and the import of loose Markdown notes. The live draft is the real server's alone: here a
// page has no draft, and publishing one answers with the page as it is. Never part of the production
// build.
import type * as T from "@vanr/contract";
import { deriveWikiProvenance } from "@vanr/engine/wiki/provenance";
import type { FilesHost, FilesReply } from "./fake-files.ts";

type Version = {
  version: number;
  title: string;
  body: string;
  author: T.ActorRef;
  at: string;
  note: string | null;
  promotion?: T.WikiPromotionMeta | null;
};
export type FakePage = {
  workspaceId: string;
  id?: string;
  slug: string;
  docKind?: T.WikiDocKind;
  docStatus?: T.WikiDocStatus;
  officialVersion?: number | null;
  title: string;
  folder: string;
  tags: string[];
  altTitles: string[];
  props: Record<string, unknown>;
  pinned: boolean;
  locked: boolean;
  versions: Version[];
  deletedAt: string | null;
  deletedBy: T.ActorRef | null;
  /** Who reads it: null is the whole workspace. A channel's readers are everyone here. */
  access?:
    | { kind: "private"; userIds: string[]; agentIds: string[] }
    | { kind: "channel"; channelId: string }
    | null;
  agentEdits?: "direct" | "propose";
  parentId?: string | null;
  sortOrder?: number | null;
  icon?: string | null;
  cover?: T.WikiCover | null;
  isTemplate?: boolean;
  favoritedBy?: string[];
  comments?: T.WikiComment[];
  proposals?: T.WikiProposal[];
};

function audienceWithin(target: FakePage["access"], source: FakePage["access"]): boolean {
  if (source == null) return true;
  if (target == null) return false;
  if (source.kind === "channel") return target.kind === "channel" && target.channelId === source.channelId;
  if (target.kind !== "private") return false;
  return (
    target.userIds.every((id) => source.userIds.includes(id)) &&
    target.agentIds.every((id) => source.agentIds.includes(id))
  );
}

const DAY_MS = 86_400_000;
const reply = (status: number, body: unknown): FilesReply => ({ status, body });
const fail = (status: number, code: string, message: string, params?: Record<string, unknown>) =>
  reply(status, { error: params === undefined ? { code, message } : { code, message, params } });
const notFound = () => fail(404, "not_found", "Page not found");
const text = (value: unknown) => (typeof value === "string" ? value : undefined);
const words = (value: unknown) =>
  Array.isArray(value) ? value.filter((each): each is string => typeof each === "string") : undefined;

export function slugify(title: string): string {
  return (
    title
      .normalize("NFD")
      .replace(/\p{Diacritic}/gu, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "") || "page"
  );
}

export class FakeWiki {
  pages: FakePage[] = [];
  /** Each workspace's property definitions, with the version a write must name. */
  defs = new Map<string, { defs: T.WikiPropDef[]; version: number }>();
  reads: T.WikiTopRead[] = [];
  gitConfigs = new Map<string, T.WikiGitConfig>();
  attachments: T.WikiAttachment[] = [];

  constructor(private readonly host: FilesHost & { nameOf?: (userId: string) => string | undefined }) {}

  seed(): void {
    this.pages = [];
    this.defs = new Map();
    this.gitConfigs = new Map();
    this.attachments = [];
    this.defs.set("workspace_birchwood", {
      version: 1,
      defs: [
        { id: "prop_owner", name: "Owner", type: "text" },
        {
          id: "prop_stage",
          name: "Stage",
          type: "select",
          options: [
            { id: "opt_draft", name: "Draft" },
            { id: "opt_live", name: "Live" },
          ],
        },
      ],
    });
    const ana: T.ActorRef = { type: "person", id: "usr_ana" };
    const scout: T.ActorRef = { type: "agent", id: "agt_scout" };
    const at = (days: number) => new Date(this.host.now().getTime() - days * DAY_MS).toISOString();
    const page = (input: Partial<FakePage> & { title: string; versions: Version[] }): FakePage => ({
      workspaceId: "workspace_birchwood",
      slug: slugify(input.title),
      folder: "",
      tags: [],
      altTitles: [],
      props: {},
      pinned: false,
      locked: false,
      deletedAt: null,
      deletedBy: null,
      ...input,
    });
    this.pages.push(
      page({
        title: "Press checklist",
        folder: "Print",
        tags: ["print", "daily"],
        pinned: true,
        props: { prop_owner: "Ana" },
        versions: [
          {
            version: 1,
            title: "Press checklist",
            body: "# Before a run\n\nClean the rollers.",
            author: ana,
            at: at(9),
            note: null,
          },
          {
            version: 2,
            title: "Press checklist",
            body: "# Before a run\n\nClean the rollers and check the [[Ink suppliers]].\n\n## After\n\nCover the press.",
            author: scout,
            at: at(1),
            note: "publish",
          },
        ],
      }),
      page({
        title: "Ink suppliers",
        folder: "Print",
        tags: ["print"],
        versions: [
          {
            version: 1,
            title: "Ink suppliers",
            body: "Two suppliers in Porto.",
            author: ana,
            at: at(4),
            note: null,
          },
        ],
      }),
      page({
        title: "Holidays",
        locked: true,
        versions: [
          {
            version: 1,
            title: "Holidays",
            body: "The shop closes in August.",
            author: { type: "person", id: "usr_jonas" },
            at: at(2),
            note: null,
          },
        ],
      }),
      page({
        title: "Old price list",
        deletedAt: at(3),
        deletedBy: ana,
        versions: [
          {
            version: 1,
            title: "Old price list",
            body: "Prices of 2025.",
            author: ana,
            at: at(30),
            note: null,
          },
        ],
      }),
    );
    const checklist = this.pages[0];
    if (checklist !== undefined)
      checklist.proposals = [
        {
          id: "ann_proposal",
          author: scout,
          createdAt: at(0),
          handledAt: null,
          handledBy: null,
          note: "The press stays warm otherwise.",
          parentVersion: 2,
          status: "pending",
          hunks: [
            {
              id: "h1",
              oldStr: "Cover the press.",
              newStr: "Cover the press and switch it off.",
              status: "pending",
            },
          ],
        },
      ];
    this.pages.push(
      page({
        title: "Salaries",
        access: { kind: "private", userIds: ["usr_ana", "usr_jonas"], agentIds: [] },
        versions: [
          {
            version: 1,
            title: "Salaries",
            body: "Only for the founders.",
            author: ana,
            at: at(5),
            note: null,
          },
        ],
      }),
    );
    this.reads = [{ slug: "press-checklist", title: "Press checklist", total: 12, agents: ["agt_scout"] }];
  }

  /** Who asks, during one call: what they may not read is never there for them. */
  private viewer: string | null = null;

  private readable(page: FakePage): boolean {
    const access = page.access ?? null;
    if (access === null || access.kind === "channel" || this.viewer === null) return true;
    return access.userIds.includes(this.viewer);
  }

  private live(workspaceId: string) {
    return this.pages.filter(
      (page) => page.workspaceId === workspaceId && page.deletedAt === null && this.readable(page),
    );
  }

  private find(workspaceId: string, slug: unknown) {
    return this.live(workspaceId).find((page) => page.slug === slug);
  }

  private defsOf(workspaceId: string) {
    return this.defs.get(workspaceId) ?? { defs: [], version: 0 };
  }

  /** The title's slug, or the first free `-2`, `-3`… in the workspace (the trash counts). */
  private freeSlug(workspaceId: string, title: string): string {
    const base = slugify(title);
    let slug = base;
    for (let n = 2; this.pages.some((page) => page.workspaceId === workspaceId && page.slug === slug); n++)
      slug = `${base}-${n}`;
    return slug;
  }

  private summary(page: FakePage): T.WikiPageSummary {
    const last = page.versions.at(-1) as Version;
    const readableParentId =
      page.parentId != null &&
      this.live(page.workspaceId).some((other) => (other.id ?? `pg_${other.slug}`) === page.parentId)
        ? page.parentId
        : null;
    return {
      agentEdits: page.agentEdits ?? "direct",
      altTitles: page.altTitles,
      cover: page.cover ?? null,
      excerpt: last.body
        .replace(/[#>*[\]]/g, "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 160),
      favorited: this.viewer !== null && (page.favoritedBy ?? []).includes(this.viewer),
      folder: page.folder,
      icon: page.icon ?? null,
      id: page.id ?? `pg_${page.slug}`,
      isTemplate: page.isTemplate ?? false,
      locked: page.locked,
      parentId: readableParentId,
      pinned: page.pinned,
      props: page.props,
      restricted: (page.access ?? null) !== null,
      ...(page.docKind !== undefined && { docKind: page.docKind }),
      ...(page.docStatus !== undefined && { docStatus: page.docStatus }),
      officialVersion:
        page.officialVersion !== undefined
          ? page.officialVersion
          : page.docStatus === "official"
            ? last.version
            : null,
      slug: page.slug,
      sortOrder: page.sortOrder ?? null,
      sourceType: null,
      tags: page.tags,
      title: page.title,
      updatedAt: last.at,
      updatedBy: last.author,
      version: last.version,
    };
  }

  private accessOf(page: FakePage): T.WikiAccess | null {
    const access = page.access ?? null;
    if (access === null) return null;
    if (access.kind === "channel") return { kind: "channel", channelId: access.channelId, channelName: null };
    return {
      kind: "private",
      people: access.userIds.map((id) => ({ id, name: this.host.nameOf?.(id) ?? null })),
      agents: access.agentIds.map((id) => ({ id, name: null })),
    };
  }

  private detail(page: FakePage, scope: { user: T.User; role: T.Role }): T.WikiPage {
    const admin = scope.role === "owner" || scope.role === "admin";
    const isGoverned =
      page.docStatus === "official" ||
      page.docStatus === "archived" ||
      (page.officialVersion ?? null) !== null;
    const isCreator =
      page.versions[0]?.author.type === "person" && page.versions[0]?.author.id === scope.user.id;
    const inbound = this.live(page.workspaceId).filter(
      (other) => other !== page && (other.versions.at(-1)?.body ?? "").includes(`[[${page.title}`),
    );
    return {
      ...this.summary(page),
      access: this.accessOf(page),
      // The server's rule (canManageAccess): an admin, or who created the page while it is unlocked.
      accessEditable: admin || (!page.locked && isCreator),
      agentEditsEditable: admin || (!page.locked && !isGoverned && isCreator),
      authors: [...new Map(page.versions.map((v) => [`${v.author.type}:${v.author.id}`, v.author])).values()],
      body: page.versions.at(-1)?.body ?? "",
      draft: null,
      editable: !page.locked || admin,
      history: [...page.versions].reverse().map(({ version, author, at, note, promotion }) => ({
        version,
        author,
        at,
        note,
        promotion: promotion ?? null,
      })),
      inboundLinks: inbound.map((other) => ({ slug: other.slug, title: other.title })),
      reads: {
        agents: [],
        last: null,
        total: this.reads.find((read) => read.slug === page.slug)?.total ?? 0,
      },
    };
  }

  private setStatus(
    scope: { workspaceId: string; user: T.User },
    id: unknown,
    status: "open" | "resolved",
  ): FilesReply {
    const page = this.live(scope.workspaceId).find((each) => (each.comments ?? []).some((c) => c.id === id));
    const comment = page?.comments?.find((each) => each.id === id);
    if (comment === undefined) return notFound();
    comment.status = status;
    comment.handledBy = status === "resolved" ? { type: "person", id: scope.user.id } : null;
    comment.handledAt = status === "resolved" ? this.host.now().toISOString() : null;
    return reply(200, comment);
  }

  private save(
    page: FakePage,
    author: T.User,
    change: Partial<Pick<Version, "title" | "body">>,
    note: string | null,
  ) {
    const last = page.versions.at(-1) as Version;
    if (page.docStatus === "official") {
      page.officialVersion = page.officialVersion ?? last.version;
      page.docStatus = "draft";
    }
    page.versions.push({
      version: last.version + 1,
      title: change.title ?? last.title,
      body: change.body ?? last.body,
      author: { type: "person", id: author.id },
      at: this.host.now().toISOString(),
      note,
    });
  }

  operations(): Record<
    string,
    (params: Record<string, unknown>, session: string | undefined, raw: unknown) => FilesReply
  > {
    type Scope = { workspaceId: string; user: T.User; role: T.Role };
    const within =
      (handler: (scope: Scope, params: Record<string, unknown>) => FilesReply) =>
      (params: Record<string, unknown>, session: string | undefined) => {
        const scope = this.host.scope(params, session);
        if ("status" in scope) return scope;
        this.viewer = scope.user.id;
        try {
          return handler(scope, params);
        } finally {
          this.viewer = null;
        }
      };
    const onPage = (handler: (scope: Scope, page: FakePage, params: Record<string, unknown>) => FilesReply) =>
      within((scope, params) => {
        const page = this.find(scope.workspaceId, params.pageId);
        return page === undefined ? notFound() : handler(scope, page, params);
      });
    const writable = (
      handler: (scope: Scope, page: FakePage, params: Record<string, unknown>) => FilesReply,
    ) =>
      onPage((scope, page, params) =>
        page.locked && scope.role !== "owner" && scope.role !== "admin"
          ? fail(423, "wiki.locked", "The page is locked")
          : handler(scope, page, params),
      );
    const admin = (scope: Scope) => scope.role === "owner" || scope.role === "admin";
    return {
      listWikiPages: within((scope) =>
        reply(200, { pages: this.live(scope.workspaceId).map((page) => this.summary(page)) }),
      ),
      getWikiSearch: within((scope, params) => {
        const q = (text(params.q) ?? "").toLowerCase();
        const pages = this.live(scope.workspaceId).filter((page) =>
          [page.title, page.versions.at(-1)?.body ?? "", ...page.tags].some((field) =>
            field.toLowerCase().includes(q),
          ),
        );
        return reply(200, { pages: pages.slice(0, 50).map((page) => this.summary(page)) });
      }),
      searchWikiMentions: within((scope, params) => {
        const q = (text(params.q) ?? "").trim().toLowerCase();
        const kind = text(params.kind);
        if (
          kind !== undefined &&
          !["page", "person", "agent", "sector", "base", "row", "issue"].includes(kind)
        ) {
          return fail(400, "invalid_query", "Invalid mention kind");
        }
        const rawLimit = Number(params.limit ?? 20);
        const limit = Number.isFinite(rawLimit) ? Math.min(50, Math.max(1, Math.trunc(rawLimit))) : 20;
        const items: T.WikiMentionCandidate[] = [];
        if (!kind || kind === "page") {
          for (const page of this.live(scope.workspaceId)) {
            if (
              q &&
              !page.title.toLowerCase().includes(q) &&
              !page.slug.toLowerCase().includes(q) &&
              !page.folder.toLowerCase().includes(q)
            ) {
              continue;
            }
            items.push({
              kind: "page",
              id: page.id ?? `pg_${page.slug}`,
              label: page.title,
              subtitle: page.folder || null,
              slug: page.slug,
              folder: page.folder,
              icon: page.icon ?? null,
              href: `/workspace/${encodeURIComponent(scope.workspaceId)}/wiki/${encodeURIComponent(page.slug)}`,
            });
          }
        }
        return reply(200, { items: items.slice(0, limit) });
      }),
      resolveWikiMentions: within((_scope, params) => {
        const refs = Array.isArray(params.refs) ? (params.refs as T.WikiMentionRef[]) : [];
        const mentions: T.WikiResolvedMention[] = refs.map((ref) => ({
          kind: ref.kind,
          id: ref.id,
          accessible: false,
          label: null,
          subtitle: null,
          href: null,
        }));
        return reply(200, { mentions });
      }),
      getWikiPage: onPage((scope, page) => reply(200, this.detail(page, scope))),
      createWikiPage: within((scope, params) => {
        const rawTitle = text(params.title)?.trim() ?? "";
        const title = rawTitle === "" ? "Untitled" : rawTitle;
        const slug = this.freeSlug(scope.workspaceId, title);
        const parentId = typeof params.parentId === "string" ? params.parentId : null;
        let parent: FakePage | undefined;
        if (parentId !== null) {
          parent = this.live(scope.workspaceId).find(
            (other) => (other.id ?? `pg_${other.slug}`) === parentId,
          );
          if (parent === undefined) return notFound();
        }
        const cloneAccess = (value: FakePage["access"]): FakePage["access"] => {
          if (value == null) return null;
          return value.kind === "channel"
            ? { kind: "channel", channelId: value.channelId }
            : { kind: "private", userIds: [...value.userIds], agentIds: [...value.agentIds] };
        };
        const parseRawAccess = (raw: T.WikiAccessInput): FakePage["access"] =>
          raw === null
            ? null
            : raw.kind === "channel"
              ? { kind: "channel", channelId: raw.channelId }
              : {
                  kind: "private",
                  userIds: [...new Set([...raw.userIds, scope.user.id])],
                  agentIds: [...raw.agentIds],
                };
        const rawAccess = params.access as T.WikiAccessInput | undefined;
        const inheritParent = params.inheritParentAccess === true && parent !== undefined;
        const parentAccess = cloneAccess(parent?.access ?? null);
        let access: FakePage["access"] = null;
        let resolvedBody = text(params.body);
        let resolvedIcon = typeof params.icon === "string" ? params.icon.trim() || null : undefined;
        let resolvedCover =
          params.cover !== null && typeof params.cover === "object"
            ? (params.cover as T.WikiCover)
            : params.cover === null
              ? null
              : undefined;

        if (typeof params.fromTemplateId === "string") {
          const tmpl = this.live(scope.workspaceId).find(
            (other) => (other.id ?? `pg_${other.slug}`) === params.fromTemplateId,
          );
          if (tmpl === undefined) return notFound();
          if (tmpl.isTemplate !== true) {
            return fail(400, "wiki.template.invalid", "The selected page is not a template");
          }
          const tmplAccess = cloneAccess(tmpl.access ?? null);
          if (rawAccess !== undefined) {
            const requested = parseRawAccess(rawAccess);
            if (!audienceWithin(requested, tmplAccess)) {
              return fail(
                403,
                "wiki.template.access",
                "A page created from a restricted template cannot have a wider audience than the template",
              );
            }
            access = requested;
          } else if (inheritParent) {
            if (!audienceWithin(parentAccess, tmplAccess)) {
              return fail(
                403,
                "wiki.template.access",
                "A page created from a restricted template cannot have a wider audience than the template",
              );
            }
            access = parentAccess;
          } else {
            access = tmplAccess;
          }
          if (resolvedBody === undefined) resolvedBody = tmpl.versions.at(-1)?.body ?? "";
          if (resolvedIcon === undefined) resolvedIcon = tmpl.icon ?? null;
          if (resolvedCover === undefined) resolvedCover = tmpl.cover ?? null;
        } else if (rawAccess !== undefined) {
          access = parseRawAccess(rawAccess);
        } else if (inheritParent) {
          access = parentAccess;
        }
        const page: FakePage = {
          workspaceId: scope.workspaceId,
          slug,
          title,
          folder: text(params.folder) ?? "",
          tags: words(params.tags) ?? [],
          altTitles: [],
          props: {},
          pinned: false,
          locked: false,
          access,
          parentId,
          sortOrder: typeof params.sortOrder === "number" ? params.sortOrder : null,
          icon: resolvedIcon ?? null,
          cover: resolvedCover ?? null,
          isTemplate: params.isTemplate === true,
          deletedAt: null,
          deletedBy: null,
          versions: [
            {
              version: 1,
              title,
              body: resolvedBody ?? "",
              author: { type: "person", id: scope.user.id },
              at: this.host.now().toISOString(),
              note: null,
            },
          ],
        };
        this.pages.push(page);
        return reply(201, this.detail(page, scope));
      }),
      renameWikiPage: writable((scope, page, params) => {
        const title = text(params.title)?.trim() ?? "";
        if (title === "") return fail(400, "invalid_request", "A title is needed");
        const before = page.title;
        page.title = title;
        this.save(page, scope.user, { title }, `renamed from "${before}"`);
        return reply(200, { ...this.detail(page, scope), relinked: { rewritten: [], skipped: [] } });
      }),
      moveWikiPage: writable((scope, page, params) => {
        if (params.folder === undefined && params.parentId === undefined && params.sortOrder === undefined) {
          return fail(400, "wiki.move.empty", "Provide at least one of folder, parentId, or sortOrder");
        }
        if (
          params.sortOrder !== undefined &&
          params.sortOrder !== null &&
          (typeof params.sortOrder !== "number" || !Number.isFinite(params.sortOrder))
        ) {
          return fail(400, "wiki.move.sort_order", "Sort order must be a finite number");
        }
        const selfId = page.id ?? `pg_${page.slug}`;
        if (params.parentId !== undefined && params.parentId !== null) {
          if (typeof params.parentId !== "string" || params.parentId.length === 0) {
            return fail(400, "wiki.move.parent", "Invalid parent page id");
          }
          if (params.parentId === selfId) {
            return fail(400, "wiki.move.cycle", "A page cannot be moved inside itself or its descendants");
          }
          const target = this.live(scope.workspaceId).find(
            (other) => (other.id ?? `pg_${other.slug}`) === params.parentId,
          );
          if (target === undefined) return notFound();
          const byId = new Map<string, FakePage>();
          for (const other of this.pages) {
            if (other.workspaceId === scope.workspaceId) byId.set(other.id ?? `pg_${other.slug}`, other);
          }
          const visited = new Set<string>([selfId, params.parentId]);
          let cursor = target.parentId ?? null;
          while (cursor !== null) {
            if (cursor === selfId || visited.has(cursor)) {
              return fail(400, "wiki.move.cycle", "A page cannot be moved inside itself or its descendants");
            }
            visited.add(cursor);
            cursor = byId.get(cursor)?.parentId ?? null;
          }
          page.parentId = params.parentId;
        } else if (params.parentId === null) {
          page.parentId = null;
        }
        if (params.folder !== undefined) {
          page.folder = text(params.folder) ?? "";
        }
        if (params.sortOrder !== undefined) {
          page.sortOrder = params.sortOrder;
        }
        return reply(200, this.detail(page, scope));
      }),
      updateWikiPageMeta: writable((scope, page, params) => {
        if (params.agentEdits !== undefined) {
          const isGoverned =
            page.docStatus === "official" ||
            page.docStatus === "archived" ||
            (page.officialVersion ?? null) !== null;
          const isCreator =
            page.versions[0]?.author.type === "person" && page.versions[0]?.author.id === scope.user.id;
          if (!admin(scope) && (isGoverned || !isCreator)) {
            return fail(
              403,
              "wiki.agent_edits.owner",
              "Only who created the page, the sector's lead or an admin can change how agents edit it",
            );
          }
        }
        if (params.parentVersion !== page.versions.at(-1)?.version)
          return fail(409, "wiki.stale_draft", "Someone saved a newer version", {
            currentVersion: page.versions.at(-1)?.version,
          });
        const tags = words(params.tags);
        const altTitles = words(params.altTitles);
        let versioned = false;
        if (tags !== undefined) {
          page.tags = tags;
          versioned = true;
        }
        if (altTitles !== undefined) {
          page.altTitles = altTitles;
          versioned = true;
        }
        if (typeof params.props === "object" && params.props !== null) {
          for (const [id, value] of Object.entries(params.props)) {
            if (value === null) delete page.props[id];
            else page.props[id] = value;
          }
          versioned = true;
        }
        if (params.agentEdits === "direct" || params.agentEdits === "propose") {
          page.agentEdits = params.agentEdits;
        }
        if (params.icon === null) page.icon = null;
        else if (typeof params.icon === "string") page.icon = params.icon.trim() || null;
        if (params.cover === null) page.cover = null;
        else if (typeof params.cover === "object" && params.cover !== null)
          page.cover = params.cover as T.WikiCover;
        if (typeof params.isTemplate === "boolean") page.isTemplate = params.isTemplate;
        if (versioned) this.save(page, scope.user, {}, "meta");
        return reply(200, this.detail(page, scope));
      }),
      favoriteWikiPage: onPage((scope, page) => {
        const list = page.favoritedBy ?? [];
        if (!list.includes(scope.user.id)) page.favoritedBy = [...list, scope.user.id];
        return reply(204, null);
      }),
      unfavoriteWikiPage: onPage((scope, page) => {
        page.favoritedBy = (page.favoritedBy ?? []).filter((id) => id !== scope.user.id);
        return reply(204, null);
      }),
      applyWikiTemplate: writable((scope, page, params) => {
        const last = page.versions.at(-1) as Version;
        if (params.parentVersion !== undefined && params.parentVersion !== last.version)
          return fail(409, "wiki.stale_draft", "Someone saved a newer version", {
            currentVersion: last.version,
          });
        if (last.body.trim() !== "")
          return fail(409, "wiki.not_empty", "Templates can only be applied to an empty page");
        const tmpl = this.live(scope.workspaceId).find(
          (each) => (each.id ?? `pg_${each.slug}`) === params.templateId,
        );
        if (tmpl === undefined) return notFound();
        if (tmpl === page || tmpl.isTemplate !== true)
          return fail(400, "wiki.template.invalid", "The selected page is not a template");
        if (!audienceWithin(page.access ?? null, tmpl.access ?? null))
          return fail(403, "wiki.template.access", "This page has a wider audience than the template");
        if (tmpl.icon != null) page.icon = tmpl.icon;
        if (tmpl.cover != null) page.cover = tmpl.cover;
        const body = tmpl.versions.at(-1)?.body ?? "";
        this.save(page, scope.user, { body }, `applied template "${tmpl.title}"`);
        return reply(200, this.detail(page, scope));
      }),
      pinWikiPage: onPage((scope, page, params) => {
        page.pinned = params.pinned === true;
        return reply(200, this.detail(page, scope));
      }),
      lockWikiPage: onPage((scope, page, params) => {
        if (!admin(scope)) return fail(403, "forbidden", "Only admins can lock pages");
        page.locked = params.locked === true;
        return reply(200, this.detail(page, scope));
      }),
      deleteWikiPage: onPage((scope, page) => {
        const first = page.versions[0]?.author;
        if (!admin(scope) && (page.locked || first?.id !== scope.user.id))
          return fail(403, "forbidden", "Only who created the page or an admin can delete it");
        page.deletedAt = this.host.now().toISOString();
        page.deletedBy = { type: "person", id: scope.user.id };
        return reply(204, null);
      }),
      getWikiTrash: within((scope) =>
        reply(200, {
          pages: this.pages
            .filter(
              (page) =>
                page.workspaceId === scope.workspaceId && page.deletedAt !== null && this.readable(page),
            )
            .map((page) => ({
              slug: page.slug,
              title: page.title,
              folder: page.folder,
              deletedAt: page.deletedAt,
              deletedBy: page.deletedBy,
              expungeAt: new Date(Date.parse(page.deletedAt ?? "") + 30 * DAY_MS).toISOString(),
              canPurge: admin(scope) || page.versions[0]?.author.id === scope.user.id,
            })),
        }),
      ),
      restoreWikiTrash: within((scope, params) => {
        const page = this.pages.find(
          (each) =>
            each.workspaceId === scope.workspaceId && each.slug === params.trashId && each.deletedAt !== null,
        );
        if (page === undefined) return notFound();
        page.deletedAt = null;
        page.deletedBy = null;
        return reply(200, this.detail(page, scope));
      }),
      deleteWikiTrash: within((scope, params) => {
        const before = this.pages.length;
        this.pages = this.pages.filter(
          (page) =>
            !(
              page.workspaceId === scope.workspaceId &&
              page.slug === params.trashId &&
              page.deletedAt !== null
            ),
        );
        return this.pages.length === before ? notFound() : reply(204, null);
      }),
      getWikiPageHistory: onPage((scope, page) => reply(200, { versions: this.detail(page, scope).history })),
      getWikiPageDiff: onPage((_scope, page, params) => {
        const last = page.versions.at(-1) as Version;
        const pick = (value: unknown, fallback: number) =>
          page.versions.find((v) => v.version === Number(value ?? fallback)) ?? last;
        const to = pick(params.to, last.version);
        const from = pick(params.from, Math.max(1, to.version - 1));
        const before = from.body.split("\n");
        const after = to.body.split("\n");
        const lines: T.WikiDiff["lines"] = [
          ...before
            .filter((line) => !after.includes(line))
            .map((line) => ({ kind: "del" as const, text: line })),
          ...after.map((line) => ({
            kind: before.includes(line) ? ("same" as const) : ("add" as const),
            text: line,
          })),
        ];
        const ref = (v: Version) => ({
          version: v.version,
          at: v.at,
          author: v.author,
          note: v.note,
          title: v.title,
        });
        return reply(200, {
          from: ref(from),
          to: ref(to),
          lines: from === to ? [] : lines,
          props: [],
          stats: {
            added: lines.filter((l) => l.kind === "add").length,
            removed: lines.filter((l) => l.kind === "del").length,
          },
        });
      }),
      restoreWikiPageVersion: writable((scope, page, params) => {
        const from = page.versions.find((v) => v.version === Number(params.versionId));
        if (from === undefined) return notFound();
        if (params.parentVersion !== page.versions.at(-1)?.version)
          return fail(409, "wiki.stale_draft", "Someone saved a newer version");
        this.save(page, scope.user, { body: from.body }, `restored version ${from.version}`);
        return reply(200, this.detail(page, scope));
      }),
      getWikiPageVersion: onPage((_scope, page, params) => {
        const version = page.versions.find((each) => each.version === Number(params.versionId));
        return version === undefined
          ? notFound()
          : reply(200, { version: version.version, body: version.body });
      }),
      getWikiPagePanel: onPage((_scope, page) => {
        const body = page.versions.at(-1)?.body ?? "";
        const outline = body.split("\n").flatMap((line, at) => {
          const heading = /^(#{1,6})\s+(.*)$/.exec(line);
          return heading === null
            ? []
            : [{ level: (heading[1] ?? "#").length, line: at + 1, text: heading[2] ?? "" }];
        });
        const outgoing = [...body.matchAll(/\[\[([^\]|#]+)\]\]/g)].map((match) => {
          const target = match[1] ?? "";
          const found = this.live(page.workspaceId).find(
            (other) => other.title.toLowerCase() === target.toLowerCase(),
          );
          return {
            target,
            anchor: null,
            label: null,
            embed: false,
            page: found === undefined ? null : { slug: found.slug, title: found.title },
            state: found === undefined ? ("missing" as const) : ("ok" as const),
          };
        });
        const inboundLinks = this.live(page.workspaceId)
          .filter(
            (other) => other !== page && (other.versions.at(-1)?.body ?? "").includes(`[[${page.title}`),
          )
          .map((other) => ({
            slug: other.slug,
            title: other.title,
            count: 1,
            snippet: other.versions.at(-1)?.body.slice(0, 80) ?? "",
          }));
        return reply(200, { outline, outgoing, inboundLinks, mentions: [] });
      }),
      publishWikiPageDraft: onPage((scope, page) => reply(200, this.detail(page, scope))),
      deleteWikiPageDraft: onPage((scope, page) => reply(200, this.detail(page, scope))),
      getWikiReads: within((scope) =>
        reply(
          200,
          this.reads.filter((read) => this.find(scope.workspaceId, read.slug) !== undefined),
        ),
      ),
      listWikiProps: within((scope) => reply(200, this.defsOf(scope.workspaceId))),
      setWikiProps: within((scope, params) => {
        const current = this.defsOf(scope.workspaceId);
        if (params.parentVersion !== current.version)
          return fail(409, "wiki.props_changed", "The properties changed");
        const next = { defs: (params.defs as T.WikiPropDef[]) ?? [], version: current.version + 1 };
        this.defs.set(scope.workspaceId, next);
        return reply(200, next);
      }),
      setWikiPageAccess: onPage((scope, page, params) => {
        // As the server's accessManagerOnly: an admin, or who created the page while it is unlocked.
        if (!admin(scope) && page.locked) return fail(403, "wiki.page_locked", "This page is locked");
        if (!admin(scope) && page.versions[0]?.author.id !== scope.user.id)
          return fail(
            403,
            "wiki.access.owner",
            "Only who created the page or an admin can change who reads it",
          );
        const access = params.access as T.WikiAccessInput;
        // As the server does: a page that becomes restricted gets a new address, so the old one no
        // longer tells it exists.
        if ((page.access ?? null) === null && access !== null)
          page.slug = `${page.slug}-${this.host.id("r")}`;
        page.access =
          access === null
            ? null
            : access.kind === "channel"
              ? access
              : {
                  kind: "private",
                  userIds: [...new Set([...access.userIds, scope.user.id])],
                  agentIds: access.agentIds,
                };
        return reply(200, this.detail(page, scope));
      }),
      getWikiPageAnnotations: onPage((_scope, page) =>
        reply(200, { comments: page.comments ?? [], proposals: page.proposals ?? [] }),
      ),
      createWikiPageComment: onPage((scope, page, params) => {
        const body = text(params.body)?.trim() ?? "";
        if (body === "") return fail(400, "invalid_request", "A comment needs text");
        const parentId = text(params.parentId) ?? null;
        const anchor = (params.anchor as T.WikiAnchor | undefined) ?? null;
        const comment: T.WikiComment = {
          id: this.host.id("ann"),
          agentId: null,
          anchor: parentId === null ? anchor : null,
          anchorState:
            parentId === null && anchor !== null
              ? (page.versions.at(-1)?.body ?? "").includes(anchor.quote)
                ? "ok"
                : "orphan"
              : null,
          author: { type: "person", id: scope.user.id },
          body,
          createdAt: this.host.now().toISOString(),
          handledAt: null,
          handledBy: null,
          parentId,
          status: "open",
        };
        page.comments = [...(page.comments ?? []), comment];
        return reply(201, comment);
      }),
      resolveWikiAnnotation: within((scope, params) =>
        this.setStatus(scope, params.annotationId, "resolved"),
      ),
      reopenWikiAnnotation: within((scope, params) => this.setStatus(scope, params.annotationId, "open")),
      deleteWikiAnnotation: within((scope, params) => {
        const page = this.live(scope.workspaceId).find((each) =>
          (each.comments ?? []).some((c) => c.id === params.annotationId),
        );
        if (page === undefined) return notFound();
        page.comments = (page.comments ?? []).filter(
          (c) => c.id !== params.annotationId && c.parentId !== params.annotationId,
        );
        return reply(204, null);
      }),
      decideWikiAnnotation: within((scope, params) => {
        const page = this.live(scope.workspaceId).find((each) =>
          (each.proposals ?? []).some((p) => p.id === params.annotationId),
        );
        const proposal = page?.proposals?.find((each) => each.id === params.annotationId);
        if (page === undefined || proposal === undefined) return notFound();
        // Deciding writes the page: the same rule as any other write of it.
        if (page.locked && !admin(scope)) return fail(403, "wiki.page_locked", "This page is locked");
        const decisions = (params.decisions as { hunkId: string; accept: boolean }[]) ?? [];
        let body = page.versions.at(-1)?.body ?? "";
        for (const decision of decisions) {
          const hunk = proposal.hunks.find((each) => each.id === decision.hunkId);
          if (hunk === undefined || hunk.status !== "pending") continue;
          if (!decision.accept) hunk.status = "rejected";
          else if (body.split(hunk.oldStr).length === 2) {
            // A function keeps the new text literal (`$&` and the like are not patterns here).
            body = body.replace(hunk.oldStr, () => hunk.newStr);
            hunk.status = "accepted";
          } else hunk.status = "stale";
        }
        if (body !== page.versions.at(-1)?.body)
          this.save(page, scope.user, { body }, `proposal ${proposal.id}`);
        if (proposal.hunks.every((hunk) => hunk.status !== "pending")) {
          proposal.status = "done";
          proposal.handledAt = this.host.now().toISOString();
          proposal.handledBy = { type: "person", id: scope.user.id };
        }
        return reply(200, { proposal, page: this.detail(page, scope) });
      }),
      listWikiAttachments: within(() => reply(200, { attachments: this.attachments })),
      getWikiPageProvenance: within((scope, params) => {
        const page = this.find(scope.workspaceId, params.pageId);
        if (page === undefined) return notFound();
        return reply(
          200,
          deriveWikiProvenance(
            page.versions.map((v) => ({
              version: v.version,
              body: v.body,
              author: v.author,
              createdAt: v.at,
            })),
          ),
        );
      }),
      getWikiGitConfig: within((scope) => {
        if (!admin(scope)) return fail(403, "forbidden", "Only workspace admins can manage Wiki Git sync");
        return reply(
          200,
          this.gitConfigs.get(scope.workspaceId) ?? {
            configured: false,
            remoteUrl: null,
            branch: "main",
            baseDir: "",
            username: null,
            hasToken: false,
            tokenPreview: null,
            lastSyncAt: null,
            lastCommitSha: null,
            lastError: null,
            lastSync: null,
          },
        );
      }),
      setWikiGitConfig: within((scope, params) => {
        if (!admin(scope)) return fail(403, "forbidden", "Only workspace admins can manage Wiki Git sync");
        const prev = this.gitConfigs.get(scope.workspaceId);
        const token = typeof params.token === "string" ? params.token : undefined;
        const next: T.WikiGitConfig = {
          configured: true,
          remoteUrl: text(params.remoteUrl) ?? "",
          branch: text(params.branch) ?? "main",
          baseDir: text(params.baseDir) ?? "",
          username: params.username === null ? null : (text(params.username) ?? prev?.username ?? null),
          hasToken: token !== undefined ? token.length > 0 : (prev?.hasToken ?? false),
          tokenPreview:
            token !== undefined
              ? token.length >= 8
                ? `…${token.slice(-4)}`
                : token.length > 0
                  ? "••••"
                  : null
              : (prev?.tokenPreview ?? null),
          lastSyncAt: prev?.lastSyncAt ?? null,
          lastCommitSha: prev?.lastCommitSha ?? null,
          lastError: null,
          lastSync: prev?.lastSync ?? null,
        };
        this.gitConfigs.set(scope.workspaceId, next);
        return reply(200, next);
      }),
      deleteWikiGitConfig: within((scope) => {
        if (!admin(scope)) return fail(403, "forbidden", "Only workspace admins can manage Wiki Git sync");
        this.gitConfigs.delete(scope.workspaceId);
        return reply(204, null);
      }),
      syncWikiGit: within((scope) => {
        if (!admin(scope)) return fail(403, "forbidden", "Only workspace admins can run Wiki Git sync");
        const cfg = this.gitConfigs.get(scope.workspaceId);
        if (!cfg?.configured)
          return fail(400, "wiki.git.not_configured", "Configure a Git repository before syncing");
        const at = this.host.now().toISOString();
        const sha = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
        const allWsPages = this.pages.filter(
          (p) => p.workspaceId === scope.workspaceId && p.deletedAt === null,
        );
        const skippedRestricted = allWsPages.filter((p) => (p.access ?? null) !== null).length;
        const summary: T.WikiGitSyncSummary = {
          at,
          commitSha: sha,
          conflicts: [],
          created: 0,
          updated: 0,
          deleted: 0,
          pushed: allWsPages.length - skippedRestricted,
          skippedRestricted,
          status: "ok",
        };
        const updated: T.WikiGitConfig = {
          ...cfg,
          lastSyncAt: at,
          lastCommitSha: sha,
          lastError: null,
          lastSync: summary,
        };
        this.gitConfigs.set(scope.workspaceId, updated);
        return reply(200, { config: updated, summary });
      }),
      importWiki: within((scope, params) => {
        const files = Array.isArray(params.files) ? (params.files as { path: string; text: string }[]) : [];
        let created = 0;
        for (const file of files) {
          const title = (file.path.split("/").pop() ?? file.path).replace(/\.md$/i, "");
          const folder = file.path.split("/").slice(0, -1).join("/");
          this.pages.push({
            workspaceId: scope.workspaceId,
            slug: this.freeSlug(scope.workspaceId, title),
            title,
            folder,
            tags: [],
            altTitles: [],
            props: {},
            pinned: false,
            locked: false,
            deletedAt: null,
            deletedBy: null,
            versions: [
              {
                version: 1,
                title,
                body: file.text,
                author: { type: "person", id: scope.user.id },
                at: this.host.now().toISOString(),
                note: "import",
              },
            ],
          });
          created += 1;
        }
        return reply(200, { created, skipped: 0, failed: [] });
      }),
      exportWiki: within(() => ({
        status: 200,
        body: null,
        bytes: { data: new TextEncoder().encode("zip"), type: "application/zip" },
      })),
    };
  }
}

/**
 * The live page's socket in tests and the fake server: it never opens, as a server without the live
 * document would. A page then shows its published text, read only, with "connecting" as its state.
 */
export class IdleWikiSocket {
  readonly url: string;
  readyState = 0;
  binaryType = "arraybuffer";
  onopen: unknown = null;
  onclose: unknown = null;
  onerror: unknown = null;
  onmessage: unknown = null;
  constructor(url: string) {
    this.url = url;
  }
  addEventListener(): void {}
  removeEventListener(): void {}
  send(): void {}
  close(): void {}
}
