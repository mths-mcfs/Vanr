// How a debate ended, as the page's first groups after the debate itself: the synthesis (decision, summary,
// where the table agrees and what is still open, dissent, the majority before and after the challenges) with
// the verdict and its acceptance, the issues already made, the steps it proposes, where the verdict goes,
// and a row to the blind read (a sub-view) that checks whether the debate beat a single agent's first answer.
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type { DebateDetail, DebateIssueItem } from "@vanr/contract";
import { Button, Group, GroupActions, Row, SwitchRow } from "@vanr/ui";
import { type ReactNode, useState } from "react";
import { AppLink } from "../../app/navigation.tsx";
import { useErrorMessage } from "../../app/screens.tsx";
import { useMessages } from "../../i18n/react.tsx";
import { useRelativeTime } from "../../i18n/relative-time.tsx";
import { Destinations, Veto, VetoNotice } from "./Destinations.tsx";
import { useMajorityText } from "./Positions.tsx";
import { TextRow } from "./parts.tsx";
import {
  type Directory,
  debateKeys,
  useDebateOutcome,
  useLatchedMutation,
  useMe,
  useOnce,
} from "./shared.tsx";

/** The server takes at most this many steps per request, with these lengths. */
const ISSUES_PER_REQUEST = 30;
const ISSUE_TITLE_MAX = 300;
const ISSUE_OWNER_MAX = 100;
const ISSUE_STEP_MAX = 500;

