// A new assignment: its goal, an optional title, the channel it lives in, who does the work and how commands
// on the runner are approved. The workspace's one agent takes it, so nobody picks one. It opens on its own
// page, not started: the agent drafts a plan and the owner starts it.
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type { AssignmentExecutor, CommandPolicy } from "@vanr/contract";
import { Button, Callout, Dialog, DialogContent, Field, Input, Select, SelectItem, Textarea } from "@vanr/ui";
import { useState } from "react";
import { useGo } from "../../../app/navigation.tsx";
import { useErrorMessage } from "../../../app/screens.tsx";
import { useMessages } from "../../../i18n/react.tsx";
import { useOutcome } from "../issues/shared.tsx";
import { PartError, PartLoading } from "../parts.tsx";
import { ASSIGNMENT_TITLE_MAX, GOAL_MAX } from "./shared.tsx";

// "agent" sends none, so the agent's own setting holds; the others set this assignment's.
const POLICIES = ["agent", "when_safe", "always", "never"] as const satisfies readonly (
  | CommandPolicy
  | "agent"
)[];

export function NewAssignmentDialog({ workspaceId, onClose }: { workspaceId: string; onClose: () => void }) {
  const t = useMessages("work");
  const common = useMessages("common");
  const describe = useErrorMessage("work");
  const outcome = useOutcome();
  const go = useGo();
  // The server lists the agents the person may hand work to: the workspace's one agent, or none.
  const eligible = useApiQuery("listAssignmentEligibleAgents", { workspaceId });
  const agent = (eligible.data ?? []).find((each) => each.qualifies);
  // The channels come with the agents: the form waits for both, and a failed load is retried here.
  const channels = useApiQuery("listChannels", { workspaceId });
  // The channels list has the person's direct messages too, and an assignment never lives in one.
  const dms = useApiQuery("getDms", { workspaceId });
  const direct = new Set((dms.data ?? []).map((dm) => dm.channelId));
  // Where the person may write, as the server takes it: any public channel (creating there joins
  // it, and the form says so), a private one only as a member.
  const writable = (channels.data ?? []).filter(
    (channel) => !direct.has(channel.id) && (channel.visibility === "public" || channel.isMember),
  );
  const [goal, setGoal] = useState("");
  const [title, setTitle] = useState("");
  const [chosenChannel, setChannelId] = useState("");
  const channelId = writable.some((channel) => channel.id === chosenChannel)
    ? chosenChannel
    : (writable.find((channel) => channel.isGeneral)?.id ?? writable[0]?.id ?? "");
  const joining = writable.find((channel) => channel.id === channelId && !channel.isMember);
  const [chosenExecutor, setExecutor] = useState<AssignmentExecutor | "">("");
  const [policy, setPolicy] = useState<(typeof POLICIES)[number]>("agent");
  const agentId = agent?.agentId ?? "";
  const executors = agent?.executors ?? [];
  const executor =
    chosenExecutor !== "" && executors.includes(chosenExecutor) ? chosenExecutor : executors[0];
  const create = useApiMutation("createAssignment", {
    invalidates: () => [{ method: "listAssignments", args: { workspaceId } }],
  });
  const ready = goal.trim() !== "" && agentId !== "" && channelId !== "" && !create.isPending;

  const submit = () => {
    if (!ready) return;
    create.mutate(
      {
        workspaceId,
        body: {
          goal: goal.trim(),
          agentId,
          channelId,
          ...(policy !== "agent" && { commandPolicy: policy }),
          ...(title.trim() !== "" && { title: title.trim() }),
          ...(executor !== undefined && { executor }),
        },
      },
      {
        onSuccess: (assignment) => {
          outcome.done(t("asg.form.created"));
          onClose();
          void go("assignment", { workspaceId, assignmentId: assignment.id });
        },
      },
    );
  };

  return (
    <Dialog open onOpenChange={(next) => !next && onClose()}>
      <DialogContent
        size="lg"
        title={t("asg.new")}
        closeLabel={common("action.close")}
        footer={
          <>
            <Button variant="quiet" onClick={onClose}>
              {common("action.cancel")}
            </Button>
            <Button
              variant="primary"
              type="submit"
              form="work-new-assignment"
              disabled={!ready}
              loading={create.isPending}
            >
              {t("asg.form.create")}
            </Button>
          </>
        }
      >
        {eligible.isPending || channels.isPending || dms.isPending ? (
          <PartLoading />
        ) : eligible.isError && eligible.data === undefined ? (
          <PartError
            title={t("asg.form.agentsFailed")}
            error={eligible.error}
            onRetry={() => void eligible.refetch()}
          />
        ) : (channels.isError && channels.data === undefined) || (dms.isError && dms.data === undefined) ? (
          <PartError
            title={t("asg.form.channelsFailed")}
            error={channels.error ?? dms.error}
            onRetry={() => {
              void channels.refetch();
              void dms.refetch();
            }}
          />
        ) : agent === undefined ? (
          <p className="work-note">{t("asg.form.noAgent")}</p>
        ) : (
          <form
            id="work-new-assignment"
            className="work-form"
            onSubmit={(event) => {
              event.preventDefault();
              submit();
            }}
          >
            <Field label={t("asg.form.goal")} hint={t("asg.form.goalHint")} required>
              <Textarea
                rows={5}
                value={goal}
                maxLength={GOAL_MAX}
                autoFocus
                onChange={(event) => setGoal(event.target.value)}
              />
            </Field>
            <Field label={t("asg.form.title")} hint={t("asg.form.titleHint")}>
              <Input
                value={title}
                maxLength={ASSIGNMENT_TITLE_MAX}
                onChange={(event) => setTitle(event.target.value)}
              />
            </Field>
            <div className="work-form__row">
              <Field
                label={t("asg.form.channel")}
                {...(joining !== undefined && { hint: t("asg.form.joins", { channel: joining.name }) })}
              >
                <Select value={channelId} onValueChange={setChannelId}>
                  {writable.map((channel) => (
                    <SelectItem key={channel.id} value={channel.id}>
                      #{channel.name}
                    </SelectItem>
                  ))}
                </Select>
              </Field>
              {executors.length > 1 && executor !== undefined && (
                <Field label={t("asg.form.executor")}>
                  <Select
                    value={executor}
                    onValueChange={(value) => setExecutor(executors.find((each) => each === value) ?? "")}
                  >
                    {executors.map((each) => (
                      <SelectItem key={each} value={each}>
                        {t(`asg.form.executor.${each}`)}
                      </SelectItem>
                    ))}
                  </Select>
                </Field>
              )}
              <Field label={t("asg.form.policy")}>
                <Select
                  value={policy}
                  onValueChange={(value) => setPolicy(POLICIES.find((each) => each === value) ?? "agent")}
                >
                  {POLICIES.map((each) => (
                    <SelectItem key={each} value={each}>
                      {t(`asg.form.policy.${each}`)}
                    </SelectItem>
                  ))}
                </Select>
              </Field>
            </div>
            {create.isError && (
              <Callout tone="danger" role="alert">
                {describe(create.error)}
              </Callout>
            )}
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
