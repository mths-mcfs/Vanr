import { useApiMutation } from "@vanr/client/react";
import type { Routine } from "@vanr/contract";
import { Button, Callout, Field, Group, GroupActions, Radio, RadioGroup, Textarea } from "@vanr/ui";
import { useRef, useState } from "react";
import { useErrorMessage } from "../../../app/screens.tsx";
import { useMessages } from "../../../i18n/react.tsx";
import { useOutcome } from "../issues/shared.tsx";

const SAMPLE_MAX = 10_000;

export function RoutineTest({
  workspaceId,
  routine,
  onClose,
}: {
  workspaceId: string;
  routine: Routine;
  onClose: () => void;
}) {
  const t = useMessages("work");
  const common = useMessages("common");
  const describe = useErrorMessage("work");
  const outcome = useOutcome();
  const [sample, setSample] = useState("");
  const [which, setWhich] = useState<"draft" | "published">(routine.draft === null ? "published" : "draft");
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
          onClose();
        },
      },
    );

  return (
    <form
      className="work-routine-form"
      aria-label={t("recur.testTitle", { name: routine.name })}
      onSubmit={(submitted) => {
        submitted.preventDefault();
        start();
      }}
    >
      <Group>
        <p className="work-routine-field work-routine-field--note">{t("recur.testHelp")}</p>
        {routine.draft !== null && (
          <div className="work-routine-field">
            <Field label={t("recur.testWhich")}>
              <RadioGroup
                value={which}
                onValueChange={(value) => setWhich(value === "published" ? "published" : "draft")}
              >
                <Radio value="draft" label={t("recur.testDraft")} />
                <Radio value="published" label={t("recur.testPublished")} />
              </RadioGroup>
            </Field>
          </div>
        )}
        <div className="work-routine-field">
          <Field label={t("recur.testSample")} hint={t("recur.testSampleHint")}>
            <Textarea
              rows={4}
              value={sample}
              maxLength={SAMPLE_MAX}
              onChange={(changed) => setSample(changed.target.value)}
            />
          </Field>
        </div>
        <GroupActions>
          <Button variant="quiet" onClick={onClose}>
            {common("action.cancel")}
          </Button>
          <Button variant="primary" type="submit" loading={test.isPending}>
            {t("recur.testStart")}
          </Button>
        </GroupActions>
      </Group>
      {test.isError && (
        <Callout tone="danger" role="alert">
          {describe(test.error)}
        </Callout>
      )}
    </form>
  );
}
