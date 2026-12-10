// The workspace's search: what the person can read, in groups by kind, the most useful kind first.
// The server reads the operators (`from:`, `in:`, `has:`, `is:`, `before:`, `after:`, quotes and
// `-`). A question goes to the Principal Agent: Enter in the field, or the one action of an empty
// page, opens its conversation with the text already written. The query lives in the address, and so
// does the kind whose every result is open, so a search can be shared and the back button works.

import { type QueryClient, useQueries, useQueryClient } from "@tanstack/react-query";
import type { VanrClient } from "@vanr/client";
import { queryKey, shouldRetry, useApiQuery, useVanrClient } from "@vanr/client/react";
import type { SearchHit, SearchKind } from "@vanr/contract";
import { Button, Group, Icon, Row, Screen } from "@vanr/ui";
import {
  BookOpen,
  CircleDot,
  type LucideIcon,
  MessageSquare,
  MessagesSquare,
  Paperclip,
  Rows3,
  Search,
  SlidersHorizontal,
} from "lucide-react";
import { cloneElement, type ReactElement, useDeferredValue, useEffect, useId, useRef, useState } from "react";
import { z } from "zod";
import { useRuntime } from "../../../app/context.tsx";
import { AppLink, useGo, useRouteParams, useSearch } from "../../../app/navigation.tsx";
import { ScreenError, ScreenLoading, useDocumentTitle } from "../../../app/screens.tsx";
import { useMessages } from "../../../i18n/react.tsx";
import { highlightParts, Marked, TITLE_MAX, useRelativeTime } from "../shared.tsx";

/** The server returns at most this many hits of each kind. */
export const PER_KIND = 30;
/** A group shows this many before its "Show all". */
export const FIRST = 5;
const MIN_QUERY = 2;

/** The kinds the page asks for, in the order of how useful they are. */
export const SEARCH_KINDS = [
  "wiki",
  "message",
  "file",
  "db_row",
  "issue",
  "debate",
] as const satisfies readonly SearchKind[];
type Kind = (typeof SEARCH_KINDS)[number];

const KIND_ICON: Record<Kind, LucideIcon> = {
  wiki: BookOpen,
  message: MessageSquare,
  file: Paperclip,
  db_row: Rows3,
  issue: CircleDot,
  debate: MessagesSquare,
};

/** Examples of each operator, put into the query by the help; a phrase and an excluded word come from the catalog. */
const OPERATORS = [
  { key: "from", text: "from:@ana" },
  { key: "in", text: "in:#general" },
  { key: "has", text: "has:link" },
  { key: "is", text: "is:thread" },
  { key: "after", text: "after:2026-10-01" },
] as const;

const SearchAddress = z.object({
  q: z.string().max(TITLE_MAX).optional(),
  kind: z.enum(SEARCH_KINDS).optional().catch(undefined),
});
type SearchAddress = z.infer<typeof SearchAddress>;
const EMPTY: SearchAddress = {};

