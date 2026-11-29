// The roles at the table, the person's own place at it and the people's vote. While the debate is blind a
// role shows by the agent's letter only (the server sends no name); a person's role shows with their name.
// The vote is counted apart from the agents' majority and decides nothing.
import { isApiError } from "@vanr/client";
import type { DebateDetail, DebateRole } from "@vanr/contract";
import { Button, Field, Input, Select, SelectItem } from "@vanr/ui";
import { useState } from "react";
import { useMessages } from "../../i18n/react.tsx";
import { useMajorityText } from "./Positions.tsx";
import { type Directory, debateKeys, useDebateOutcome, useLatchedMutation, useMe } from "./shared.tsx";
import { ANSWER_MAX } from "./Talk.tsx";

export function RolesLine({ debate, directory }: { debate: DebateDetail; directory: Directory }) {
  const t = useMessages("debates");
  if (debate.roles.length === 0) return null;
  const who = (entry: DebateDetail["roles"][number]) =>
    entry.speaker !== null
      ? directory.name(entry.speaker)
      : t("pos.letter", { letter: entry.pseudonym ?? "?" });
  return (
    <ul className="debate-roles" aria-label={t("roles.label")}>
      {debate.roles.map((entry) => (
        <li key={`${entry.role}:${entry.speaker?.type ?? "letter"}:${entry.speaker?.id ?? entry.pseudonym}`}>
          {t("role.of", { role: t(`role.${entry.role}`), name: who(entry) })}
        </li>
      ))}
    </ul>
  );
}

type Seat = "none" | Extract<DebateRole, "debater" | "devil">;

/** The person's place at an open table: not seated, a debater or the devil's advocate. */
export function SeatChoice({ workspaceId, debate }: { workspaceId: string; debate: DebateDetail }) {
  const t = useMessages("debates");
  const me = useMe(workspaceId);
  const outcome = useDebateOutcome(workspaceId, debate.id);
  const take = useLatchedMutation("takeDebateRole", {
    invalidates: () => debateKeys(workspaceId, debate.id),
  });
  if (debate.status !== "open" || debate.phase === "concluding") return null;
  const seated = debate.speakers.some((s) => s.type === "person" && s.id === me.id);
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
    <section className="debate-section debate-seat" aria-labelledby="debate-seat">
      <h2 className="debate-section__title" id="debate-seat">
        {t("seat.title")}
      </h2>
      <Field label={t("seat.label")}>
        <Select value={current} onValueChange={choose} disabled={take.isPending}>
          <SelectItem value="none">{t("seat.none")}</SelectItem>
          <SelectItem value="debater">{t("seat.debater")}</SelectItem>
          <SelectItem value="devil">{t("seat.devil")}</SelectItem>
        </Select>
      </Field>
    </section>
  );
}

/** The people's vote: one per person, changed or taken back; not on a canceled debate. */
export function PeopleVote({ workspaceId, debate }: { workspaceId: string; debate: DebateDetail }) {
  const t = useMessages("debates");
  const me = useMe(workspaceId);
  const majorityText = useMajorityText();
  const outcome = useDebateOutcome(workspaceId, debate.id);
  const vote = useLatchedMutation("voteDebate", { invalidates: () => debateKeys(workspaceId, debate.id) });
  const mine = debate.peopleVotes.find((v) => v.userId === me.id) ?? null;
  const [answer, setAnswer] = useState("");
  if (debate.status === "canceled") return null;
  const send = (value: string | null) =>
    vote.fire(
      { workspaceId, debateId: debate.id, body: { answer: value } },
      {
        onSuccess: () => {
          setAnswer("");
          outcome.done(value === null ? t("vote.cleared") : t("vote.sent"));
        },
        onError: (error) => {
          if (isApiError(error) && error.rawCode === "debate.closed") setAnswer("");
          outcome.failed(error);
        },
      },
    );
  return (
    <section className="debate-section debate-vote" aria-labelledby="debate-vote">
      <h2 className="debate-section__title" id="debate-vote">
        {t("vote.title")}
      </h2>
      <p className="debate-section__note">{t("vote.body")}</p>
      {debate.peopleMajority !== null && (
        <p className="debate-vote__tally">{t("vote.tally", { text: majorityText(debate.peopleMajority) })}</p>
      )}
      {mine !== null && <p role="status">{t("vote.mine", { answer: mine.answer })}</p>}
      <form
        className="debate-vote__form"
        onSubmit={(event) => {
          event.preventDefault();
          if (answer.trim() !== "") send(answer.trim());
        }}
      >
        <Field label={t("vote.answer")}>
          {debate.options.length > 0 ? (
            <Select value={answer} onValueChange={setAnswer} placeholder={t("turn.answer.pick")}>
              {debate.options.map((option) => (
                <SelectItem key={option} value={option}>
                  {option}
                </SelectItem>
              ))}
            </Select>
          ) : (
            <Input
              value={answer}
              maxLength={ANSWER_MAX}
              onChange={(event) => setAnswer(event.target.value)}
            />
          )}
        </Field>
        <div className="debate-vote__actions">
          {mine !== null && (
            <Button variant="ghost" disabled={vote.isPending} onClick={() => send(null)}>
              {t("vote.clear")}
            </Button>
          )}
          <Button type="submit" disabled={answer.trim() === "" || vote.isPending} loading={vote.isPending}>
            {mine === null ? t("vote.send") : t("vote.change")}
          </Button>
        </div>
      </form>
    </section>
  );
}
