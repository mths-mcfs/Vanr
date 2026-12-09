// Who sits at the table and what each one does there (debater, devil's advocate, checker), whoever the
// round still waits on, and the person's own place; then the people's vote, counted apart from the table.
import { isApiError } from "@vanr/client";
import type { DebateDetail, DebateRole } from "@vanr/contract";
import { Button, Field, Group, GroupActions, Input, Row, Select, SelectItem } from "@vanr/ui";
import { useState } from "react";
import { useMessages } from "../../i18n/react.tsx";
import { useMajorityText } from "./Positions.tsx";
import { SeatFace, TextRow } from "./parts.tsx";
import {
  type Directory,
  debateKeys,
  seatsOf,
  useDebateOutcome,
  useLatchedMutation,
  useMe,
} from "./shared.tsx";
import { ANSWER_MAX } from "./Talk.tsx";

type Props = { workspaceId: string; debate: DebateDetail; directory: Directory; steers: boolean };

/**
 * The table, one row per seat in speaking order: the role when it isn't plain debating, and whether the round
 * waits on that seat. While blind an agent's role is known only by its letter, so it gets a row of its own.
 */
export function TableGroup({ workspaceId, debate, directory, steers }: Props) {
  const t = useMessages("debates");
  const me = useMe(workspaceId).id;
  const live = debate.status === "open";
  const roleOf = (type: string, id: string) =>
    debate.roles.find((entry) => entry.speaker?.type === type && entry.speaker.id === id)?.role;
  const lettered = debate.roles.filter((entry) => entry.speaker === null);
  const value = (parts: (string | null | undefined)[]) => parts.filter(Boolean).join(" · ");
  return (
    <Group list label={t("row.seats")}>
      {seatsOf(debate).map((seat) => {
        const role = roleOf(seat.type, seat.id);
        const waited = live && seat.type === "person" && debate.waitingUserIds.includes(seat.id);
        const thinking = live && seat.type !== "person" && debate.engagedAgentIds.includes(seat.id);
        const state = waited
          ? t(seat.id === me ? "state.yourTurn" : "row.waited")
          : thinking
            ? t("row.thinking")
            : null;
        return (
          <Row
            key={`${seat.type}:${seat.id}`}
            leading={<SeatFace seat={seat} directory={directory} />}
            title={directory.name(seat)}
            value={value([role === undefined ? null : t(`role.${role}`), state])}
            valueTone={waited && seat.id === me ? "decision" : "muted"}
          />
        );
      })}
      {lettered.map((entry) => (
        <Row
          key={`${entry.role}:${entry.pseudonym}`}
          leading={
            <span className="debate-post__letter" aria-hidden="true">
              {entry.pseudonym ?? "?"}
            </span>
          }
          title={t("pos.letter", { letter: entry.pseudonym ?? "?" })}
          value={t(`role.${entry.role}`)}
        />
      ))}
      <SeatChoice workspaceId={workspaceId} debate={debate} steers={steers} />
    </Group>
  );
}

type Seat = "none" | Extract<DebateRole, "debater" | "devil">;

// Only who runs the debate seats a person; a seated person can change their role or stand up (#173, card A4).
function SeatChoice({ workspaceId, debate, steers }: Omit<Props, "directory">) {
  const t = useMessages("debates");
  const me = useMe(workspaceId);
  const outcome = useDebateOutcome(workspaceId, debate.id);
  const take = useLatchedMutation("takeDebateRole", {
    invalidates: () => debateKeys(workspaceId, debate.id),
  });
  if (debate.status !== "open" || debate.phase === "concluding") return null;
  const seated = debate.speakers.some((s) => s.type === "person" && s.id === me.id);
  if (!seated && !steers) return null;
  const devil = debate.roles.some(
    (r) => r.role === "devil" && r.speaker?.type === "person" && r.speaker.id === me.id,
  );
  const current: Seat = !seated ? "none" : devil ? "devil" : "debater";
  const choose = (next: string) => {
    if (next === current) return;
    const role = next === "debater" || next === "devil" ? next : null;
    take.fire(
      { workspaceId, debateId: debate.id, body: { role } },
      { onSuccess: () => outcome.done(t("seat.saved")), onError: outcome.failed },
    );
  };
  return (
    <Row
      kind="property"
      title={t("seat.label")}
      value={
        <Select aria-label={t("seat.label")} value={current} onValueChange={choose} disabled={take.isPending}>
          <SelectItem value="none">{t("seat.none")}</SelectItem>
          <SelectItem value="debater">{t("seat.debater")}</SelectItem>
          <SelectItem value="devil">{t("seat.devil")}</SelectItem>
        </Select>
      }
    />
  );
}

