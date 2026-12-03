// A month of the view's rows, placed by a date property. The server is asked for the rows that touch the
// days shown, page after page until the last one, so a busy month is never cut short. A row opens beside
// the calendar.
import type { EventInput } from "@fullcalendar/core";
import ptBr from "@fullcalendar/core/locales/pt-br";
import dayGrid from "@fullcalendar/daygrid";
import FullCalendar from "@fullcalendar/react";
import type { Base } from "@vanr/contract";
import { Button, Callout, Icon } from "@vanr/ui";
import { ChevronLeft, ChevronRight, Plus } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useErrorMessage } from "../../../app/screens.tsx";
import { useMessages } from "../../../i18n/react.tsx";
import { useRows } from "./data.ts";
import { calendarDates, calendarSpan, calendarWindow, titleOf } from "./model.ts";
import type { ViewProps } from "./views.tsx";

/** Rows a day shows before the rest goes behind "more". */
const PER_DAY = 4;
const PLUGINS = [dayGrid];
const LOCALES = [ptBr];

type Shown = { title: string; start: Date; end: Date };

export default function CalendarView({
  base,
  search,
  ...props
}: Pick<ViewProps, "workspaceId" | "table" | "view" | "context" | "name" | "onOpen" | "onNewRow"> & {
  base: Base;
  search: string;
}) {
  const t = useMessages("files");
  const common = useMessages("common");
  const describe = useErrorMessage("files");
  const { table, view } = props;
  const calendar = useRef<FullCalendar>(null);
  const box = useRef<HTMLDivElement>(null);
  const [shown, setShown] = useState<Shown | null>(null);
  const dates = useMemo(() => calendarDates(table, view.config), [table, view.config]);
  const within = dates === null || shown === null ? undefined : calendarWindow(dates, shown.start, shown.end);
  const rows = useRows(props.workspaceId, base, table, view, search, {
    enabled: within !== undefined,
    within,
  });
  const { data, hasNextPage, isError, isFetching, fetchNextPage } = rows;
  // biome-ignore lint/correctness/useExhaustiveDependencies: a page that answers within one render changes only `data`.
  useEffect(() => {
    if (hasNextPage && !isFetching && !isError) void fetchNextPage();
  }, [data, hasNextPage, isFetching, isError, fetchNextPage]);

  // A row that moved between two pages while they loaded comes in both.
  const byId = useMemo(
    () => new Map(data?.pages.flatMap((page) => page.rows).map((row) => [row.id, row])),
    [data],
  );
  const untitled = t("row.untitled");
  const events = useMemo(
    () =>
      [...byId.values()].flatMap((row): EventInput[] => {
        const span = dates === null ? null : calendarSpan(dates, row);
        if (span === null) return [];
        const { start, end, allDay } = span;
        return [
          {
            id: row.id,
            title: titleOf(table, row) || untitled,
            start,
            allDay,
            ...(end !== undefined && { end }),
          },
        ];
      }),
    [byId, dates, table, untitled],
  );

  // The calendar measures itself again only when the window changes; here its box also does, when the
  // list beside it is hidden.
  const placed = dates !== null;
  useEffect(() => {
    if (!placed || box.current === null) return;
    const observer = new ResizeObserver(() => calendar.current?.getApi().updateSize());
    observer.observe(box.current);
    return () => observer.disconnect();
  }, [placed]);

  if (!placed) return <p className="page__muted">{t("calendar.needsDate")}</p>;
  return (
    <section className="bases__month" aria-label={props.name}>
      <div className="bases__month-head">
        <Button
          size="sm"
          variant="ghost"
          icon={<Icon icon={ChevronLeft} />}
          aria-label={t("calendar.previous")}
          onClick={() => calendar.current?.getApi().prev()}
        />
        <Button
          size="sm"
          variant="ghost"
          icon={<Icon icon={ChevronRight} />}
          aria-label={t("calendar.next")}
          onClick={() => calendar.current?.getApi().next()}
        />
        <Button size="sm" variant="ghost" onClick={() => calendar.current?.getApi().today()}>
          {t("calendar.today")}
        </Button>
        <h2 className="bases__month-title" aria-live="polite">
          {shown?.title}
        </h2>
        {isFetching && (
          <span className="files__meta" role="status">
            {t("calendar.loading")}
          </span>
        )}
        <Button size="sm" variant="ghost" icon={<Icon icon={Plus} />} onClick={() => props.onNewRow()}>
          {t("row.new")}
        </Button>
      </div>
      {isError && (
        <Callout
          tone="danger"
          role="alert"
          title={t("base.rowsFailed")}
          actions={
            <Button
              size="sm"
              onClick={() => void (rows.isFetchNextPageError ? fetchNextPage() : rows.refetch())}
            >
              {common("action.retry")}
            </Button>
          }
        >
          {describe(rows.error)}
        </Callout>
      )}
      <div className="bases__calendar" ref={box}>
        <FullCalendar
          ref={calendar}
          plugins={PLUGINS}
          initialView="dayGridMonth"
          headerToolbar={false}
          height="auto"
          firstDay={1}
          locales={LOCALES}
          locale={props.context.locale}
          dayMaxEvents={PER_DAY}
          eventDisplay="block"
          events={events}
          datesSet={({ view: month }) =>
            setShown({ title: month.title, start: month.activeStart, end: month.activeEnd })
          }
          eventDidMount={({ el }) => el.setAttribute("role", "button")}
          eventClick={({ event }) => {
            const row = byId.get(event.id);
            if (row !== undefined) props.onOpen(row);
          }}
        />
      </div>
    </section>
  );
}
