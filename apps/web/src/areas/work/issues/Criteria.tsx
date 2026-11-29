// An issue's acceptance criteria: checked one by one, or the whole list edited (the ones kept keep their
// mark). Each criterion carries its evidence (a link, a test's output, a screenshot from the Drive), and an
// agent the person picks checks every criterion against that evidence alone; what it said stays under
// the criterion until the text or the evidence changes.
import { type KeyPrefix, useApiMutation } from "@vanr/client/react";
import type { CriterionEvidence, Issue, IssueCriterion } from "@vanr/contract";
import {
  Button,
  Checkbox,
  Dialog,
  DialogContent,
  Field,
  Input,
  Select,
  SelectItem,
  Textarea,
} from "@vanr/ui";
import { Check, Paperclip, Pencil, Plus, Sparkles, X } from "lucide-react";
import { useState } from "react";
import { useMessages } from "../../../i18n/react.tsx";
import { useRelativeTime } from "../../../i18n/relative-time.tsx";
import { type Actors, CRITERIA_MAX, CRITERION_MAX, useOutcome } from "./shared.tsx";

const EVIDENCE_MAX = 5;
const EVIDENCE_TEXT_MAX = { link: 2000, test: 8000, image: 500 } as const;
const EVIDENCE_KINDS = ["link", "test", "image"] as const;

type Draft = CriterionEvidence & { fileName?: string };

const invalidEvidence = (item: Draft) =>
  item.text.length > EVIDENCE_TEXT_MAX[item.kind] ||
  (item.kind === "link" && !/^https?:\/\/\S+$/i.test(item.text.trim())) ||
  (item.kind === "test" && item.text.trim() === "") ||
  (item.kind === "image" && !item.fileId);

/** The agent that does the work (and pays for it): only ones the person may talk to. */
export function AgentPick({
  actors,
  value,
  onChange,
}: {
  actors: Actors;
  value: string;
  onChange: (agentId: string) => void;
}) {
  const t = useMessages("work");
  return (
    <Field label={t("ai.agent")} hint={actors.reachable.length > 0 ? t("ai.agentHint") : t("ai.noAgent")}>
      <Select value={value} onValueChange={onChange} placeholder={t("ai.agent")}>
        {actors.reachable.map((agent) => (
          <SelectItem key={agent.id} value={agent.id}>
            {`${agent.name} (@${agent.handle})`}
          </SelectItem>
        ))}
      </Select>
    </Field>
  );
}

/** The agent picked; it starts on the first one the person may talk to. */
export function useAgentChoice(actors: Actors) {
  const [picked, setPicked] = useState("");
  return [picked || (actors.reachable[0]?.id ?? ""), setPicked] as const;
}