export function PeopleVote({ workspaceId, debate }: { workspaceId: string; debate: DebateDetail }) {
  const t = useMessages("debates");
  const me = useMe(workspaceId);
  const majorityText = useMajorityText();
  const outcome = useDebateOutcome(workspaceId, debate.id);
  const vote = useLatchedMutation("voteDebate", { invalidates: () => debateKeys(workspaceId, debate.id) });
  const mine = debate.peopleVotes.find((v) => v.userId === me.id) ?? null;
  const seated = debate.speakers.some((s) => s.type === "person" && s.id === me.id);
  const [answer, setAnswer] = useState("");
  // Who isn't seated only reads the tally (#173, card A4).
  if (debate.status === "canceled" || (!seated && debate.peopleMajority === null)) return null;
  const clearIfUnchanged = (sent: string | null) =>
    setAnswer((now) => (now.trim() === (sent ?? "") ? "" : now));
  const send = (value: string | null) =>
    vote.fire(
      { workspaceId, debateId: debate.id, body: { answer: value } },
      {
        onSuccess: () => {
          clearIfUnchanged(value);
          outcome.done(value === null ? t("vote.cleared") : t("vote.sent"));
        },
        onError: (error) => {
          if (isApiError(error) && error.rawCode === "debate.closed") clearIfUnchanged(value);
          outcome.failed(error);
        },
      },
    );
  const content = (
    <Group list={false} label={t("vote.title")}>
      {seated && <TextRow tone="muted">{t("vote.body")}</TextRow>}
      {debate.peopleMajority !== null && (
        <Row kind="property" title={t("vote.people")} value={majorityText(debate.peopleMajority)} />
      )}
      {mine !== null && <TextRow role="status">{t("vote.mine", { answer: mine.answer })}</TextRow>}
      {seated &&
        (debate.options.length > 0 ? (
          <Row
            kind="property"
            title={t("vote.answer")}
            value={
              <Select
                aria-label={t("vote.answer")}
                value={answer}
                onValueChange={setAnswer}
                placeholder={t("turn.answer.pick")}
              >
                {debate.options.map((option) => (
                  <SelectItem key={option} value={option}>
                    {option}
                  </SelectItem>
                ))}
              </Select>
            }
          />
        ) : (
          <div className="debate-field">
            <Field label={t("vote.answer")}>
              <Input
                value={answer}
                maxLength={ANSWER_MAX}
                onChange={(event) => setAnswer(event.target.value)}
              />
            </Field>
          </div>
        ))}
      {seated && (
        <GroupActions>
          {mine !== null && (
            <Button variant="quiet" disabled={vote.isPending} onClick={() => send(null)}>
              {t("vote.clear")}
            </Button>
          )}
          <Button type="submit" disabled={answer.trim() === "" || vote.isPending} loading={vote.isPending}>
            {mine === null ? t("vote.send") : t("vote.change")}
          </Button>
        </GroupActions>
      )}
    </Group>
  );
  if (!seated) return content;
  return (
    <form
      className="debate-vote"
      aria-label={t("vote.title")}
      onSubmit={(event) => {
        event.preventDefault();
        if (answer.trim() !== "") send(answer.trim());
      }}
    >
      {content}
    </form>
  );
}
