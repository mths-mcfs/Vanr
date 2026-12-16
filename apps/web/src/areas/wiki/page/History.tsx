// A page's versions: who wrote each one (a person, an agent, or an agent for a person), when, and the
// note. The newest is picked at first; the picked one is compared with the one before it or with the
// current one, with accessible +/- prefixes and bounded inline word diffs (window-sliced before
// enrichment and capped per line, including server-provided parts). Whoever may edit the page restores
// an older version, guarded against double clicks, synchronous 4409/read-only locks, and stale responses.
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type { WikiDiff, WikiDiffLine, WikiPage, WikiVersion } from "@vanr/contract";
import { Button, Callout, Icon, Radio, RadioGroup, Spinner } from "@vanr/ui";
import { Bot, RotateCcw, User } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useErrorMessage } from "../../../app/screens.tsx";
import { useLocale, useMessages } from "../../../i18n/react.tsx";
import { useRelativeTime } from "../../../i18n/relative-time.tsx";
import { ActorFace, useActorName, versionNote } from "../shared.tsx";

type Against = "previous" | "current" | "full";
type DiffPart = NonNullable<WikiDiffLine["parts"]>[number];
type DiffRow = WikiDiff["lines"][number];

/** Bounds applied on the real History diff path to prevent quadratic work or DOM stalls. */
export const MAX_RENDERED_DIFF_LINES = 600;
export const MAX_INLINE_LINE_CHARS = 2_000;
export const MAX_INLINE_MARKS_PER_LINE = 64;
export const MAX_INLINE_PARTS_PER_LINE = 128;
export const MAX_INLINE_HIGHLIGHTED_LINES = 400;
export const MAX_TOTAL_INLINE_MARKS = 1_000;
const MAX_WORD_DIFF_CELLS = 10_000;
const LINEAR_LOOKAHEAD = 32;

/** Matches equal tokens via exact LCS within `maxCells`, or O(n) lookahead fallback above it. */
export function boundedLcsMatches(
  a: readonly string[],
  b: readonly string[],
  maxCells = MAX_WORD_DIFF_CELLS,
): { pairs: [number, number][]; simplified: boolean } {
  let start = 0;
  let endA = a.length;
  let endB = b.length;
  while (start < endA && start < endB && a[start] === b[start]) start += 1;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA -= 1;
    endB -= 1;
  }

  const pairs: [number, number][] = Array.from({ length: start }, (_, i) => [i, i]);
  const midA = endA - start;
  const midB = endB - start;
  let simplified = false;

  if (midA > 0 && midB > 0) {
    if (midA * midB > maxCells) {
      simplified = true;
      let cursorB = start;
      for (let i = start; i < endA && cursorB < endB; i += 1) {
        if (a[i] === b[cursorB]) {
          pairs.push([i, cursorB++]);
          continue;
        }
        if (a[i] === "") continue;
        const limit = Math.min(endB, cursorB + LINEAR_LOOKAHEAD);
        for (let j = cursorB + 1; j < limit; j += 1) {
          if (b[j] === a[i]) {
            pairs.push([i, j]);
            cursorB = j + 1;
            break;
          }
        }
      }
    } else {
      const cols = midB + 1;
      const dp = new Uint32Array((midA + 1) * cols);
      for (let i = midA - 1; i >= 0; i -= 1) {
        for (let j = midB - 1; j >= 0; j -= 1) {
          dp[i * cols + j] =
            a[start + i] === b[start + j]
              ? (dp[(i + 1) * cols + j + 1] ?? 0) + 1
              : Math.max(dp[(i + 1) * cols + j] ?? 0, dp[i * cols + j + 1] ?? 0);
        }
      }
      for (let i = 0, j = 0; i < midA && j < midB; ) {
        if (a[start + i] === b[start + j]) pairs.push([start + i++, start + j++]);
        else if ((dp[(i + 1) * cols + j] ?? 0) >= (dp[i * cols + j + 1] ?? 0)) i += 1;
        else j += 1;
      }
    }
  }

  for (let i = 0; i < a.length - endA; i += 1) pairs.push([endA + i, endB + i]);
  return { pairs, simplified };
}

