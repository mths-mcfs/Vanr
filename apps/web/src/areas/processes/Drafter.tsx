// The drafter: a person says in plain words what the process does and the server drafts a spec from it. It is a
// composer: the words, the language of the draft and the send button, with room for the caller's own controls.
// Nothing is saved here; the draft, what it still lacks and the server's summary are shown, and the caller
// decides whether to keep it. A draft belongs to the sector it was drafted for: its Bases and policy pages are
// that sector's, so picking another sector puts it away.
import { useApiMutation } from "@vanr/client/react";
import { Button, Callout, Group, GroupActions, Row, Select, SelectItem, Textarea } from "@vanr/ui";
import { ArrowUp } from "lucide-react";
import { type ReactNode, useState } from "react";
import { useErrorMessage } from "../../app/screens.tsx";
import { useLocale, useMessages } from "../../i18n/react.tsx";
import { IssueList, useSpecSummary } from "./shared.tsx";
import { type ProcessSpec, type ProcessSpecIssue, readSpec } from "./spec.ts";

export type Draft = {
  /** The sector the draft was made for. */
  sectorId: string;
  spec: ProcessSpec;
  issues: ProcessSpecIssue[];
  summary: string;
  source: "model" | "rules";
};

export const DESCRIPTION_MAX = 4000;
const LANGUAGES = ["en", "pt"] as const;
type Language = (typeof LANGUAGES)[number];

/**
 * The composer and the draft it brings back. `sectorId` is the sector the draft may draw from; `controls` sit in
 * the composer's footer before the language (a sector picker); `onKeep` receives a draft the person chose, with
 * the words that made it.
 */
export function Drafter({
  workspaceId,
  sectorId,
  name,
  controls,
  keepLabel,
  onKeep,
}: {
  workspaceId: string;
  sectorId: string | undefined;
  name?: string;
  controls?: ReactNode;
  keepLabel: string;
  onKeep: (draft: Draft, description: string) => void;
}) {
  const t = useMessages("processes");
  const { locale } = useLocale();
  const describe = useErrorMessage("processes");
  const summarize = useSpecSummary();
  const [description, setDescription] = useState("");
  const [language, setLanguage] = useState<Language>(locale === "pt-BR" ? "pt" : "en");
  const [draft, setDraft] = useState<Draft | null>(null);
  const [malformed, setMalformed] = useState(false);
  const run = useApiMutation("createProcessDraft");

  // A draft made for another sector than the one picked now is not offered.
  const shown = draft !== null && draft.sectorId === sectorId ? draft : null;
  const ready = sectorId !== undefined && description.trim() !== "";

  const ask = () => {
    if (sectorId === undefined || description.trim() === "" || run.isPending) return;
    setDraft(null);
    setMalformed(false);
    run.mutate(
      {
        workspaceId,
        body: {
          sectorId,
          description: description.trim(),
          language,
          ...(name !== undefined && name.trim() !== "" ? { name: name.trim() } : {}),
        },
      },
      {
        onSuccess: (result) => {
          const spec = readSpec(result.spec);
          if (spec === null) {
            setMalformed(true);
            return;
          }
          setDraft({ sectorId, spec, issues: result.issues, summary: result.summary, source: result.source });
        },
      },
    );
  };

  return (
    <section className="processes__drafter" aria-label={t("drafter.title")}>
      <div className="processes__composer">
        <Textarea
          className="processes__composer-text"
          rows={3}
          maxLength={DESCRIPTION_MAX}
          aria-label={t("drafter.description")}
          placeholder={t("drafter.hint")}
          value={description}
          onChange={(event) => setDescription(event.target.value)}
          onKeyDown={(event) => {
            // The words may run over several lines; Ctrl or Cmd with Enter sends them.
            if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
              event.preventDefault();
              ask();
            }
          }}
        />
        <div className="processes__composer-tools">
          {controls}
          <Select
            aria-label={t("drafter.language")}
            value={language}
            onValueChange={(value) => setLanguage(LANGUAGES.find((each) => each === value) ?? "en")}
          >
            {LANGUAGES.map((each) => (
              <SelectItem key={each} value={each}>
                {t(`drafter.language.${each}`)}
              </SelectItem>
            ))}
          </Select>
          <Button
            variant="primary"
            className="processes__send"
            icon={<ArrowUp size={17} aria-hidden="true" />}
            aria-label={t("drafter.run")}
            loading={run.isPending}
            disabled={!ready}
            onClick={ask}
          />
        </div>
      </div>
      {run.isError && (
        <Callout tone="danger" role="alert">
          {describe(run.error)}
        </Callout>
      )}
      {malformed && (
        <Callout tone="danger" role="alert">
          {t("drafter.malformed")}
        </Callout>
      )}
      {shown !== null && (
        <Group role="region" aria-label={t("drafter.result")} className="processes__draft">
          <div className="processes__draft-head">
            <p className="processes__draft-name">{shown.spec.name}</p>
            <p className="processes__draft-summary">{shown.summary}</p>
          </div>
          <ol className="processes__draft-rows" aria-label={t("drafter.steps")}>
            {shown.spec.steps.map((step) => (
              <li key={step.id}>
                <Row kind="property" title={step.title} value={t(`kind.${step.kind}`)} />
              </li>
            ))}
          </ol>
          <div className="processes__draft-check">
            {shown.issues.length > 0 ? (
              <IssueList issues={shown.issues} label={t("drafter.issues")} />
            ) : (
              <p className="processes__ok">{t("drafter.ready")}</p>
            )}
          </div>
          <GroupActions>
            <span className="processes__draft-meta">
              {summarize(shown.spec)} · {t(`drafter.source.${shown.source}`)}
            </span>
            <Button variant="primary" onClick={() => onKeep(shown, description.trim())}>
              {keepLabel}
            </Button>
          </GroupActions>
        </Group>
      )}
    </section>
  );
}
