// The drafter: a person says in plain words what the process does and the server drafts a spec from it. Nothing
// is saved here; the draft, what it still lacks and the server's summary are shown, and the caller decides
// whether to keep it. A draft belongs to the sector it was drafted for: its Bases and policy pages are that
// sector's, so picking another sector puts it away.
import { useApiMutation } from "@vanr/client/react";
import { Button, Callout, Field, Textarea } from "@vanr/ui";
import { Sparkles } from "lucide-react";
import { useId, useState } from "react";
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
 * The description box, the language the draft is written in and the result. `sectorId` is the sector the draft
 * may draw from; `keep` receives a draft the person chose, with the words that made it.
 */
export function Drafter({
  workspaceId,
  sectorId,
  name,
  keepLabel,
  onKeep,
}: {
  workspaceId: string;
  sectorId: string | undefined;
  name?: string;
  keepLabel: string;
  onKeep: (draft: Draft, description: string) => void;
}) {
  const t = useMessages("processes");
  const { locale } = useLocale();
  const describe = useErrorMessage("processes");
  const summarize = useSpecSummary();
  const id = useId();
  const [description, setDescription] = useState("");
  const [language, setLanguage] = useState<Language>(locale === "pt-BR" ? "pt" : "en");
  const [draft, setDraft] = useState<Draft | null>(null);
  const [malformed, setMalformed] = useState(false);
  const run = useApiMutation("createProcessDraft");

  // A draft made for another sector than the one picked now is not offered.
  const shown = draft !== null && draft.sectorId === sectorId ? draft : null;

  const ask = () => {
    if (sectorId === undefined || description.trim() === "") return;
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
      <Field label={t("drafter.description")} hint={t("drafter.hint")}>
        <Textarea
          rows={4}
          maxLength={DESCRIPTION_MAX}
          value={description}
          onChange={(event) => setDescription(event.target.value)}
        />
      </Field>
      <div className="processes__row">
        <Field label={t("drafter.language")} controlId={`${id}-language`}>
          <select
            id={`${id}-language`}
            className="processes__select"
            value={language}
            onChange={(event) => setLanguage(LANGUAGES.find((each) => each === event.target.value) ?? "en")}
          >
            {LANGUAGES.map((each) => (
              <option key={each} value={each}>
                {t(`drafter.language.${each}`)}
              </option>
            ))}
          </select>
        </Field>
        <Button
          icon={<Sparkles size={16} aria-hidden="true" />}
          loading={run.isPending}
          disabled={sectorId === undefined || description.trim() === ""}
          onClick={ask}
        >
          {t("drafter.run")}
        </Button>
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
        <section className="processes__draft" aria-label={t("drafter.result")}>
          <p className="processes__draft-name">{shown.spec.name}</p>
          <p className="page__muted">{shown.summary}</p>
          <p className="processes__meta">
            {summarize(shown.spec)} · {t(`drafter.source.${shown.source}`)}
          </p>
          <ol className="processes__draft-steps" aria-label={t("drafter.steps")}>
            {shown.spec.steps.map((step) => (
              <li key={step.id}>
                <span>{step.title}</span> <span className="processes__kind">{t(`kind.${step.kind}`)}</span>
              </li>
            ))}
          </ol>
          {shown.issues.length > 0 ? (
            <IssueList issues={shown.issues} label={t("drafter.issues")} />
          ) : (
            <p className="processes__ok">{t("drafter.ready")}</p>
          )}
          <div className="processes__row">
            <Button variant="primary" onClick={() => onKeep(shown, description.trim())}>
              {keepLabel}
            </Button>
          </div>
        </section>
      )}
    </section>
  );
}
