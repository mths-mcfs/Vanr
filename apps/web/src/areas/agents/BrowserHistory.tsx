// A run's browser history: each step of the append-only browser log with its time, tool, site, outcome and
// a thumbnail of the screen. The list scrolls inside its box and asks for older steps when its end comes
// into view; each thumbnail downloads only once it is on screen.
import { useApiQuery, useVanrClient } from "@vanr/client/react";
import type { BrowserLogEntry } from "@vanr/contract";
import { Chip, Icon, Spinner } from "@vanr/ui";
import { CircleAlert, TriangleAlert } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useLocale, useMessages } from "../../i18n/react.tsx";

export const HISTORY_PAGE = 20;

/** The cursor of the next page (older steps), or none when the last page came short. */
export function nextBefore(page: readonly BrowserLogEntry[]): string | undefined {
  return page.length === HISTORY_PAGE ? page.at(-1)?.id : undefined;
}

type StepKey = "blocked" | "error" | "injection" | "blockedBefore";

/** How a step shows: blocked and failed as danger, a page giving orders to the AI as a warning. */
export function stepMark(step: BrowserLogEntry): { tone: "danger" | "warning"; key: StepKey } | null {
  if (step.outcome === "blocked") return { tone: "danger", key: "blocked" };
  if (step.outcome === "error") return { tone: "danger", key: "error" };
  if (step.signals.length > 0) return { tone: "warning", key: "injection" };
  if (step.blocked.some((b) => b.before)) return { tone: "warning", key: "blockedBefore" };
  return null;
}

/** Calls `onSeen` once the element first shows on screen. */
function useSeen<E extends Element>(onSeen: () => void, enabled = true) {
  const ref = useRef<E>(null);
  const latest = useRef(onSeen);
  latest.current = onSeen;
  useEffect(() => {
    const el = ref.current;
    if (!el || !enabled) return;
    const io = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) latest.current();
    });
    io.observe(el);
    return () => io.disconnect();
  }, [enabled]);
  return ref;
}

function Thumb({ workspaceId, step }: { workspaceId: string; step: BrowserLogEntry }) {
  const t = useMessages("agents");
  const client = useVanrClient();
  const [seen, setSeen] = useState(false);
  const [big, setBig] = useState(false);
  const [url, setUrl] = useState<string>();
  const ref = useSeen<HTMLButtonElement>(() => setSeen(true), step.hasShot && !seen);
  useEffect(() => {
    if (!seen) return;
    const controller = new AbortController();
    let made: string | undefined;
    client.api
      .getAgentBrowserLogEntryShot(
        { workspaceId, agentId: step.agentId, entryId: step.id },
        { signal: controller.signal },
      )
      .then((download) => download.blob())
      .then((blob) => {
        if (controller.signal.aborted) return;
        made = URL.createObjectURL(blob);
        setUrl(made);
      })
      .catch(() => {});
    return () => {
      controller.abort();
      if (made !== undefined) URL.revokeObjectURL(made);
    };
  }, [client, seen, workspaceId, step.agentId, step.id]);
  if (!step.hasShot) return <span className="browser-history__thumb" aria-hidden="true" />;
  return (
    <button
      ref={ref}
      type="button"
      className="browser-history__thumb"
      data-big={big || undefined}
      aria-label={big ? t("browserLog.shrink") : t("browserLog.enlarge")}
      aria-expanded={big}
      onClick={() => setBig(!big)}
    >
      {url !== undefined && <img src={url} alt="" />}
    </button>
  );
}

const hostOf = (url: string | null) => {
  if (!url) return null;
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};

function Page({
  workspaceId,
  agentId,
  runId,
  before,
  onPage,
}: {
  workspaceId: string;
  agentId: string;
  runId: string | undefined;
  before: string | undefined;
  onPage: (entries: readonly BrowserLogEntry[]) => void;
}) {
  const t = useMessages("agents");
  const { locale } = useLocale();
  const page = useApiQuery("listAgentBrowserLog", {
    workspaceId,
    agentId,
    query: {
      limit: HISTORY_PAGE,
      ...(runId !== undefined && { runId }),
      ...(before !== undefined && { before }),
    },
  });
  const entries = page.data;
  const latest = useRef(onPage);
  latest.current = onPage;
  useEffect(() => {
    if (entries) latest.current(entries);
  }, [entries]);
  if (page.isPending)
    return (
      <li className="browser-history__more">
        <Spinner label={t("browserLog.loading")} />
      </li>
    );
  if (page.isError)
    return before === undefined ? null : <li className="page__muted">{t("browserLog.failed")}</li>;
  const time = new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  return page.data.map((step) => {
    const mark = stepMark(step);
    const site = hostOf(step.url);
    return (
      <li key={step.id} className="browser-history__row">
        <Thumb workspaceId={workspaceId} step={step} />
        <span className="browser-history__what">
          <span className="browser-history__tool">{step.tool}</span>
          {site !== null && <span className="browser-history__site">{site}</span>}
          {step.message !== null && <span className="page__muted">{step.message}</span>}
        </span>
        {mark !== null && (
          <Chip
            className="browser-history__mark"
            data-tone={mark.tone}
            icon={<Icon icon={mark.tone === "danger" ? CircleAlert : TriangleAlert} size="sm" />}
          >
            {t(`browserLog.${mark.key}`)}
          </Chip>
        )}
        <time className="page__muted" dateTime={step.at}>
          {time.format(new Date(step.at))}
        </time>
      </li>
    );
  });
}

/**
 * The agent's browser steps, of one run or of all of them, newest first, in a box that scrolls. Nothing
 * when there are none.
 */
export function BrowserHistory({
  workspaceId,
  agentId,
  runId,
}: {
  workspaceId: string;
  agentId: string;
  runId?: string;
}) {
  const t = useMessages("agents");
  // One cursor per page shown; the first page has none.
  const [cursors, setCursors] = useState<(string | undefined)[]>([undefined]);
  const [next, setNext] = useState<string | undefined>();
  const [empty, setEmpty] = useState(false);
  const more = next !== undefined && !cursors.includes(next);
  // Off while the page it asked for loads, so the next end is watched afresh.
  const end = useSeen<HTMLLIElement>(() => {
    if (more) setCursors((all) => [...all, next]);
  }, more);
  // Hidden while there is nothing, but the first page stays asked: the first step makes it show.
  return (
    <section className="browser-history" aria-label={t("browserLog.title")} hidden={empty}>
      <h3 className="browser-history__title">{t("browserLog.title")}</h3>
      <ol className="browser-history__list">
        {cursors.map((before, i) => (
          <Page
            key={before ?? "first"}
            workspaceId={workspaceId}
            agentId={agentId}
            runId={runId}
            before={before}
            onPage={(entries) => {
              if (i === 0) setEmpty(entries.length === 0);
              if (i === cursors.length - 1) setNext(nextBefore(entries));
            }}
          />
        ))}
        {more && <li ref={end} className="browser-history__more" />}
      </ol>
    </section>
  );
}
