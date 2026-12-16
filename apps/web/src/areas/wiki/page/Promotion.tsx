// Making a page official goes through the wiki's CI: the check reads the page's version against the official
// pages near it (by a model when the workspace has one), its links, and what reads it (processes, Bases).
// Nothing found, the governor promotes it. Something found blocks it until the governor picks a way out:
// cancel (nothing is written), promote anyway with an exception and its reason, or propose changes to the
// pages in conflict (each a proposal their editors review). A newer version saved meanwhile, or official pages
// that changed, ask for the check again on what the page is now: nothing is promoted until a fresh check passes.
// The drawer shows what the governor approves (the kind, the scope and a policy's limits Business CI enforces),
// and promotes only the published version: with unpublished changes in the shared draft, it waits.
import type { WikiPromotionOutcome, WikiPromotionReport } from "@vanr/client";
import { isApiError } from "@vanr/client";
import { useApiQuery, useVanrClient } from "@vanr/client/react";
import type { WikiPage } from "@vanr/contract";
import {
  Button,
  Callout,
  Field,
  Icon,
  Input,
  Radio,
  RadioGroup,
  Skeleton,
  Textarea,
  useToast,
} from "@vanr/ui";
import { BadgeCheck, Plus, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { AppLink } from "../../../app/navigation.tsx";
import { useErrorMessage } from "../../../app/screens.tsx";
import { useMessages } from "../../../i18n/react.tsx";

/** What a page in conflict gets proposed: changes to its text, each a passage and what replaces it. */
type Edit = { id: number; oldStr: string; newStr: string };
type Fix = { note: string; edits: Edit[] };
type Resolution = "cancel" | "override" | "propose";
/** The server's limits on a proposal. */
const EDITS_MAX = 20;
const REASON_MAX = 1000;
const NOTE_MAX = 2000;
/** Raised by the preflight check when the page's published version advanced since the check ran. */
export class PageVersionChangedError extends Error {}

/** Errors after which the check is run again on what the page and the official pages are now. */
const STALE = new Set([
  "wiki.stale_draft",
  "wiki.official.changed",
  "wiki.official.moved",
  "wiki.official.no_conflicts",
]);

let nextEdit = 0;
const blankEdit = (): Edit => ({ id: nextEdit++, oldStr: "", newStr: "" });
/** A page in conflict nothing was written for yet: one empty change, the same one on every render. */
const NO_FIX: Fix = { note: "", edits: [{ id: -1, oldStr: "", newStr: "" }] };

/** Whether the report keeps the page from being promoted as it is (the server's rule). */
export const blocks = (report: WikiPromotionReport) =>
  report.brokenLinks.length > 0 || report.contradictions.length > 0 || report.uncheckedNeighbors > 0;

export function PromotionView({
  workspaceId,
  page,
  unpublished,
  confirmPublished,
  onClose,
  onDone,
}: {
  workspaceId: string;
  page: WikiPage;
  /** The shared draft has changes not published yet: nothing is promoted until they are published or discarded. */
  unpublished: boolean;
  /** Reads the page again right before the promotion: refuses when its draft has changes or it moved past `version`. */
  confirmPublished: (version: number) => Promise<void>;
  onClose: () => void;
  /** The promotion wrote something (the page, proposals): the page is read again. */
  onDone: () => void;
}) {
  const t = useMessages("wiki");
  const common = useMessages("common");
  const describe = useErrorMessage("wiki");
  const toast = useToast();
  const { api } = useVanrClient();
  const [report, setReport] = useState<WikiPromotionReport | null>(null);
  const [checking, setChecking] = useState(true);
  const [sending, setSending] = useState(false);
  const [failure, setFailure] = useState<unknown>(null);
  /** The check is out of date: a newer version or new official pages. */
  const [stale, setStale] = useState(false);
  // Picked by the governor: nothing is chosen for them.
  const [resolution, setResolution] = useState<Resolution | null>(null);
  const [reason, setReason] = useState("");
  const [fixes, setFixes] = useState<Record<string, Fix>>({});
  const asked = useRef(0);

  const check = useCallback(async () => {
    const ask = ++asked.current;
    setChecking(true);
    setFailure(null);
    // A way out chosen for the findings before is no choice for the new ones.
    setResolution(null);
    setReason("");
    try {
      const fresh = await api.checkWikiPagePromotion({ workspaceId, pageId: page.slug });
      if (ask !== asked.current) return;
      setReport(fresh);
      // Out of date until a check on what the page is now succeeds.
      setStale(false);
    } catch (error) {
      if (ask === asked.current) setFailure(error);
    } finally {
      if (ask === asked.current) setChecking(false);
    }
  }, [api, page.slug, workspaceId]);

  useEffect(() => {
    void check();
  }, [check]);

  const blocked = report !== null && blocks(report);
  const conflicting =
    report === null ? [] : [...new Map(report.contradictions.map((c) => [c.page.slug, c])).values()];
  const proposals =
    report === null
      ? []
      : conflicting.flatMap(({ page: other }) => {
          const fix = fixes[other.slug];
          const edits = (fix?.edits ?? []).filter((edit) => edit.oldStr !== "");
          return edits.length === 0
            ? []
            : [
                {
                  slug: other.slug,
                  targetVersion: other.currentVersion ?? other.version,
                  note: fix?.note.trim() ?? "",
                  edits: edits.map(({ oldStr, newStr }) => ({ oldStr, newStr })),
                },
              ];
        });

  const promote = async (how: Resolution | "plain") => {
    if (report === null) return;
    setSending(true);
    setFailure(null);
    try {
      // Cancelling writes nothing; anything else makes the checked version official over the shared draft.
      if (how !== "cancel") await confirmPublished(report.version);
      const expect = how === "cancel" ? undefined : { reportHash: report.reportHash };
      const outcome: WikiPromotionOutcome = await api.promoteWikiPage({
        workspaceId,
        pageId: page.slug,
        body: {
          parentVersion: report.version,
          ...(how === "plain" ? {} : { resolution: how }),
          ...(how === "override" && { reason: reason.trim() }),
          ...(how === "propose" && { proposals }),
          ...(expect !== undefined && { expect }),
        },
      });
      switch (outcome.outcome) {
        case "promoted":
          toast.push({
            tone: "success",
            title: outcome.exception
              ? t("promotion.promotedException", { title: page.title })
              : t("promotion.promoted", { title: page.title }),
          });
          onDone();
          onClose();
          return;
        case "proposed":
          toast.push({
            tone: "success",
            title: t("promotion.proposed", { count: outcome.proposals.length }),
          });
          onDone();
          onClose();
          return;
        case "cancelled":
          toast.push({ tone: "info", title: t("promotion.cancelled") });
          onClose();
          return;
        default:
          // Something new blocks it since the check on screen: the new findings take its place, and the way
          // out chosen for the old ones is chosen again.
          setReport(outcome.report);
          setResolution(null);
          setReason("");
          setFailure(new Error(t("promotion.newFindings")));
      }
    } catch (error) {
      if (error instanceof PageVersionChangedError || (isApiError(error) && STALE.has(error.rawCode))) {
        setStale(true);
        onDone();
      } else if (how === "cancel") {
        // Cancelling writes nothing either way: the drawer closes all the same.
        onClose();
      } else setFailure(error);
    } finally {
      setSending(false);
    }
  };

  const fixOf = (slug: string): Fix => fixes[slug] ?? NO_FIX;
  const setFix = (slug: string, fix: Fix) => setFixes({ ...fixes, [slug]: fix });
  const reasonMissing = reason.trim() === "";

  return (
    <div className="wiki-promotion">
      <div className="wiki-promotion__body">
        {checking ? (
          <div aria-busy="true" className="wiki-promotion__checking">
            <p role="status">{t("promotion.checking")}</p>
            <Skeleton />
          </div>
        ) : report === null ? (
          <Callout
            tone="danger"
            role="alert"
            title={t("promotion.checkFailed")}
            actions={
              <Button size="sm" variant="quiet" onClick={() => void check()}>
                {common("action.retry")}
              </Button>
            }
          >
            {failure === null ? null : describe(failure)}
          </Callout>
        ) : (
          <>
            <p className="wiki-promotion__lead">
              {t(report.testModel ? "promotion.checkedSimulated" : "promotion.checked", {
                version: report.version,
                count: report.neighbors.length,
              })}
            </p>
            {report.testModel && blocked && (
              <Callout tone="warning" title={t("promotion.simulatedTitle")}>
                {t("promotion.simulatedBlockedBody")}
              </Callout>
            )}
            {report.outOfBudget && <Callout tone="warning">{t("promotion.outOfBudget")}</Callout>}
            {stale && (
              <Callout
                tone="warning"
                role="alert"
                title={t("promotion.staleTitle")}
                actions={
                  <Button size="sm" variant="primary" onClick={() => void check()}>
                    {t("promotion.checkAgain")}
                  </Button>
                }
              >
                {t("promotion.stale")}
              </Callout>
            )}
            {unpublished && (
              <Callout tone="warning" role="alert" title={t("promotion.unpublishedTitle")}>
                {t("promotion.unpublished")}
              </Callout>
            )}
            <Approved workspaceId={workspaceId} document={report.document} />
            <Findings workspaceId={workspaceId} report={report} />
            {!blocked ? (
              report.testModel ? (
                <Callout tone="warning" title={t("promotion.simulatedTitle")}>
                  {t("promotion.simulatedBody")}
                </Callout>
              ) : (
                <Callout tone="success" title={t("promotion.clear")}>
                  {t("promotion.clearBody")}
                </Callout>
              )
            ) : (
              <section className="wiki-promotion__resolve" aria-label={t("promotion.resolve")}>
                <h3 className="wiki-promotion__subhead">{t("promotion.resolve")}</h3>
                <RadioGroup
                  aria-label={t("promotion.resolve")}
                  value={resolution ?? ""}
                  onValueChange={(value) =>
                    setResolution(
                      value === "cancel" ? "cancel" : value === "propose" ? "propose" : "override",
                    )
                  }
                >
                  <Radio value="cancel" label={t("promotion.cancel")} hint={t("promotion.cancelHint")} />
                  <Radio
                    value="override"
                    label={t("promotion.override")}
                    hint={t("promotion.overrideHint")}
                  />
                  {conflicting.length > 0 && (
                    <Radio value="propose" label={t("promotion.propose")} hint={t("promotion.proposeHint")} />
                  )}
                </RadioGroup>
                {resolution === "override" && (
                  <Field label={t("promotion.reason")} hint={t("promotion.reasonHint")} required>
                    <Textarea
                      rows={3}
                      value={reason}
                      maxLength={REASON_MAX}
                      onChange={(changed) => setReason(changed.target.value)}
                    />
                  </Field>
                )}
                {resolution === "propose" &&
                  conflicting.map(({ page: other, summary }) => {
                    const fix = fixOf(other.slug);
                    return (
                      <fieldset key={other.slug} className="wiki-promotion__fix">
                        <legend className="wiki-promotion__fix-title">
                          {t("promotion.fixFor", { title: other.title })}
                        </legend>
                        <p className="wiki-promotion__summary">{summary}</p>
                        {other.currentVersion !== undefined && other.currentVersion !== other.version && (
                          <Callout tone="warning">
                            {t("promotion.divergedConflict", {
                              version: other.version,
                              currentVersion: other.currentVersion,
                            })}{" "}
                            <AppLink route="wikiPage" params={{ workspaceId, pageId: other.slug }}>
                              {t("promotion.openCurrentVersion", { version: other.currentVersion })}
                            </AppLink>
                          </Callout>
                        )}
                        {fix.edits.map((edit, index) => (
                          <div key={edit.id} className="wiki-promotion__edit">
                            <Field
                              label={t("promotion.oldStr", { n: index + 1 })}
                              hint={t("promotion.oldStrHint")}
                            >
                              <Textarea
                                rows={2}
                                value={edit.oldStr}
                                onChange={(changed) =>
                                  setFix(other.slug, {
                                    ...fix,
                                    edits: fix.edits.map((each) =>
                                      each.id === edit.id ? { ...each, oldStr: changed.target.value } : each,
                                    ),
                                  })
                                }
                              />
                            </Field>
                            <Field label={t("promotion.newStr", { n: index + 1 })}>
                              <Textarea
                                rows={2}
                                value={edit.newStr}
                                onChange={(changed) =>
                                  setFix(other.slug, {
                                    ...fix,
                                    edits: fix.edits.map((each) =>
                                      each.id === edit.id ? { ...each, newStr: changed.target.value } : each,
                                    ),
                                  })
                                }
                              />
                            </Field>
                            {fix.edits.length > 1 && (
                              <Button
                                size="sm"
                                variant="quiet"
                                icon={<Icon icon={X} />}
                                onClick={() =>
                                  setFix(other.slug, {
                                    ...fix,
                                    edits: fix.edits.filter((each) => each.id !== edit.id),
                                  })
                                }
                              >
                                {t("promotion.removeEdit")}
                              </Button>
                            )}
                          </div>
                        ))}
                        {fix.edits.length < EDITS_MAX && (
                          <Button
                            size="sm"
                            variant="quiet"
                            icon={<Icon icon={Plus} />}
                            onClick={() => setFix(other.slug, { ...fix, edits: [...fix.edits, blankEdit()] })}
                          >
                            {t("promotion.addEdit")}
                          </Button>
                        )}
                        <Field label={t("promotion.note")}>
                          <Input
                            value={fix.note}
                            maxLength={NOTE_MAX}
                            onChange={(changed) => setFix(other.slug, { ...fix, note: changed.target.value })}
                          />
                        </Field>
                      </fieldset>
                    );
                  })}
              </section>
            )}
            {failure !== null && (
              <Callout tone="danger" role="alert">
                {failure instanceof Error && !isApiError(failure) ? failure.message : describe(failure)}
              </Callout>
            )}
          </>
        )}
      </div>
      <footer className="wiki-about__foot">
        <Button variant="quiet" onClick={onClose}>
          {common("action.close")}
        </Button>
        {report !== null && !checking && !stale && (
          <>
            {!blocked && !unpublished && (
              <Button
                variant="primary"
                icon={<Icon icon={BadgeCheck} />}
                loading={sending}
                onClick={() => void promote("plain")}
              >
                {t(report.testModel ? "promotion.confirmSimulated" : "promotion.confirm")}
              </Button>
            )}
            {blocked && resolution === "cancel" && (
              <Button variant="quiet" loading={sending} onClick={() => void promote("cancel")}>
                {t("promotion.confirmCancel")}
              </Button>
            )}
            {blocked && !unpublished && resolution === "override" && (
              <Button
                variant="primary"
                loading={sending}
                disabled={reasonMissing}
                onClick={() => void promote("override")}
              >
                {t("promotion.confirmOverride")}
              </Button>
            )}
            {blocked && !unpublished && resolution === "propose" && (
              <Button
                variant="primary"
                loading={sending}
                disabled={proposals.length === 0}
                onClick={() => void promote("propose")}
              >
                {t("promotion.confirmPropose", { count: proposals.length })}
              </Button>
            )}
          </>
        )}
      </footer>
    </div>
  );
}

/** What becomes official: the kind, whose it is and, for a policy, the limits Business CI enforces with it. */
function Approved({
  workspaceId,
  document,
}: {
  workspaceId: string;
  document: WikiPromotionReport["document"];
}) {
  const t = useMessages("wiki");
  const sectors = useApiQuery("listSectors", { workspaceId }, { retry: false });
  const scope =
    document.sectorId === null
      ? t("governance.global")
      : (sectors.data?.find((sector) => sector.id === document.sectorId)?.name ??
        t("governance.sectorHidden"));
  const limits = Object.entries(document.policySpec ?? {});
  return (
    <section className="wiki-promotion__section" aria-label={t("promotion.approved")}>
      <h3 className="wiki-promotion__subhead">{t("promotion.approved")}</h3>
      <dl className="wiki-promotion__facts">
        <dt>{t("governance.kind")}</dt>
        <dd>{t(`governance.kind.${document.docKind}`)}</dd>
        <dt>{t("governance.scope")}</dt>
        <dd>{scope}</dd>
        {(document.docKind === "policy" || limits.length > 0) && (
          <>
            <dt>{t("promotion.limits")}</dt>
            <dd>
              {limits.length === 0 ? (
                t("promotion.noLimits")
              ) : (
                <ul className="wiki-promotion__list">
                  {limits.map(([key, value]) => (
                    <li key={key}>
                      <code>{key}</code>: <code>{JSON.stringify(value)}</code>
                    </li>
                  ))}
                </ul>
              )}
            </dd>
          </>
        )}
      </dl>
    </section>
  );
}

/** What the check found: contradictions, broken links, pages it couldn't read, and what reads this page. */
function Findings({ workspaceId, report }: { workspaceId: string; report: WikiPromotionReport }) {
  const t = useMessages("wiki");
  return (
    <>
      {report.contradictions.length > 0 && (
        <section className="wiki-promotion__section" aria-label={t("promotion.contradictions")}>
          <h3 className="wiki-promotion__subhead" data-tone="danger">
            {t("promotion.contradictionsCount", { count: report.contradictions.length })}
          </h3>
          <ul className="wiki-promotion__list">
            {report.contradictions.map((each) => (
              <li key={`${each.page.slug}:${each.summary}`} className="wiki-promotion__finding">
                <AppLink
                  route="wikiPage"
                  params={{ workspaceId, pageId: each.page.slug }}
                  search={{ about: "history", version: String(each.page.version) }}
                >
                  {each.page.title}
                </AppLink>{" "}
                <span className="page__muted">
                  ({t("promotion.comparedVersion", { version: each.page.version })})
                </span>
                <p className="wiki-promotion__summary">{each.summary}</p>
                {each.page.currentVersion !== undefined && each.page.currentVersion !== each.page.version && (
                  <p className="page__muted">
                    {t("promotion.divergedConflict", {
                      version: each.page.version,
                      currentVersion: each.page.currentVersion,
                    })}{" "}
                    <AppLink route="wikiPage" params={{ workspaceId, pageId: each.page.slug }}>
                      {t("promotion.openCurrentVersion", { version: each.page.currentVersion })}
                    </AppLink>
                  </p>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}
      {report.brokenLinks.length > 0 && (
        <section className="wiki-promotion__section" aria-label={t("promotion.brokenLinks")}>
          <h3 className="wiki-promotion__subhead" data-tone="danger">
            {t("promotion.brokenLinksCount", { count: report.brokenLinks.length })}
          </h3>
          <ul className="wiki-promotion__list">
            {report.brokenLinks.map((link) => (
              <li key={link.target}>
                [[{link.target}]] · {t(`promotion.link.${link.state}`)}
              </li>
            ))}
          </ul>
        </section>
      )}
      {report.uncheckedNeighbors > 0 && (
        <Callout tone="warning">{t("promotion.unchecked", { count: report.uncheckedNeighbors })}</Callout>
      )}
      {(report.impactedProcesses.length > 0 || report.impactedBases.length > 0) && (
        <section className="wiki-promotion__section" aria-label={t("promotion.impact")}>
          <h3 className="wiki-promotion__subhead">{t("promotion.impact")}</h3>
          <ul className="wiki-promotion__list">
            {report.impactedProcesses.map((process) => (
              <li key={process.id}>{t("promotion.impactProcess", { name: process.name })}</li>
            ))}
            {report.impactedBases.map((base) => (
              <li key={base.id}>{t("promotion.impactBase", { name: base.title })}</li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}
