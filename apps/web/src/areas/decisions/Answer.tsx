// Answering an item that is not an approval: the answer (one of the process's options, a free answer when
// it takes one, a preset for the kinds that have them, or the decision in the person's words), a note, and
// what to write down with it (GapResolver). Dismissing closes the item without an answer.
import type { DecisionItem } from "@vanr/contract";
import {
  Button,
  Dialog,
  DialogClose,
  DialogContent,
  Field,
  Input,
  Radio,
  RadioGroup,
  Textarea,
} from "@vanr/ui";
import { useState } from "react";
import { useMessages } from "../../i18n/react.tsx";
import type { Decide } from "./decide.ts";
import { type Capture, draftsOf, GapResolver, newCapture } from "./GapResolver.tsx";
import { capturesKnowledge, presetsOf } from "./kinds.tsx";
import { answerFits, CHOICE_MAX, captureProblem, type KindView, NOTE_MAX, resolveBody } from "./payload.ts";

/** The radio value of "another answer" on a process question that takes one: never one of its options. */
const OTHER = "\u0000other";

export function AnswerForm({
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
  const [picked, setPicked] = useState("");
  const [free, setFree] = useState("");
  const [note, setNote] = useState("");
  const [capture, setCapture] = useState<Capture>(() => newCapture(item));
  const [tried, setTried] = useState(false);

  const options = view.kind === "process_ask" ? view.options : [];
  const presets = presetsOf(item.kind);
  const withOptions = options.length > 0 || presets !== null;
  const takesFree =
    view.kind === "process_ask" ? options.length === 0 || view.allowFreeText : presets === null;
  const choice = !withOptions || picked === OTHER ? free : picked;
  const drafts = capturesKnowledge(item.kind) ? draftsOf(capture) : { precedent: null, wiki: null };
  const problem = captureProblem(drafts.precedent, drafts.wiki);
  const answerOk = answerFits(view, choice);

  const submit = () => {
    setTried(true);
    if (!answerOk || problem !== null) return;
    decide.resolve(
      resolveBody({ choice, note, payloadHash: null, precedent: drafts.precedent, wiki: drafts.wiki }),
    );
  };

  return (
    <section className="decision-answer" aria-label={t("answer.title")}>
      <h2 className="decision-section__title">{t("answer.title")}</h2>
      {withOptions && (
        <Field label={t("answer.choice")} error={tried && !answerOk ? t("answer.choice.missing") : undefined}>
          <RadioGroup value={picked} onValueChange={setPicked}>
            {options.map((option) => (
              <Radio key={option} value={option} label={option} />
            ))}
            {(presets ?? []).map((preset) => (
              <Radio key={preset} value={preset} label={t(`preset.${preset}`)} />
            ))}
            {view.kind === "process_ask" && view.allowFreeText && (
              <Radio value={OTHER} label={t("answer.other")} />
            )}
          </RadioGroup>
        </Field>
      )}
      {takesFree && (!withOptions || picked === OTHER) && (
        <Field
          label={withOptions ? t("answer.other.text") : t("answer.free")}
          hint={t("answer.free.hint")}
          error={tried && !answerOk ? t("answer.choice.missing") : undefined}
        >
          <Input value={free} maxLength={CHOICE_MAX} onChange={(event) => setFree(event.target.value)} />
        </Field>
      )}
      <Field label={t("answer.note")} hint={t("answer.note.hint")}>
        <Textarea value={note} maxLength={NOTE_MAX} onChange={(event) => setNote(event.target.value)} />
      </Field>
      {capturesKnowledge(item.kind) && (
        <GapResolver workspaceId={workspaceId} item={item} capture={capture} onChange={setCapture} />
      )}
      {tried && problem !== null && (
        <p className="decision-answer__problem" role="alert">
          {t(`capture.problem.${problem}`)}
        </p>
      )}
      <div className="decision-answer__actions">
        <Button variant="primary" loading={decide.pending} onClick={submit}>
          {t("answer.submit")}
        </Button>
        <DismissButton decide={decide} />
      </div>
    </section>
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
      <Button variant="ghost" disabled={decide.pending} onClick={() => setOpen(true)}>
        {t("dismiss.open")}
      </Button>
      <DialogContent
        title={t("dismiss.title")}
        description={t("dismiss.body")}
        closeLabel={common("action.close")}
        footer={
          <>
            <DialogClose asChild>
              <Button variant="ghost">{common("action.cancel")}</Button>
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