function pushPart(parts: DiffPart[], kind: DiffPart["kind"], text: string) {
  if (text === "") return;
  const last = parts.at(-1);
  if (last?.kind === kind) last.text += text;
  else parts.push({ kind, text });
}

/** Bounded word-level diff for one replaced line pair; returns null if line exceeds budget. */
export function computeSafeWordDiff(
  beforeLine: string,
  afterLine: string,
  maxCells = MAX_WORD_DIFF_CELLS,
): { delParts: DiffPart[]; addParts: DiffPart[] } | null {
  if (beforeLine.length > MAX_INLINE_LINE_CHARS || afterLine.length > MAX_INLINE_LINE_CHARS) {
    return null;
  }
  const beforeTokens = beforeLine.match(/\s+|\w+|[^\s\w]+/g) ?? [];
  const afterTokens = afterLine.match(/\s+|\w+|[^\s\w]+/g) ?? [];
  const { pairs, simplified } = boundedLcsMatches(beforeTokens, afterTokens, maxCells);
  if (simplified) return null;

  const delParts: DiffPart[] = [];
  const addParts: DiffPart[] = [];
  let ai = 0;
  let bi = 0;
  for (const [mi, mj] of pairs) {
    while (ai < mi) pushPart(delParts, "del", beforeTokens[ai++] ?? "");
    while (bi < mj) pushPart(addParts, "add", afterTokens[bi++] ?? "");
    pushPart(delParts, "same", beforeTokens[mi] ?? "");
    pushPart(addParts, "same", afterTokens[mj] ?? "");
    ai = mi + 1;
    bi = mj + 1;
  }
  while (ai < beforeTokens.length) pushPart(delParts, "del", beforeTokens[ai++] ?? "");
  while (bi < afterTokens.length) pushPart(addParts, "add", afterTokens[bi++] ?? "");
  return { delParts, addParts };
}

function stripParts(line: WikiDiffLine): WikiDiffLine {
  return line.parts === undefined ? line : { kind: line.kind, text: line.text };
}

/** Degrades long or mark-dense lines (including server-provided `parts`) to plain line text. */
function sanitizeLineParts(line: WikiDiffLine): {
  line: WikiDiffLine;
  degraded: boolean;
  markCount: number;
} {
  const parts = line.parts;
  if (parts === undefined) return { line, degraded: false, markCount: 0 };
  if (line.text.length > MAX_INLINE_LINE_CHARS || parts.length > MAX_INLINE_PARTS_PER_LINE) {
    return { line: stripParts(line), degraded: true, markCount: 0 };
  }
  let marks = 0;
  for (let i = 0; i < parts.length; i += 1) {
    if (parts[i]?.kind !== "same") {
      marks += 1;
      if (marks > MAX_INLINE_MARKS_PER_LINE) {
        return { line: stripParts(line), degraded: true, markCount: 0 };
      }
    }
  }
  return { line, degraded: false, markCount: marks };
}

/**
 * Slices the visible diff window BEFORE enriching or sanitizing inline word highlights.
 * Enforces both per-line and global inline `<mark>` budgets across the visible window.
 * Uses iterative loops only (no array spread) so 150k+ line diffs never overflow the stack.
 */