/** Cuts text to a limit without leaving half an emoji or a trailing space, as the server keeps it. */
export function fit(text: string, max: number): string {
  const cut = text.trim().slice(0, max);
  return (/[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut).trimEnd();
}

/** A step of the synthesis as the server takes it; its title matches the issue it becomes. */
export function issueItem(step: { title: string; owner?: string; step?: string }): DebateIssueItem {
  const owner = step.owner?.trim() ?? "";
  const detail = step.step?.trim() ?? "";
  return {
    title: fit(step.title, ISSUE_TITLE_MAX),
    ...(owner !== "" && { owner: fit(owner, ISSUE_OWNER_MAX) }),
    ...(detail !== "" && { step: fit(detail, ISSUE_STEP_MAX) }),
  };
}

type Props = { workspaceId: string; debate: DebateDetail; directory: Directory; steers: boolean };

export function Outcome(props: Props) {
  const { debate } = props;
  if (debate.synthesis === null && debate.status !== "done") return null;
  // A new revision of the synthesis starts the steps over.
  return <OutcomeGroups key={debate.synthesis?.revision ?? 0} {...props} />;
}

function OutcomeGroups({ workspaceId, debate, directory, steers }: Props) {
  const t = useMessages("debates");
  const majorityText = useMajorityText();
  const synthesis = debate.synthesis;
  const steps = (synthesis?.structured.items ?? []).map(issueItem).filter((step) => step.title !== "");
  // Steps made from this view count as made at once, before the debate reloads, and stay so if a later
  // batch fails: a retry never sends them again.
  const [madeHere, setMadeHere] = useState<readonly string[]>([]);
  const made = new Set([...debate.issues.map((issue) => issue.title), ...madeHere]);
  const open = steps.map((step, index) => ({ step, index })).filter(({ step }) => !made.has(step.title));
  const [picked, setPicked] = useState<number[]>(() => open.map(({ index }) => index));
  const done = debate.status === "done";
  const s = synthesis?.structured;
  const agreements = s?.agreements ?? [];
  const disagreements = s?.disagreements ?? [];
  const dissent = s?.dissent ?? [];
  const blank =
    s !== undefined && s.summary.trim() === "" && (s.decision ?? "").trim() === "" && steps.length === 0;
  const list = (lines: string[]) => (
    <ul>
      {lines.map((line) => (
        <li key={line}>{line}</li>
      ))}
    </ul>
  );
  return (
    <>
      <Group list={false} label={t("out.title")}>
        {synthesis !== null && s !== undefined && (
          <>
            {synthesis.fallback === "budget" && <TextRow tone="muted">{t("out.fallback")}</TextRow>}
            {(s.decision ?? "").trim() !== "" && (
              <TextRow label={t("out.decision")} tone="strong">
                {s.decision}
              </TextRow>
            )}
            {s.summary.trim() !== "" && <TextRow>{s.summary}</TextRow>}
            {blank && <TextRow tone="muted">{t("out.empty")}</TextRow>}
            {agreements.length > 0 && <TextRow label={t("out.agree")}>{list(agreements)}</TextRow>}
            {disagreements.length > 0 && (
              <TextRow label={t("out.disagree")}>
                {disagreements.map((point) => (
                  <div key={point.point} className="debate-text__point">
                    <p>{point.point}</p>
                    <ul>
                      {point.sides.map((side) => (
                        <li key={side.position}>
                          <strong>{side.position}</strong>
                          {side.mustProve.trim() !== "" && (
                            <> {t("out.mustProve", { text: side.mustProve })}</>
                          )}
                        </li>
                      ))}
                    </ul>
                  </div>
                ))}
              </TextRow>
            )}
            {dissent.length > 0 && <TextRow label={t("out.dissent")}>{list(dissent)}</TextRow>}
            {(synthesis.baseline !== undefined || synthesis.final !== undefined) && (
              <>
                <Row kind="property" title={t("out.baseline")} value={majorityText(synthesis.baseline)} />
                <Row kind="property" title={t("out.final")} value={majorityText(synthesis.final)} />
              </>
            )}
          </>
        )}
        {done && <Verdict workspaceId={workspaceId} debate={debate} directory={directory} steers={steers} />}
        {done && synthesis !== null && (
          <Row
            title={t("blind.title")}
            link={
              <AppLink
                route="debate"
                params={{ workspaceId, debateId: debate.id }}
                search={{ view: "blind" }}
              />
            }
          />
        )}
      </Group>
      {debate.issues.length > 0 && (
        <Group label={t("out.issues")}>
          {debate.issues.map((issue) => (
            <Row
              key={issue.id}
              title={`#${issue.number} ${issue.title}`}
              link={<AppLink route="issue" params={{ workspaceId, issueSeq: String(issue.number) }} />}
            />
          ))}
        </Group>
      )}
      {steers && debate.veto === null && open.length > 0 && (
        <Steps
          workspaceId={workspaceId}
          debateId={debate.id}
          open={open}
          picked={picked}
          setPicked={setPicked}
          onMade={(titles) => setMadeHere((all) => [...all, ...titles])}
        />
      )}
      <Destinations workspaceId={workspaceId} debate={debate} steers={steers} />
    </>
  );
}

function Steps({
  workspaceId,
  debateId,
  open,
  picked,
  setPicked,
  onMade,
}: {
  workspaceId: string;
  debateId: string;
  open: { step: DebateIssueItem; index: number }[];
  picked: number[];
  setPicked: (next: (list: number[]) => number[]) => void;
  onMade: (titles: string[]) => void;
}) {
  const t = useMessages("debates");
  const outcome = useDebateOutcome(workspaceId, debateId);
  const create = useApiMutation("createDebateIssue");
  const once = useOnce();
  const [sending, setSending] = useState(false);
  const chosen = open.filter(({ index }) => picked.includes(index)).map(({ step }) => step);
  // Latched: a second click before the button greys out would make every chosen issue twice.
  const submit = () =>
    once((done) => {
      if (chosen.length === 0) return done();
      setSending(true);
      void (async () => {
        let made = 0;
        try {
          for (let at = 0; at < chosen.length; at += ISSUES_PER_REQUEST) {
            const batch = chosen.slice(at, at + ISSUES_PER_REQUEST);
            const result = await create.mutateAsync({ workspaceId, debateId, body: { items: batch } });
            made += result.issues.length;
            onMade(batch.map((step) => step.title));
          }
          outcome.done(t("out.madeIssues", { count: made }));
        } catch (error) {
          outcome.failed(error);
        } finally {
          // Whatever was made before a failure shows as made, and is not offered again: the button comes
          // back only once the debate has reloaded with its new issues, so a second click can't repeat them.
          await outcome.refresh().catch(() => undefined);
          setSending(false);
          done();
        }
      })();
    });
  return (
    <Group label={t("out.steps")}>
      {open.map(({ step, index }) => (
        <SwitchRow
          key={`${index}:${step.title}`}
          title={step.title}
          detail={step.owner === undefined ? undefined : t("out.stepOwner", { owner: step.owner })}
          checked={picked.includes(index)}
          onCheckedChange={(on) =>
            setPicked((list) => (on ? [...list, index] : list.filter((each) => each !== index)))
          }
        />
      ))}
      <GroupActions>
        <Button variant="primary" disabled={chosen.length === 0} loading={sending} onClick={submit}>
          {t("out.makeIssues", { count: chosen.length })}
        </Button>
      </GroupActions>
    </Group>
  );
}

/** The verdict's line in the synthesis group: who accepted or reverted it, the veto, and what who steers can do. */
function Verdict({ workspaceId, debate, directory, steers }: Props) {
  const t = useMessages("debates");
  const when = useRelativeTime();
  const me = useMe(workspaceId);
  const outcome = useDebateOutcome(workspaceId, debate.id);
  const act = useLatchedMutation("setDebateVerdict", {
    invalidates: () => debateKeys(workspaceId, debate.id),
  });
  const verdict = debate.verdictState;
  const person = (id: string) => directory.name({ type: "person", id });
  const status =
    verdict?.state === "accepted"
      ? t("verdict.acceptedBy", { name: person(verdict.endorsedBy), when: when(verdict.acceptedAt) })
      : verdict?.state === "reverted" && verdict.revertedBy !== undefined && verdict.revertedAt !== undefined
        ? t("verdict.revertedBy", { name: person(verdict.revertedBy), when: when(verdict.revertedAt) })
        : t("verdict.pending");
  const action = verdict?.state === "accepted" ? "revert" : "accept";
  const seated = debate.speakers.some((s) => s.type === "person" && s.id === me.id);
  const canVeto = debate.veto === null && (seated || steers);
  const canAct = steers && !(action === "accept" && debate.veto !== null);
  const buttons: ReactNode[] = [];
  if (canVeto)
    buttons.push(
      <Veto key="veto" workspaceId={workspaceId} debate={debate} directory={directory} steers={steers} />,
    );
  if (canAct)
    buttons.push(
      <Button
        key="act"
        variant={action === "accept" ? "primary" : "quiet"}
        loading={act.isPending}
        onClick={() =>
          act.fire({ workspaceId, debateId: debate.id, body: { action } }, { onError: outcome.failed })
        }
      >
        {t(action === "accept" ? "verdict.accept" : "verdict.revert")}
      </Button>,
    );
  const pending = debate.veto === null && verdict?.state !== "accepted";
  return (
    <>
      <TextRow label={t("verdict.title")} tone={pending && steers ? "decision" : undefined} role="status">
        {status}
      </TextRow>
      <VetoNotice debate={debate} directory={directory} />
      {buttons.length > 0 && <GroupActions>{buttons}</GroupActions>}
    </>
  );
}

/** The blind read, a sub-view: the pair is drawn on the server the first time it is asked for. */
export function BlindRead({ workspaceId, debateId }: { workspaceId: string; debateId: string }) {
  const t = useMessages("debates");
  return (
    <Group label={t("blind.title")}>
      <TextRow tone="muted">{t("blind.body")}</TextRow>
      <BlindPair workspaceId={workspaceId} debateId={debateId} />
    </Group>
  );
}

function BlindPair({ workspaceId, debateId }: { workspaceId: string; debateId: string }) {
  const t = useMessages("debates");
  const common = useMessages("common");
  const describe = useErrorMessage("debates");
  const pair = useApiQuery("reviewDebate", { workspaceId, debateId }, { retry: false });
  const pick = useLatchedMutation("reviewDebatePickReview");
  const [shown, setShown] = useState<"a" | "b" | "tie" | null>(null);
  if (pair.isPending)
    return (
      <TextRow tone="muted" role="status">
        {t("blind.loading")}
      </TextRow>
    );
  if (pair.isError && pair.data === undefined)
    return (
      <div className="debate-text" data-tone="danger" role="alert">
        <div className="debate-text__body">
          {t("blind.failed")}: {describe(pair.error)}
        </div>
        <Button size="sm" variant="quiet" onClick={() => void pair.refetch()}>
          {common("action.retry")}
        </Button>
      </div>
    );
  const chosen = shown ?? pair.data.pick;
  const label = (side: "a" | "b" | "tie") => (side === "tie" ? t("blind.tie") : t(`blind.${side}`));
  const choose = (side: "a" | "b" | "tie") =>
    pick.fire({ workspaceId, debateId, body: { pick: side } }, { onSuccess: (next) => setShown(next.pick) });
  return (
    <>
      {(["a", "b"] as const).map((side) => (
        <article
          key={side}
          className="debate-text"
          data-picked={chosen === side || undefined}
          aria-labelledby={`debate-blind-${side}`}
        >
          <span className="debate-text__label" id={`debate-blind-${side}`}>
            {t(`blind.${side}`)}
          </span>
          <div className="debate-text__body">{pair.data[side]}</div>
        </article>
      ))}
      {pick.isError && (
        <TextRow tone="danger" role="alert">
          {describe(pick.error)}
        </TextRow>
      )}
      {chosen !== null && <TextRow role="status">{t("blind.picked", { pick: label(chosen) })}</TextRow>}
      <GroupActions>
        <Button variant="quiet" disabled={pick.isPending} onClick={() => choose("a")}>
          {t("blind.pickA")}
        </Button>
        <Button variant="quiet" disabled={pick.isPending} onClick={() => choose("tie")}>
          {t("blind.tie")}
        </Button>
        <Button variant="quiet" disabled={pick.isPending} onClick={() => choose("b")}>
          {t("blind.pickB")}
        </Button>
      </GroupActions>
    </>
  );
}