export function SearchScreen() {
  const t = useMessages("files");
  const { workspaceId } = useRouteParams("search");
  const address = useSearch(SearchAddress, EMPTY);
  const go = useGo();
  const initial = address.q ?? "";
  const [text, setText] = useState(initial);
  // The address changed from outside (back, the frame's search): the field follows. What the typing
  // itself wrote to the address does not come back to the field.
  const pushed = useRef(initial);
  useEffect(() => {
    if (initial === pushed.current) return;
    pushed.current = initial;
    setText(initial);
  }, [initial]);
  const write = (next: string) => {
    setText(next);
    pushed.current = next;
    // A changed query searches every kind again: one kind kept from the query before could hide
    // everything the new one finds.
    void go("search", { workspaceId }, { search: { q: next === "" ? undefined : next }, replace: true });
  };
  const [helping, setHelping] = useState(false);
  const q = useDeferredValue(text.trim());
  const agent = useAskAgent(workspaceId);
  useDocumentTitle(t("search.title"));

  return (
    <Screen className="files-search">
      <h1 className="vr-visually-hidden">{t("search.title")}</h1>
      <form
        className="files-search__field"
        onSubmit={(event) => {
          event.preventDefault();
          agent.ask(text.trim());
        }}
      >
        <Icon icon={Search} className="files-search__glass" />
        <input
          type="search"
          className="files-search__input"
          value={text}
          // biome-ignore lint/a11y/noAutofocus: the page exists to type into this field.
          autoFocus
          maxLength={TITLE_MAX}
          onChange={(event) => write(event.target.value)}
          placeholder={t("search.placeholder")}
          aria-label={t("search.field")}
        />
        <Button
          variant="ghost"
          size="sm"
          icon={<Icon icon={SlidersHorizontal} />}
          aria-label={t("search.operators")}
          aria-expanded={helping}
          onClick={() => setHelping(!helping)}
        />
      </form>
      {helping && (
        <Group label={t("search.operators")}>
          {[
            ...OPERATORS.map(({ key, text: example }) => ({ example, what: t(`search.operator.${key}`) })),
            { example: t("search.example.phrase"), what: t("search.operator.phrase") },
            { example: t("search.example.exclude"), what: t("search.operator.exclude") },
          ].map(({ example, what }) => (
            <Row
              key={example}
              kind="property"
              title={<code className="files-search__operator">{example}</code>}
              value={what}
              onClick={() => {
                const next = `${text.trim()} ${example}`.trim();
                // An operator that does not fit leaves the query as it is.
                if (next.length <= TITLE_MAX) write(next);
              }}
            />
          ))}
        </Group>
      )}
      <Results workspaceId={workspaceId} q={q} only={address.kind ?? null} agent={agent} />
    </Screen>
  );
}

type AskAgent = ReturnType<typeof useAskAgent>;

/**
 * Opens the Principal Agent's conversation with the question already in its composer. The composer
 * keeps its text in the draft `principal:<channel>`, the person's direct message with the agent, so
 * the draft is written before the conversation opens; if that fails, it opens empty.
 */
function useAskAgent(workspaceId: string) {
  const client = useVanrClient();
  const queries = useQueryClient();
  const { drafts } = useRuntime();
  const go = useGo();
  const agent = useApiQuery("getPrincipalAgent", { workspaceId });
  const [opening, setOpening] = useState(false);
  const ask = (question: string) => {
    const agentId = agent.data?.id;
    if (agentId === undefined || opening) return;
    setOpening(true);
    void (async () => {
      if (question !== "") {
        try {
          const channelId = await openDm(client, queries, workspaceId, agentId);
          drafts.write(`principal:${channelId}`, question);
        } catch {
          // The conversation opens empty and says itself what it could not load.
        }
      }
      void go("principal", { workspaceId });
    })();
  };
  return { name: agent.data?.name, ask, opening };
}

/** The person's direct message with the agent, through the same cache entry the conversation reads. */
async function openDm(client: VanrClient, queries: QueryClient, workspaceId: string, agentId: string) {
  const args = { workspaceId, body: { agentId } };
  const dm = await queries.fetchQuery({
    queryKey: queryKey(client, "createDm", args),
    queryFn: ({ signal }) => client.call("createDm", args, { signal }),
    staleTime: Number.POSITIVE_INFINITY,
  });
  return dm.channelId;
}

/** One sentence and, once something is typed, the page's one action: ask the agent the same thing. */
function Prompt({ sentence, q, agent }: { sentence: string; q: string; agent: AskAgent }) {
  const t = useMessages("files");
  return (
    <div className="files-search__prompt">
      <p>{sentence}</p>
      {agent.name !== undefined && q !== "" && (
        <Button variant="primary" loading={agent.opening} onClick={() => agent.ask(q)}>
          {t("search.askAgent", { name: agent.name })}
        </Button>
      )}
    </div>
  );
}