export function prepareVisibleDiffRows(
  rows: readonly DiffRow[],
  visibleLimit = MAX_RENDERED_DIFF_LINES,
): { rows: DiffRow[]; remaining: number; simplified: boolean } {
  const sliceEnd = Math.min(rows.length, visibleLimit);
  const out: DiffRow[] = [];
  let highlightedLines = 0;
  let totalMarks = 0;
  let budgetExhausted = false;
  let simplified = false;

  for (let i = 0; i < sliceEnd; ) {
    const row = rows[i];
    if (row === undefined) break;
    if (row.kind === "gap" || row.kind === "same") {
      out.push(row);
      i += 1;
      continue;
    }

    if (row.parts !== undefined) {
      if (highlightedLines >= MAX_INLINE_HIGHLIGHTED_LINES || budgetExhausted) {
        simplified = true;
        out.push(stripParts(row));
      } else {
        const checked = sanitizeLineParts(row);
        if (checked.degraded) {
          simplified = true;
          out.push(stripParts(row));
        } else if (totalMarks + checked.markCount > MAX_TOTAL_INLINE_MARKS) {
          budgetExhausted = true;
          simplified = true;
          out.push(stripParts(row));
        } else {
          if (checked.markCount > 0) {
            highlightedLines += 1;
            totalMarks += checked.markCount;
          }
          out.push(checked.line);
        }
      }
      i += 1;
      continue;
    }

    if (row.kind !== "del") {
      out.push(row);
      i += 1;
      continue;
    }

    const delStart = i;
    while (i < sliceEnd && rows[i]?.kind === "del" && (rows[i] as WikiDiffLine).parts === undefined) {
      i += 1;
    }
    const delEnd = i;
    const addStart = i;
    while (i < sliceEnd && rows[i]?.kind === "add" && (rows[i] as WikiDiffLine).parts === undefined) {
      i += 1;
    }
    const addEnd = i;
    const delLen = delEnd - delStart;
    const addLen = addEnd - addStart;

    if (
      delLen > 0 &&
      delLen === addLen &&
      highlightedLines + delLen * 2 <= MAX_INLINE_HIGHLIGHTED_LINES &&
      !budgetExhausted
    ) {
      for (let k = 0; k < delLen; k += 1) {
        const delLine = rows[delStart + k] as WikiDiffLine;
        const addLine = rows[addStart + k] as WikiDiffLine;
        if (budgetExhausted) {
          simplified = true;
          out.push(delLine, addLine);
          continue;
        }
        const words = computeSafeWordDiff(delLine.text, addLine.text);
        if (words === null) {
          simplified = true;
          out.push(delLine, addLine);
          continue;
        }
        const checkedDel = sanitizeLineParts({ ...delLine, parts: words.delParts });
        const checkedAdd = sanitizeLineParts({ ...addLine, parts: words.addParts });
        const pairMarks = checkedDel.markCount + checkedAdd.markCount;
        if (checkedDel.degraded || checkedAdd.degraded) {
          simplified = true;
          out.push(delLine, addLine);
        } else if (totalMarks + pairMarks > MAX_TOTAL_INLINE_MARKS) {
          budgetExhausted = true;
          simplified = true;
          out.push(delLine, addLine);
        } else {
          if (checkedDel.markCount > 0) highlightedLines += 1;
          if (checkedAdd.markCount > 0) highlightedLines += 1;
          totalMarks += pairMarks;
          out.push(checkedDel.line, checkedAdd.line);
        }
      }
    } else {
      if (delLen > 0 && delLen === addLen) simplified = true;
      for (let k = delStart; k < delEnd; k += 1) out.push(rows[k] as WikiDiffLine);
      for (let k = addStart; k < addEnd; k += 1) out.push(rows[k] as WikiDiffLine);
    }
  }

  return { rows: out, remaining: Math.max(0, rows.length - sliceEnd), simplified };
}

function useAbsoluteTime(): (iso: string) => string {
  const { locale } = useLocale();
  return useMemo(() => {
    const fmt = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" });
    return (iso: string) => {
      const parsed = Date.parse(iso);
      return Number.isNaN(parsed) ? iso : fmt.format(new Date(parsed));
    };
  }, [locale]);
}

function AuthorKindBadge({ kind }: { kind: WikiVersion["author"]["type"] }) {
  const t = useMessages("wiki");
  return (
    <span className="wiki-history__kind" data-kind={kind}>
      <Icon icon={kind === "agent" ? Bot : User} />
      <span>{t(kind === "agent" ? "provenance.agent" : "provenance.human")}</span>
    </span>
  );
}

