// Testing a routine: the agent really runs on the draft or on what's published, but every write is only
// recorded as what it would do. An example of what the trigger would bring stands in for the email or the call.
import { useApiMutation } from "@vanr/client/react";
import type { Routine } from "@vanr/contract";
import { Button, Callout, Dialog, DialogContent, Field, Radio, RadioGroup, Textarea } from "@vanr/ui";
import { useRef, useState } from "react";
import { useErrorMessage } from "../../../app/screens.tsx";
import { useMessages } from "../../../i18n/react.tsx";
import { useOutcome } from "../issues/shared.tsx";

const SAMPLE_MAX = 10_000;

export function RoutineTest({
  workspaceId,
  routine,
  onClose,
  onStarted,
}: {
  workspaceId: string;
  routine: Routine;
  onClose: () => void;
  onStarted: () => void;
}) {
  const t = useMessages("work");
  const common = useMessages("common");
  const describe = useErrorMessage("work");
  const outcome = useOutcome();
  const [sample, setSample] = useState("");
  const [which, setWhich] = useState<"draft" | "published">(routine.draft === null ? "published" : "draft");
  // One key per intent, as with running it now: a repeated click starts one test.
  const key = useRef(crypto.randomUUID());
  const test = useApiMutation("testRoutine", {
    invalidates: () => [
      { method: "listRoutines" as const, args: { workspaceId } },
      { method: "listRoutineRuns" as const, args: { workspaceId, routineId: routine.id } },
    ],
  });
  const start = () =>
    test.mutate(
      {
        workspaceId,
        routineId: routine.id,
        body: {
          key: key.current,
          draft: which === "draft",
          ...(sample.trim() !== "" && { sample: sample.trim() }),
        },
      },
      {
        onSuccess: () => {
          outcome.done(t("recur.testStarted", { name: routine.name }));
          onStarted();
          onClose();
        },
      },
    );

  return (
    <Dialog open onOpenChange={(next) => !next && onClose()}>
      <DialogContent
        title={t("recur.testTitle", { name: routine.name })}
        closeLabel={common("action.close")}
        footer={
          <>
            <Button variant="ghost" onClick={onClose}>
              {common("action.cancel")}
            </Button>
            <Button variant="primary" loading={test.isPending} onClick={start}>
              {t("recur.testStart")}
            </Button>
          </>
        }
      >
        <div className="work-form">
          <p className="work-note">{t("recur.testHelp")}</p>
          {routine.draft !== null && (
            <Field label={t("recur.testWhich")}>
              <RadioGroup
                value={which}
                onValueChange={(value) => setWhich(value === "published" ? "published" : "draft")}
              >
                <Radio value="draft" label={t("recur.testDraft")} />
                <Radio value="published" label={t("recur.testPublished")} />
              </RadioGroup>
            </Field>
          )}
          <Field label={t("recur.testSample")} hint={t("recur.testSampleHint")}>
            <Textarea
              rows={4}
              value={sample}
              maxLength={SAMPLE_MAX}
              onChange={(changed) => setSample(changed.target.value)}
            />
          </Field>
          {test.isError && (
            <Callout tone="danger" role="alert">
              {describe(test.error)}
            </Callout>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
