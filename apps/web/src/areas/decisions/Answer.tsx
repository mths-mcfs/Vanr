// Answering an item that is not an approval. In the queue it is decided in place: one button per answer
// the item offers (its presets, or the process's options), or a short answer and Decide when it takes free
// text. On its page the same answers take a note and what to write down with them (GapResolver), and the
// item can be dismissed: closed without an answer.
import type { DecisionItem } from "@vanr/contract";
import {
  Button,
  Dialog,
  DialogClose,
  DialogContent,
  Field,
  Group,
  GroupActions,
  Input,
  Textarea,
} from "@vanr/ui";
import { useState } from "react";
import { useMessages } from "../../i18n/react.tsx";
import type { Decide } from "./decide.ts";
import { type Capture, draftsOf, GapResolver, newCapture } from "./GapResolver.tsx";
import { capturesKnowledge, type Preset, presetAction, presetsOf } from "./kinds.tsx";
import { answerFits, CHOICE_MAX, captureProblem, type KindView, NOTE_MAX, resolveBody } from "./payload.ts";
import { type MayResolve, useMayResolve } from "./shared.tsx";

/** What an item can be answered with: its fixed answers, and whether it also takes the person's words. */
type Answers = { presets: readonly Preset[]; options: readonly string[]; takesFree: boolean };

function answersOf(item: DecisionItem, view: KindView): Answers {
  const presets = presetsOf(item) ?? [];
  const options = view.kind === "process_ask" ? view.options : [];
  const takesFree =
    view.kind === "process_ask" ? options.length === 0 || view.allowFreeText : presets.length === 0;
  return { presets, options, takesFree };
}

/**
 * The fixed answers as buttons, primary on the right: a preset pair reads refuse then accept, a process's
 * options stay in its order, all quiet, since none of them is the expected one.
 */
function ChoiceButtons({
  answers,
  pending,
  primary,
  onChoose,
}: {
  answers: Answers;
  pending: boolean;
  /** Whether the first preset is the group's primary action: not when a free answer's Decide is. */
  primary: boolean;
  onChoose: (choice: string) => void;
}) {
  const t = useMessages("decisions");
  const [first, ...rest] = answers.presets;
  return (
    <>
      {answers.options.map((option) => (
        <Button key={option} variant="quiet" disabled={pending} onClick={() => onChoose(option)}>
          {option}
        </Button>
      ))}
      {[...rest].reverse().map((preset) => (
        <Button key={preset} variant="quiet" disabled={pending} onClick={() => onChoose(preset)}>
          {t(presetAction(preset))}
        </Button>
      ))}
      {first !== undefined && (
        <Button
          variant={primary ? "primary" : "quiet"}
          loading={primary && pending}
          disabled={!primary && pending}
          onClick={() => onChoose(first)}
        >
          {t(presetAction(first))}
        </Button>
      )}
    </>
  );
}

/** Why the person gets no buttons: the check is running, it failed (with a retry), or the item is not theirs. */
function NotAnswerable({ may }: { may: Exclude<MayResolve, { state: "yes" }> }) {
  const t = useMessages("decisions");
  if (may.state === "loading")
    return (
      <p className="decision-note" role="status">
        {t("answer.checking")}
      </p>
    );
  if (may.state === "failed")
    return (
      <div className="decision-note decision-note--action">
        <span>{t("answer.checkFailed")}</span>
        <Button variant="quiet" size="sm" onClick={may.retry}>
          {t("action.retry")}
        </Button>
      </div>
    );
  return <p className="decision-note">{t("answer.notYours")}</p>;
}

/** In the queue: decided in place, with no note and nothing written down. */
export function QuickAnswer({
  workspaceId,
  item,
  view,
  decide,
}: {
  workspaceId: string;
  item: DecisionItem;
  view: KindView;
  decide: Decide;
}) {
  const t = useMessages("decisions");
  const may = useMayResolve(workspaceId, item);
  const [free, setFree] = useState("");
  if (may.state !== "yes") return <NotAnswerable may={may} />;
  const answers = answersOf(item, view);
  const send = (choice: string) =>
    decide.resolve(resolveBody({ choice, note: "", payloadHash: null, precedent: null, wiki: null }));
  const fixed = answers.presets.length + answers.options.length > 0;
  // With fixed answers the buttons are the answer; a free answer besides them is given on the item's page.
  if (fixed)
    return (
      <GroupActions>
        <ChoiceButtons answers={answers} pending={decide.pending} primary onChoose={send} />
      </GroupActions>
    );
  return (
    <form
      className="decision-inline"
      onSubmit={(event) => {
        event.preventDefault();
        if (answerFits(view, free)) send(free);
      }}
    >
      <Input
        aria-label={t("answer.free")}
        placeholder={t("answer.free.placeholder")}
        value={free}
        maxLength={CHOICE_MAX}
        onChange={(event) => setFree(event.target.value)}
      />
      {/* Never a greyed-out primary: an empty answer just sends nothing. */}
      <Button type="submit" variant="primary" loading={decide.pending}>
        {t("answer.submit")}
      </Button>
    </form>
  );
}