function Results({
  workspaceId,
  q,
  only,
  agent,
}: {
  workspaceId: string;
  q: string;
  only: Kind | null;
  agent: AskAgent;
}) {
  const t = useMessages("files");
  const go = useGo();
  const when = useRelativeTime();
  // The server's limit counts every kind together, so each kind is asked on its own and keeps its
  // own best PER_KIND. "Show all" reads the same answer from the cache.
  const client = useVanrClient();
  const kinds = only === null ? SEARCH_KINDS : [only];
  const queries = useQueries({
    queries: kinds.map((each) => {
      const args = { workspaceId, query: { q, limit: PER_KIND, kinds: [each] } };
      return {
        queryKey: queryKey(client, "getSearch", args),
        queryFn: ({ signal }: { signal: AbortSignal }) => client.call("getSearch", args, { signal }),
        enabled: q.length >= MIN_QUERY,
        placeholderData: (previous: SearchHit[] | undefined) => previous,
        retry: shouldRetry,
      };
    }),
  });
  const hits = queries.flatMap((each) => each.data ?? []);
  const where = useWhere(workspaceId, hits);
  if (q.length < MIN_QUERY) return <Prompt sentence={t("search.start")} q={q} agent={agent} />;
  const failed = queries.find((each) => each.isError && each.data === undefined);
  if (failed !== undefined) {
    const retry = () => void Promise.all(queries.map((each) => each.refetch()));
    return <ScreenError title={t("search.failed")} error={failed.error} onRetry={retry} namespace="files" />;
  }
  if (queries.some((each) => each.isPending)) return <ScreenLoading />;
  if (hits.length === 0) return <Prompt sentence={t("search.none", { q })} q={q} agent={agent} />;
  const open = (kind: Kind | undefined) =>
    void go("search", { workspaceId }, { search: { q: q === "" ? undefined : q, kind } });
  return (
    <>
      {kinds.map((kind) => {
        const ofKind = hits.filter((hit) => hit.kind === kind);
        if (ofKind.length === 0) return null;
        const shown = only === null ? ofKind.slice(0, FIRST) : ofKind;
        return (
          // A list of results: HitRow wraps a Row, so the group cannot tell on its own.
          <Group key={kind} list label={t(`search.kinds.${kind}`)}>
            {shown.map((hit) => (
              <HitRow
                key={`${hit.kind}:${hit.sourceId}:${hit.page ?? 0}`}
                workspaceId={workspaceId}
                kind={kind}
                hit={hit}
                q={q}
                where={where(hit)}
                when={when(hit.createdAt)}
              />
            ))}
            {only === null && ofKind.length > FIRST && (
              <Row className="files-search__more" title={t("search.showAll")} onClick={() => open(kind)} />
            )}
            {only !== null && (
              <Row
                className="files-search__more"
                title={t("search.everyKind")}
                onClick={() => open(undefined)}
              />
            )}
          </Group>
        );
      })}
      {only !== null && hits.length >= PER_KIND && (
        <p className="files-search__note">{t("search.capped", { count: PER_KIND })}</p>
      )}
    </>
  );
}

/** Words of the query this text holds, as the marks find them. */
const holds = (text: string, q: string) => highlightParts(text, q).some((part) => part.hit);

/** Characters of context kept before the first match of an excerpt. */
const LEAD = 16;

/**
 * One line of the matching text, starting a word or so before the first match, so the match shows
 * in a narrow column; undefined when the text holds none of the query's words.
 */
export function excerpt(text: string, q: string): string | undefined {
  const line = text.replace(/\s+/g, " ").trim();
  let at = 0;
  for (const part of highlightParts(line, q)) {
    if (part.hit) {
      if (at <= LEAD) return line;
      const start = line.indexOf(" ", at - LEAD) + 1;
      return `…${line.slice(start > 0 && start <= at ? start : at)}`;
    }
    at += part.text.length;
  }
  return undefined;
}

/**
 * One result. The link is named by the title alone and described by the rest, so the marks inside
 * never change its name. When the title holds none of the query's words, the middle column shows the
 * text that matched instead of the place, so the person sees why it is here.
 */
