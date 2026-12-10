// The debates the person sees, in two groups: running (what waits on them first) and concluded. A row is
// the question, the sectors at its table and its state or how it ended; it opens the debate. A search
// narrows both groups, and the "more" menu keeps only the debates the person takes part in. Two sub-views
// have their own address: `?view=new` starts a debate and `?view=metrics` says how the last 90 days went.
import { useApiQuery } from "@vanr/client/react";
import type { Debate } from "@vanr/contract";
import { Button, EmptyState, Group, Icon, Input, MenuRadioGroup, MenuRadioItem, Row, Screen } from "@vanr/ui";
import { Plus, Search } from "lucide-react";
import { useState } from "react";
import { z } from "zod";
import { AppLink, useGo, useRouteParams, useSearch } from "../../app/navigation.tsx";
import { ScreenError, ScreenLoading, useDocumentTitle } from "../../app/screens.tsx";
import { useMessages } from "../../i18n/react.tsx";
import { DebateMetrics } from "./Metrics.tsx";
import { NewDebate } from "./NewDebate.tsx";
import { MoreMenu, useOutcomeOf, useStateOf } from "./parts.tsx";
import {
  type Directory,
  isFinished,
  needsMe,
  QUESTION_MAX,
  seatsOf,
  sectorsOf,
  takesPart,
  useDirectory,
  useMe,
} from "./shared.tsx";

const ListSearch = z.object({
  view: z.enum(["new", "metrics"]).optional(),
  mine: z.literal("1").optional(),
  /** On the new debate: its settings of how it runs, open as a sub-view of the form. */
  runs: z.literal("1").optional(),
});
const NO_SEARCH: z.infer<typeof ListSearch> = {};

export function DebatesScreen() {
  const { workspaceId } = useRouteParams("debates");
  return <DebatesView key={workspaceId} workspaceId={workspaceId} />;
}

function DebatesView({ workspaceId }: { workspaceId: string }) {
  const shell = useMessages("shell");
  const search = useSearch(ListSearch, NO_SEARCH);
  const directory = useDirectory(workspaceId);
  useDocumentTitle(shell("route.debates"));
  // The page's name, for screen readers and the shell: no title shows, the groups say what this is.
  return (
    <>
      <h1 className="vr-visually-hidden">{shell("route.debates")}</h1>
      {search.view === "new" ? (
        // The same element with or without `runs`, so what was typed survives the settings and back.
        <NewDebate workspaceId={workspaceId} directory={directory} runs={search.runs === "1"} />
      ) : search.view === "metrics" ? (
        <DebateMetrics workspaceId={workspaceId} />
      ) : (
        <DebateList workspaceId={workspaceId} directory={directory} mine={search.mine === "1"} />
      )}
    </>
  );
}

function DebateList({
  workspaceId,
  directory,
  mine,
}: {
  workspaceId: string;
  directory: Directory;
  mine: boolean;
}) {
  const t = useMessages("debates");
  const me = useMe(workspaceId).id;
  const go = useGo();
  const [text, setText] = useState("");
  const list = useApiQuery("listDebates", { workspaceId });

  const start = (
    <Button
      variant="primary"
      icon={<Icon icon={Plus} size="sm" />}
      onClick={() => void go("debates", { workspaceId }, { search: { view: "new" } })}
    >
      {t("list.start")}
    </Button>
  );

  if (list.isPending) return <ScreenLoading />;
  if (list.isError && list.data === undefined) {
    return (
      <ScreenError
        title={t("list.failed")}
        error={list.error}
        onRetry={() => void list.refetch()}
        namespace="debates"
      />
    );
  }
  const all = list.data;
  if (all.length === 0)
    return (
      <Screen className="debates">
        <EmptyState title={t("list.empty")} action={start} />
      </Screen>
    );

  const needle = text.trim().toLocaleLowerCase();
  const matches = (debate: Debate) =>
    needle === "" ||
    [debate.title, debate.goal, ...seatsOf(debate).map((seat) => directory.name(seat))]
      .join("\n")
      .toLocaleLowerCase()
      .includes(needle);
  const shown = all.filter((debate) => matches(debate) && (!mine || takesPart(debate, me)));
  // What waits on the person comes first; otherwise the server's order (last moved first) stands.
  const running = shown
    .filter((debate) => !isFinished(debate))
    .sort((a, b) => Number(needsMe(b, me)) - Number(needsMe(a, me)));
  const concluded = shown.filter(isFinished);
  const rows = (debates: Debate[]) =>
    debates.map((debate) => (
      <DebateRow key={debate.id} workspaceId={workspaceId} debate={debate} me={me} directory={directory} />
    ));

  return (
    <Screen className="debates">
      <div className="debates-bar">
        <div className="debates-bar__search">
          <Icon icon={Search} size="sm" />
          <Input
            type="search"
            aria-label={t("list.search")}
            placeholder={t("list.search")}
            value={text}
            maxLength={QUESTION_MAX}
            onChange={(event) => setText(event.target.value)}
          />
        </div>
        <MoreMenu label={t("list.more")}>
          <MenuRadioGroup
            value={mine ? "mine" : "all"}
            onValueChange={(value) =>
              void go("debates", { workspaceId }, { search: value === "mine" ? { mine: "1" } : {} })
            }
          >
            <MenuRadioItem value="all">{t("list.view.all")}</MenuRadioItem>
            <MenuRadioItem value="mine">{t("list.view.yours")}</MenuRadioItem>
          </MenuRadioGroup>
        </MoreMenu>
        {start}
      </div>
      {running.length === 0 && concluded.length === 0 && <p className="debates__note">{t("list.noMatch")}</p>}
      {running.length > 0 && (
        <Group list label={t("list.group.running")}>
          {rows(running)}
        </Group>
      )}
      {concluded.length > 0 && (
        <Group list label={t("list.group.concluded")}>
          {rows(concluded)}
        </Group>
      )}
      <Group label={t("list.group.numbers")}>
        <Row
          title={t("metrics.toggle", { days: 90 })}
          link={<AppLink route="debates" params={{ workspaceId }} search={{ view: "metrics" }} />}
        />
      </Group>
    </Screen>
  );
}

/** One debate: its question, the sectors at its table, and its state or how it ended. */
function DebateRow({
  workspaceId,
  debate,
  me,
  directory,
}: {
  workspaceId: string;
  debate: Debate;
  me: string;
  directory: Directory;
}) {
  const stateOf = useStateOf();
  const outcomeOf = useOutcomeOf();
  const sectors = sectorsOf(debate).map((id) => directory.name({ type: "sector", id }));
  const state = stateOf(debate, me);
  return (
    <Row
      title={debate.title}
      detail={sectors.length > 0 ? sectors.join(", ") : undefined}
      value={isFinished(debate) ? outcomeOf(debate) : state.text}
      valueTone={!isFinished(debate) && state.mine ? "decision" : "muted"}
      link={<AppLink route="debate" params={{ workspaceId, debateId: debate.id }} />}
    />
  );
}