function EvidenceDialog({
  workspaceId,
  issue,
  criterion,
  onClose,
  invalidates,
}: {
  workspaceId: string;
  issue: Issue;
  criterion: IssueCriterion;
  onClose: () => void;
  invalidates: () => KeyPrefix[];
}) {
  const t = useMessages("work");
  const common = useMessages("common");
  const outcome = useOutcome();
  const [items, setItems] = useState<Draft[]>(criterion.evidence ?? []);
  const save = useApiMutation("setCriterionEvidence", {
    invalidates,
    onError: (error) => outcome.failed(error),
  });
  const upload = useApiMutation("uploadFile", { onError: (error) => outcome.failed(error) });
  const set = (at: number, patch: Partial<Draft>) =>
    setItems((now) => now.map((item, index) => (index === at ? { ...item, ...patch } : item)));
  const invalid = items.some(invalidEvidence);
  // While the save is on its way the rows hold still: what it sends is what the dialog closes on.
  const saving = save.isPending;
  return (
    <Dialog open onOpenChange={(next) => !next && onClose()}>
      <DialogContent
        size="lg"
        title={t("evidence.of", { text: criterion.text })}
        description={t("evidence.help")}
        closeLabel={common("action.close")}
        footer={
          <>
            <Button variant="ghost" onClick={onClose}>
              {common("action.cancel")}
            </Button>
            <Button
              variant="primary"
              disabled={invalid || upload.isPending}
              loading={save.isPending}
              onClick={() =>
                save.mutate(
                  {
                    workspaceId,
                    issueId: issue.id,
                    criterionId: criterion.id,
                    body: {
                      evidence: items.map(({ kind, text, fileId }) =>
                        kind === "image" ? { kind, text: text.trim(), fileId } : { kind, text: text.trim() },
                      ),
                    },
                  },
                  { onSuccess: onClose },
                )
              }
            >
              {t("form.save")}
            </Button>
          </>
        }
      >
        <ul className="work-evidence">
          {items.map((item, at) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: a draft row has no id of its own until it is saved
            <li key={at} className="work-evidence__row">
              <Select
                aria-label={t("evidence.kind")}
                value={item.kind}
                disabled={saving}
                onValueChange={(kind) => {
                  const known = EVIDENCE_KINDS.find((each) => each === kind);
                  if (known !== undefined)
                    set(at, { kind: known, text: "", fileId: null, fileName: undefined });
                }}
              >
                {EVIDENCE_KINDS.map((kind) => (
                  <SelectItem key={kind} value={kind}>
                    {t(`evidence.kind.${kind}`)}
                  </SelectItem>
                ))}
              </Select>
              {item.kind === "test" ? (
                <Textarea
                  aria-label={t("evidence.text.test")}
                  rows={4}
                  value={item.text}
                  disabled={saving}
                  maxLength={EVIDENCE_TEXT_MAX.test}
                  onChange={(event) => set(at, { text: event.target.value })}
                />
              ) : (
                <Input
                  aria-label={t(`evidence.text.${item.kind}`)}
                  placeholder={t(`evidence.text.${item.kind}`)}
                  value={item.text}
                  disabled={saving}
                  maxLength={EVIDENCE_TEXT_MAX[item.kind]}
                  onChange={(event) => set(at, { text: event.target.value })}
                />
              )}
              {item.kind === "image" && (
                <label className="work-evidence__file">
                  <span className="page__muted">
                    {item.fileName ?? (item.fileId ? t("evidence.file") : t("evidence.pick"))}
                  </span>
                  <input
                    type="file"
                    accept="image/png,image/jpeg,image/gif,image/webp"
                    aria-label={t("evidence.file")}
                    disabled={upload.isPending || saving}
                    onChange={(event) => {
                      const file = event.target.files?.[0];
                      if (file === undefined) return;
                      upload.mutate(
                        {
                          workspaceId,
                          body: {
                            file: { blob: file, fileName: file.name },
                            ...(issue.channelId !== null && { channelId: issue.channelId }),
                          },
                        },
                        { onSuccess: (made) => set(at, { fileId: made.id, fileName: file.name }) },
                      );
                    }}
                  />
                </label>
              )}
              <Button
                variant="ghost"
                size="sm"
                icon={<X size={14} />}
                aria-label={t("evidence.remove", { n: at + 1 })}
                // An upload lands on its row by place: no row leaves while one is on its way.
                disabled={upload.isPending || saving}
                onClick={() => setItems((now) => now.filter((_, index) => index !== at))}
              />
            </li>
          ))}
        </ul>
        <Button
          variant="ghost"
          icon={<Plus size={14} />}
          disabled={items.length >= EVIDENCE_MAX || saving}
          onClick={() => setItems([...items, { kind: "link", text: "" }])}
        >
          {t("evidence.add")}
        </Button>
      </DialogContent>
    </Dialog>
  );
}

/** Under a criterion: its evidence, what the checker said, and the button that edits the evidence. */
function CriterionExtra({
  workspaceId,
  issue,
  criterion,
  actors,
  invalidates,
}: {
  workspaceId: string;
  issue: Issue;
  criterion: IssueCriterion;
  actors: Actors;
  invalidates: () => KeyPrefix[];
}) {
  const t = useMessages("work");
  const ago = useRelativeTime();
  const [open, setOpen] = useState(false);
  const check = criterion.check ?? null;
  const count = criterion.evidence?.length ?? 0;
  return (
    <div className="work-criterion__extra">
      <Button size="sm" variant="ghost" icon={<Paperclip size={14} />} onClick={() => setOpen(true)}>
        {count > 0 ? t("evidence.count", { count }) : t("evidence.title")}
      </Button>
      {check !== null && (
        <p className={check.passes ? "work-check is-ok" : "work-check"}>
          {check.passes ? <Check size={14} aria-hidden="true" /> : <X size={14} aria-hidden="true" />}
          <strong>{check.passes ? t("check.passed") : t("check.failed")}</strong>{" "}
          <span className="work-check__reason">{check.reason}</span>{" "}
          <span className="page__muted">
            {t("check.by", { name: actors.name({ type: "agent", id: check.agentId }), when: ago(check.at) })}
          </span>
        </p>
      )}
      {open && (
        <EvidenceDialog
          workspaceId={workspaceId}
          issue={issue}
          criterion={criterion}
          invalidates={invalidates}
          onClose={() => setOpen(false)}
        />
      )}
    </div>
  );
}

/** "Check the criteria": the agent picked judges each criterion by its evidence. */
function CheckCriteria({
  workspaceId,
  issue,
  actors,
  invalidates,
}: {
  workspaceId: string;
  issue: Issue;
  actors: Actors;
  invalidates: () => KeyPrefix[];
}) {
  const t = useMessages("work");
  const outcome = useOutcome();
  const [agentId, setAgentId] = useAgentChoice(actors);
  const check = useApiMutation("checkIssueCriteria", {
    invalidates,
    onError: (error) => outcome.failed(error),
  });
  if (issue.criteria.length === 0) return null;
  return (
    <details className="work-ai">
      <summary>
        <Sparkles size={14} aria-hidden="true" /> {t("check.title")}
      </summary>
      <p className="page__muted">{t("check.help")}</p>
      <AgentPick actors={actors} value={agentId} onChange={setAgentId} />
      <div className="work-actions">
        <Button
          variant="primary"
          disabled={agentId === ""}
          loading={check.isPending}
          onClick={() =>
            check.mutate(
              { workspaceId, issueId: issue.id, body: { agentId } },
              { onSuccess: () => outcome.done(t("check.done")) },
            )
          }
        >
          {t("check.title")}
        </Button>
      </div>
    </details>
  );
}