function HitRow({
  workspaceId,
  kind,
  hit,
  q,
  where,
  when,
}: {
  workspaceId: string;
  kind: Kind;
  hit: SearchHit;
  q: string;
  where: string | undefined;
  when: string;
}) {
  const id = useId();
  const title = hit.title ?? hit.snippet.slice(0, 80);
  const why = holds(title, q) ? undefined : excerpt(hit.snippet, q);
  const detail = why ?? where;
  const link = hitLink(workspaceId, hit);
  return (
    <Row
      className="files-search__hit"
      leading={<Icon icon={KIND_ICON[kind]} className="files-search__kind" />}
      title={<Marked text={title} query={q} />}
      detail={
        detail === undefined ? undefined : (
          <span id={`${id}-detail`} className={why === undefined ? undefined : "files-search__why"}>
            {why === undefined ? detail : <Marked text={why} query={q} />}
          </span>
        )
      }
      value={
        <time id={`${id}-when`} dateTime={hit.createdAt}>
          {when}
        </time>
      }
      link={
        link === undefined
          ? undefined
          : cloneElement(link as ReactElement<Record<string, unknown>>, {
              "aria-label": title,
              "aria-describedby": detail === undefined ? `${id}-when` : `${id}-detail ${id}-when`,
            })
      }
    />
  );
}

/**
 * Where each hit lives, in words: the sector of a wiki page, the channel of a message or a file, the
 * base of a row. The lists behind it are read only when a hit of their kind is on the page.
 */
function useWhere(workspaceId: string, hits: readonly SearchHit[]): (hit: SearchHit) => string | undefined {
  const t = useMessages("files");
  const has = (kind: SearchKind) => hits.some((hit) => hit.kind === kind);
  const inChannels = hits.some((hit) => hit.channelIds.length > 0);
  const channels = useApiQuery("listChannels", { workspaceId }, { enabled: inChannels });
  const pages = useApiQuery("listWikiPages", { workspaceId }, { enabled: has("wiki") });
  const sectors = useApiQuery("listSectors", { workspaceId }, { enabled: has("wiki") });
  const bases = useApiQuery("listBases", { workspaceId }, { enabled: has("db_row") });
  return (hit) => {
    switch (hit.kind) {
      case "wiki": {
        const page = pages.data?.find((each) => each.slug === hit.sourceId);
        const sector = sectors.data?.find((each) => each.id === page?.sectorId);
        return sector?.name ?? (page?.folder || undefined);
      }
      case "message":
      case "file": {
        const id = hit.channelIds[0];
        const channel = id === undefined ? undefined : channels.data?.find((each) => each.id === id);
        const place = channel === undefined ? undefined : t("origin.channel", { channel: channel.name });
        const page = hit.page == null ? undefined : t("page", { page: hit.page });
        return place !== undefined && page !== undefined ? `${place}, ${page}` : (place ?? page);
      }
      case "db_row":
        return bases.data?.find((each) => each.id === baseOf(hit))?.title;
      default:
        return undefined;
    }
  };
}

/** The base a row hit belongs to, read from the address the index wrote (`/bases/<id>?row=<row>`). */
function baseOf(hit: SearchHit): string | undefined {
  return hit.url === undefined ? undefined : /\/bases\/([^/?#]+)/.exec(hit.url)?.[1];
}

/** The link to where a hit lives; a hit with nowhere to open is a plain row. */
function hitLink(workspaceId: string, hit: SearchHit): ReactElement | undefined {
  switch (hit.kind) {
    case "message":
      if (hit.threadId !== null) {
        return <AppLink route="thread" params={{ workspaceId, threadId: hit.threadId }} />;
      }
      if (hit.channelIds[0] === undefined) return undefined;
      return <AppLink route="channel" params={{ workspaceId, channelId: hit.channelIds[0] }} />;
    case "file":
      return (
        <AppLink
          route="files"
          params={{ workspaceId }}
          search={{ file: hit.sourceId, p: hit.page == null ? undefined : String(hit.page) }}
        />
      );
    case "wiki":
      return <AppLink route="wikiPage" params={{ workspaceId, pageId: hit.sourceId }} />;
    case "db_row": {
      const baseId = baseOf(hit);
      if (baseId === undefined) return undefined;
      return <AppLink route="baseRow" params={{ workspaceId, baseId, rowId: hit.sourceId }} />;
    }
    case "issue":
      return <AppLink route="issue" params={{ workspaceId, issueSeq: hit.sourceId }} />;
    case "debate":
      return <AppLink route="debate" params={{ workspaceId, debateId: hit.sourceId }} />;
    default:
      return undefined;
  }
}