function PromotionCard({ version, who, when }: { version: WikiVersion; who: string; when: string }) {
  const t = useMessages("wiki");
  const promo = version.promotion;
  if (!promo) return null;
  const findings = [
    promo.brokenLinks > 0 && t("history.exceptionBrokenLinks", { count: promo.brokenLinks }),
    promo.contradictions > 0 && t("history.exceptionContradictions", { count: promo.contradictions }),
    promo.uncheckedNeighbors > 0 && t("history.exceptionUnchecked", { count: promo.uncheckedNeighbors }),
  ].filter((item): item is string => typeof item === "string");
  return (
    <Callout
      tone={promo.exception ? "warning" : "info"}
      title={t(promo.exception ? "history.exceptionTitle" : "history.promotionTitle")}
    >
      <p>{t("history.promotionBy", { who, when })}</p>
      {promo.reason !== null && promo.reason !== "" && (
        <p>{t("history.exceptionReason", { reason: promo.reason })}</p>
      )}
      {findings.length > 0 && <p>{findings.join(" · ")}</p>}
      {promo.testModel === true && <p>{t("history.promotionSimulated")}</p>}
      {promo.testModel === null && <p>{t("history.promotionModelUnknown")}</p>}
    </Callout>
  );
}

function DiffView({ diff }: { diff: WikiDiff }) {
  const t = useMessages("wiki");
  const [visibleLimit, setVisibleLimit] = useState(MAX_RENDERED_DIFF_LINES);

  // biome-ignore lint/correctness/useExhaustiveDependencies: reset line cap when comparison changes.
  useEffect(() => {
    setVisibleLimit(MAX_RENDERED_DIFF_LINES);
  }, [diff.from.version, diff.to.version]);

  const prepared = useMemo(
    () => prepareVisibleDiffRows(diff.lines, visibleLimit),
    [diff.lines, visibleLimit],
  );
  const hasChanges =
    diff.stats.added > 0 ||
    diff.stats.removed > 0 ||
    prepared.rows.some((row) => row.kind === "add" || row.kind === "del");

  if (diff.from.version === diff.to.version) return <p className="page__muted">{t("history.same")}</p>;
  return (
    <div className="wiki-diff">
      <div className="wiki-diff__bar">
        <p className="wiki-diff__stats">
          {t("history.stats", {
            from: diff.from.version,
            to: diff.to.version,
            added: diff.stats.added,
            removed: diff.stats.removed,
          })}
        </p>
        <span className="wiki-diff__counters" aria-hidden="true">
          <span className="wiki-diff__counter wiki-diff__counter--add">+{diff.stats.added}</span>
          <span className="wiki-diff__counter wiki-diff__counter--del">-{diff.stats.removed}</span>
        </span>
      </div>
      {diff.from.title !== diff.to.title && (
        <p className="wiki-diff__title">
          {t("history.titleChanged", { from: diff.from.title, to: diff.to.title })}
        </p>
      )}
      {diff.props.length > 0 && (
        <ul className="wiki-diff__props" aria-label={t("history.props")}>
          {diff.props.map((prop) => (
            <li key={prop.propId}>
              {t("history.propChanged", {
                name: prop.name,
                before: prop.before || "—",
                after: prop.after || "—",
              })}
            </li>
          ))}
        </ul>
      )}
      {prepared.simplified && <p className="wiki-diff__note">{t("history.simplifiedDiff")}</p>}
      {!hasChanges ? (
        <p className="page__muted">{t("history.noTextChanges")}</p>
      ) : (
        <>
          <ol className="wiki-diff__lines" aria-label={t("history.lines")}>
            {prepared.rows.map((line, index) =>
              line.kind === "gap" ? (
                // biome-ignore lint/suspicious/noArrayIndexKey: the lines of one comparison never move.
                <li key={index} className="wiki-diff__gap">
                  {t("history.gap", { count: line.count })}
                </li>
              ) : (
                // biome-ignore lint/suspicious/noArrayIndexKey: the lines of one comparison never move.
                <li key={index} className={`wiki-diff__line wiki-diff__line--${line.kind}`}>
                  <span className="wiki-diff__sign" aria-hidden="true">
                    {line.kind === "add" ? "+" : line.kind === "del" ? "-" : " "}
                  </span>
                  {line.kind !== "same" && (
                    <span className="vr-visually-hidden">
                      {t(line.kind === "add" ? "history.added" : "history.removed")}
                    </span>
                  )}
                  <span className="wiki-diff__code">
                    {line.parts === undefined
                      ? line.text
                      : line.parts.map((part, at) =>
                          part.kind === "same" ? (
                            // biome-ignore lint/suspicious/noArrayIndexKey: the parts of one line never move.
                            <span key={at}>{part.text}</span>
                          ) : (
                            // biome-ignore lint/suspicious/noArrayIndexKey: the parts of one line never move.
                            <mark key={at} className={`wiki-diff__word wiki-diff__word--${part.kind}`}>
                              {part.text}
                            </mark>
                          ),
                        )}
                  </span>
                </li>
              ),
            )}
          </ol>
          {prepared.remaining > 0 && (
            <div className="wiki-diff__more">
              <Button
                size="sm"
                variant="quiet"
                onClick={() => setVisibleLimit((current) => current + MAX_RENDERED_DIFF_LINES)}
              >
                {t("history.showMoreLines", { count: prepared.remaining })}
              </Button>
            </div>
          )}
        </>
      )}
    </div>
  );
}