export function Criteria({
  workspaceId,
  issue,
  actors,
}: {
  workspaceId: string;
  issue: Issue;
  actors: Actors;
}) {
  const t = useMessages("work");
  const common = useMessages("common");
  const outcome = useOutcome();
  const [draft, setDraft] = useState<{ id?: string; text: string }[] | null>(null);
  const invalidates = (): KeyPrefix[] => [
    { method: "getIssueBySeq", args: { workspaceId, issueSeq: String(issue.number) } },
    { method: "getIssueActivity", args: { workspaceId, issueId: issue.id } },
    { method: "listIssues", args: { workspaceId } },
  ];
  const mark = useApiMutation("replaceIssueCriterion", {
    invalidates,
    onError: (error) => outcome.failed(error),
  });
  const replace = useApiMutation("setIssueCriteria", {
    invalidates,
    onError: (error) => outcome.failed(error),
  });

  if (draft !== null) {
    const tooLong = draft.some((each) => each.text.trim().length > CRITERION_MAX);
    // While the save is on its way the draft holds still: what it sends is what the editor closes on.
    const saving = replace.isPending;
    return (
      <section className="work-section" aria-label={t("issue.criteria")}>
        <h2 className="page__heading">{t("issue.criteria")}</h2>
        <ul className="work-criteria-edit">
          {draft.map((each, at) => (
            <li key={each.id ?? `new-${at}`}>
              <Input
                aria-label={t("criteria.n", { n: at + 1 })}
                value={each.text}
                disabled={saving}
                maxLength={CRITERION_MAX}
                onChange={(event) =>
                  setDraft(
                    draft.map((item, index) => (index === at ? { ...item, text: event.target.value } : item)),
                  )
                }
              />
              <Button
                variant="ghost"
                size="sm"
                icon={<X size={14} />}
                aria-label={t("criteria.remove", { n: at + 1 })}
                disabled={saving}
                onClick={() => setDraft(draft.filter((_, index) => index !== at))}
              />
            </li>
          ))}
        </ul>
        <div className="work-actions">
          <Button
            variant="ghost"
            icon={<Plus size={14} />}
            disabled={draft.length >= CRITERIA_MAX || saving}
            onClick={() => setDraft([...draft, { text: "" }])}
          >
            {t("criteria.add")}
          </Button>
          <Button variant="ghost" disabled={saving} onClick={() => setDraft(null)}>
            {common("action.cancel")}
          </Button>
          <Button
            variant="primary"
            disabled={tooLong}
            loading={replace.isPending}
            onClick={() =>
              replace.mutate(
                {
                  workspaceId,
                  issueId: issue.id,
                  body: {
                    criteria: draft
                      .map((each) => ({ ...each, text: each.text.trim() }))
                      .filter((each) => each.text !== ""),
                  },
                },
                { onSuccess: () => setDraft(null) },
              )
            }
          >
            {t("form.save")}
          </Button>
        </div>
      </section>
    );
  }

  return (
    <section className="work-section" aria-label={t("issue.criteria")}>
      <header className="work-section__head">
        <h2 className="page__heading">{t("issue.criteria")}</h2>
        <Button
          size="sm"
          variant="ghost"
          icon={<Pencil size={14} />}
          onClick={() => setDraft(issue.criteria.map((each) => ({ id: each.id, text: each.text })))}
        >
          {t("criteria.edit")}
        </Button>
      </header>
      {issue.criteria.length === 0 ? (
        <p className="page__muted">{t("issue.noCriteria")}</p>
      ) : (
        <ul className="work-checklist">
          {issue.criteria.map((criterion) => (
            <li key={criterion.id}>
              <Checkbox
                label={criterion.text}
                checked={criterion.done}
                disabled={mark.isPending && mark.variables?.criterionId === criterion.id}
                onCheckedChange={(done) =>
                  mark.mutate({
                    workspaceId,
                    issueId: issue.id,
                    criterionId: criterion.id,
                    body: { done: done === true },
                  })
                }
              />
              <CriterionExtra
                workspaceId={workspaceId}
                issue={issue}
                criterion={criterion}
                actors={actors}
                invalidates={invalidates}
              />
            </li>
          ))}
        </ul>
      )}
      <CheckCriteria workspaceId={workspaceId} issue={issue} actors={actors} invalidates={invalidates} />
    </section>
  );
}