/** On the item's page: what to write down, then the answer with its note. */
export function AnswerGroups({
  workspaceId,
  item,
  view,
  decide,
}: {
  workspaceId: string;
  item: DecisionItem;
  view: KindView;
  decide: Decide;
}) {
  const t = useMessages("decisions");
  const may = useMayResolve(workspaceId, item);
  if (may.state !== "yes")
    return (
      <Group label={t("answer.title")}>
        <NotAnswerable may={may} />
      </Group>
    );
  return <AnswerForm workspaceId={workspaceId} item={item} view={view} decide={decide} />;
}

function AnswerForm({
  workspaceId,
  item,
  view,
  decide,
}: {
  workspaceId: string;
  item: DecisionItem;
  view: KindView;
  decide: Decide;
}) {
  const t = useMessages("decisions");
  const [free, setFree] = useState("");
  const [note, setNote] = useState("");
  const [capture, setCapture] = useState<Capture>(() => newCapture(item));
  const [problem, setProblem] = useState<"answer" | NonNullable<ReturnType<typeof captureProblem>> | null>(
    null,
  );
  const answers = answersOf(item, view);
  const fixed = answers.presets.length + answers.options.length > 0;

  const submit = (choice: string) => {
    const drafts = capturesKnowledge(item.kind) ? draftsOf(capture) : { precedent: null, wiki: null };
    const missing = answerFits(view, choice) ? captureProblem(drafts.precedent, drafts.wiki) : "answer";
    setProblem(missing);
    if (missing !== null) return;
    decide.resolve(
      resolveBody({ choice, note, payloadHash: null, precedent: drafts.precedent, wiki: drafts.wiki }),
    );
  };

  return (
    <>
      {capturesKnowledge(item.kind) && (
        <GapResolver workspaceId={workspaceId} item={item} capture={capture} onChange={setCapture} />
      )}
      <Group label={t("answer.title")} list={false}>
        {answers.takesFree && (
          <div className="decision-form">
            <Field
              label={fixed ? t("answer.other.text") : t("answer.free")}
              hint={t("answer.free.hint")}
              error={problem === "answer" ? t("answer.choice.missing") : undefined}
            >
              <Input value={free} maxLength={CHOICE_MAX} onChange={(event) => setFree(event.target.value)} />
            </Field>
          </div>
        )}
        <div className="decision-form">
          <Field label={t("answer.note")} hint={t("answer.note.hint")}>
            <Textarea value={note} maxLength={NOTE_MAX} onChange={(event) => setNote(event.target.value)} />
          </Field>
        </div>
        {problem !== null && problem !== "answer" && (
          <p className="decision-note" data-tone="danger" role="alert">
            {t(`capture.problem.${problem}`)}
          </p>
        )}
        <GroupActions>
          <DismissButton decide={decide} />
          <ChoiceButtons
            answers={answers}
            pending={decide.pending}
            primary={!answers.takesFree}
            onChoose={submit}
          />
          {answers.takesFree && (
            <Button variant="primary" loading={decide.pending} onClick={() => submit(free)}>
              {t("answer.submit")}
            </Button>
          )}
        </GroupActions>
      </Group>
    </>
  );
}

/** Closes the item without an answer: it no longer applies. Nothing else is written. */
export function DismissButton({ decide }: { decide: Decide }) {
  const t = useMessages("decisions");
  const common = useMessages("common");
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState("");
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <Button
        variant="quiet"
        className="decision-dismiss"
        disabled={decide.pending}
        onClick={() => setOpen(true)}
      >
        {t("dismiss.open")}
      </Button>
      <DialogContent
        title={t("dismiss.title")}
        description={t("dismiss.body")}
        closeLabel={common("action.close")}
        footer={
          <>
            <DialogClose asChild>
              <Button variant="quiet">{common("action.cancel")}</Button>
            </DialogClose>
            <Button
              variant="primary"
              loading={decide.pending}
              // A 409 closes the dialog too: the page says what moved and offers to reload.
              onClick={() => decide.dismiss(note, () => setOpen(false))}
            >
              {t("dismiss.confirm")}
            </Button>
          </>
        }
      >
        <Field label={t("dismiss.note")}>
          <Textarea value={note} maxLength={NOTE_MAX} onChange={(event) => setNote(event.target.value)} />
        </Field>
      </DialogContent>
    </Dialog>
  );
}