export function HistoryView({
  workspaceId,
  page,
  initialVersion,
  isLiveReadOnly,
  onRestored,
}: {
  workspaceId: string;
  page: WikiPage;
  /** Opens directly on this version with its full text (e.g. the pinned official version `vM`). */
  initialVersion?: number;
  /** Synchronous read-only check updated immediately on 4409/4403/4401 before React flushes. */
  isLiveReadOnly?: () => boolean;
  onRestored: (page: WikiPage, from: number, options: { close: boolean }) => void;
}) {
  const t = useMessages("wiki");
  const common = useMessages("common");
  const describe = useErrorMessage("wiki");
  const when = useRelativeTime();
  const absolute = useAbsoluteTime();
  const name = useActorName(workspaceId);
  const versions = page.history;
  const pageKey = `${workspaceId}/${page.slug}`;
  const hasInitial =
    initialVersion !== undefined && versions.some((version) => version.version === initialVersion);
  const defaultPicked =
    hasInitial && initialVersion !== undefined ? initialVersion : (versions[0]?.version ?? page.version);

  const [picked, setPicked] = useState(defaultPicked);
  const [against, setAgainst] = useState<Against>(hasInitial ? "full" : "previous");
  const [restoreFailure, setRestoreFailure] = useState<{
    pageKey: string;
    version: number;
    error: unknown;
  } | null>(null);
  const againstLabel = useId();

  const mountedRef = useRef(true);
  const pageKeyRef = useRef(pageKey);
  const pickedRef = useRef(picked);
  const restoringRef = useRef(false);
  const appliedInitialRef = useRef<string | null>(
    hasInitial && initialVersion !== undefined ? `${pageKey}:${initialVersion}` : null,
  );
  const canRestore = page.editable && picked !== page.version;
  const canRestoreRef = useRef(canRestore);
  const isLiveReadOnlyRef = useRef(isLiveReadOnly);

  pageKeyRef.current = pageKey;
  pickedRef.current = picked;
  canRestoreRef.current = canRestore;
  isLiveReadOnlyRef.current = isLiveReadOnly;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: reset selection and errors when switching pages.
  useEffect(() => {
    appliedInitialRef.current =
      hasInitial && initialVersion !== undefined ? `${pageKey}:${initialVersion}` : null;
    setPicked(defaultPicked);
    setAgainst(hasInitial ? "full" : "previous");
    setRestoreFailure(null);
    restoringRef.current = false;
  }, [pageKey]);

  // Apply `initialVersion` only when entering or when `(pageKey, initialVersion)` changes,
  // never overriding a manual revision selection when `versions` refreshes (e.g. after a restore).
  useEffect(() => {
    if (initialVersion === undefined) {
      appliedInitialRef.current = null;
      return;
    }
    const targetKey = `${pageKey}:${initialVersion}`;
    if (appliedInitialRef.current === targetKey) return;
    if (versions.some((version) => version.version === initialVersion)) {
      appliedInitialRef.current = targetKey;
      setPicked(initialVersion);
      setAgainst("full");
    }
  }, [pageKey, initialVersion, versions]);

  useEffect(() => {
    setRestoreFailure((current) =>
      current !== null && (current.pageKey !== pageKey || current.version !== picked) ? null : current,
    );
  }, [pageKey, picked]);

  const from = against === "current" ? picked : Math.max(1, picked - 1);
  const to = against === "current" ? page.version : picked;
  const first = from === to && against === "previous";
  const showFull = against === "full" || first;
  const diff = useApiQuery(
    "getWikiPageDiff",
    { workspaceId, pageId: page.slug, query: { from, to } },
    { enabled: !showFull },
  );
  const fullBody = useApiQuery(
    "getWikiPageVersion",
    { workspaceId, pageId: page.slug, versionId: String(picked) },
    { enabled: showFull },
  );
  // Invalidate on the mutation definition itself so closing the drawer (unmounting HistoryView)
  // while a restore is in flight still refreshes the original page and its history.
  const restore = useApiMutation("restoreWikiPageVersion", {
    invalidates: (args) => [
      { method: "getWikiPage", args: { workspaceId: args.workspaceId, pageId: args.pageId } },
      { method: "getWikiPageHistory", args: { workspaceId: args.workspaceId, pageId: args.pageId } },
      { method: "getWikiPageDiff", args: { workspaceId: args.workspaceId, pageId: args.pageId } },
      { method: "getWikiPageVersion", args: { workspaceId: args.workspaceId, pageId: args.pageId } },
      { method: "getWikiPageProvenance", args: { workspaceId: args.workspaceId, pageId: args.pageId } },
      { method: "getWikiPagePanel", args: { workspaceId: args.workspaceId, pageId: args.pageId } },
      { method: "getWikiPageAnnotations", args: { workspaceId: args.workspaceId, pageId: args.pageId } },
      { method: "listWikiPages", args: { workspaceId: args.workspaceId } },
    ],
  });

  const freshDiff =
    diff.data !== undefined && diff.data.from.version === from && diff.data.to.version === to
      ? diff.data
      : undefined;
  const freshBody =
    fullBody.data !== undefined && fullBody.data.version === picked ? fullBody.data : undefined;

  const selectedVersion = versions.find((version) => version.version === picked);
  const authorLabel = (author: WikiVersion["author"]) =>
    author.actingFor === undefined
      ? name(author)
      : t("history.actingFor", {
          agent: name(author),
          person: name({ type: "person", id: author.actingFor }),
        });

  const handleRestore = () => {
    if (
      !canRestoreRef.current ||
      isLiveReadOnlyRef.current?.() === true ||
      restoringRef.current ||
      restore.isPending
    ) {
      return;
    }
    restoringRef.current = true;
    setRestoreFailure(null);
    const reqPageKey = pageKeyRef.current;
    const reqVersion = pickedRef.current;
    restore.mutate(
      {
        workspaceId,
        pageId: page.slug,
        versionId: String(reqVersion),
        body: { parentVersion: page.version },
      },
      {
        onSuccess: (saved) => {
          if (mountedRef.current && pageKeyRef.current === reqPageKey) {
            onRestored(saved, reqVersion, { close: pickedRef.current === reqVersion });
          }
        },
        onError: (error) => {
          if (mountedRef.current && pageKeyRef.current === reqPageKey && pickedRef.current === reqVersion) {
            setRestoreFailure({ pageKey: reqPageKey, version: reqVersion, error });
          }
        },
        onSettled: () => {
          restoringRef.current = false;
        },
      },
    );
  };

  const activeRestoreError =
    restoreFailure !== null && restoreFailure.pageKey === pageKey && restoreFailure.version === picked
      ? restoreFailure.error
      : null;

  const restorable = canRestore ? (
    <Button
      variant="primary"
      icon={<Icon icon={RotateCcw} />}
      loading={restore.isPending}
      disabled={!canRestore || restore.isPending}
      onClick={handleRestore}
    >
      {t("history.restore", { version: picked })}
    </Button>
  ) : !page.editable && picked !== page.version ? (
    <p className="wiki-history__readonly">{t("history.readOnly")}</p>
  ) : undefined;

  return (
    <>
      <div className="wiki-history">
        <ol className="wiki-history__versions" aria-label={t("history.versions")}>
          {versions.map((version) => (
            <li key={version.version}>
              <button
                type="button"
                className="wiki-history__version"
                aria-pressed={version.version === picked}
                onClick={() => setPicked(version.version)}
              >
                <span className="wiki-history__row-head">
                  <span className="wiki-history__number">
                    {t("history.version", { version: version.version })}
                    {page.officialVersion === version.version && ` · ${t("history.officialBadge")}`}
                  </span>
                  <AuthorKindBadge kind={version.author.type} />
                </span>
                <span className="wiki-history__who">
                  <ActorFace actor={version.author} name={name(version.author)} size="sm" />
                  <span>{authorLabel(version.author)}</span>
                </span>
                <time className="wiki-history__when" dateTime={version.at} title={absolute(version.at)}>
                  {when(version.at)}
                </time>
                {version.note !== null && version.note !== "" && (
                  <span className="wiki-history__note">{versionNote(version.note, t)}</span>
                )}
              </button>
            </li>
          ))}
        </ol>
        <div className="wiki-history__compare">
          <div className="wiki-history__against">
            <span id={againstLabel}>{t("history.against")}</span>
            <RadioGroup
              aria-labelledby={againstLabel}
              orientation="horizontal"
              value={against}
              onValueChange={(value) =>
                setAgainst(value === "current" ? "current" : value === "full" ? "full" : "previous")
              }
            >
              <Radio value="previous" label={t("history.previous")} />
              <Radio value="current" label={t("history.current")} />
              <Radio value="full" label={t("history.full")} />
            </RadioGroup>
          </div>
          {selectedVersion !== undefined && (
            <div className="wiki-history__meta">
              <div className="wiki-history__meta-head">
                <span className="wiki-history__number">
                  {`v${selectedVersion.version}`}
                  {selectedVersion.version === page.version && ` · ${t("history.currentBadge")}`}
                  {page.officialVersion === selectedVersion.version && ` · ${t("history.officialBadge")}`}
                </span>
                <AuthorKindBadge kind={selectedVersion.author.type} />
              </div>
              <div className="wiki-history__meta-row">
                <span className="wiki-history__who">
                  <ActorFace actor={selectedVersion.author} name={name(selectedVersion.author)} size="sm" />
                  <span>{authorLabel(selectedVersion.author)}</span>
                </span>
                <time className="wiki-history__when" dateTime={selectedVersion.at}>
                  {when(selectedVersion.at)} · {absolute(selectedVersion.at)}
                </time>
              </div>
            </div>
          )}
          {selectedVersion !== undefined && (
            <PromotionCard
              version={selectedVersion}
              who={authorLabel(selectedVersion.author)}
              when={when(selectedVersion.at)}
            />
          )}
          {activeRestoreError !== null && (
            <Callout tone="danger" role="alert" title={t("history.restoreFailed")}>
              {describe(activeRestoreError)}
            </Callout>
          )}
          {showFull ? (
            freshBody !== undefined ? (
              <div className="wiki-diff">
                <p className="wiki-diff__stats">
                  {first ? t("history.firstVersion") : t("history.versionBody", { version: picked })}
                </p>
                <pre className="wiki-diff__lines wiki-diff__whole">{freshBody.body}</pre>
              </div>
            ) : fullBody.isError ? (
              <Callout
                tone="danger"
                role="alert"
                title={t("history.failed")}
                actions={
                  <Button size="sm" variant="quiet" onClick={() => void fullBody.refetch()}>
                    {common("action.retry")}
                  </Button>
                }
              >
                {describe(fullBody.error)}
              </Callout>
            ) : (
              <p className="page__muted" role="status">
                <Spinner /> {common("state.loading")}
              </p>
            )
          ) : freshDiff === undefined ? (
            diff.isError ? (
              <Callout
                tone="danger"
                role="alert"
                title={t("history.failed")}
                actions={
                  <Button size="sm" variant="quiet" onClick={() => void diff.refetch()}>
                    {common("action.retry")}
                  </Button>
                }
              >
                {describe(diff.error)}
              </Callout>
            ) : (
              <p className="page__muted" role="status">
                <Spinner /> {common("state.loading")}
              </p>
            )
          ) : (
            <DiffView diff={freshDiff} />
          )}
        </div>
      </div>
      {restorable !== undefined && <footer className="wiki-about__foot">{restorable}</footer>}
    </>
  );
}
