import { Select, SelectItem, Surface, Wordmark } from "@vanr/ui";
import { type ReactNode, useEffect, useRef } from "react";
import { LOCALES } from "../i18n/locales.ts";
import { useLocale, useMessages } from "../i18n/react.tsx";
import { useDocumentTitle } from "./screens.tsx";
import { APPEARANCE, choiceOf, useAppearance } from "./theme.tsx";

function Controls() {
  const t = useMessages("common");
  const { locale, setLocale } = useLocale();
  const { appearance, change } = useAppearance();
  return (
    <div className="acct__controls">
      <Select
        size="sm"
        aria-label={t("language.label")}
        value={locale}
        onValueChange={(value) => {
          const next = LOCALES.find((candidate) => candidate === value);
          if (next !== undefined) setLocale(next);
        }}
      >
        {LOCALES.map((candidate) => (
          <SelectItem key={candidate} value={candidate}>
            {t(`language.${candidate}`)}
          </SelectItem>
        ))}
      </Select>
      <Select
        size="sm"
        aria-label={t("theme.label")}
        value={appearance.theme}
        onValueChange={(value) => {
          const next = choiceOf("theme", value);
          if (next !== undefined) change("theme", next);
        }}
      >
        {APPEARANCE.theme.map((candidate) => (
          <SelectItem key={candidate} value={candidate}>
            {t(`theme.${candidate}`)}
          </SelectItem>
        ))}
      </Select>
    </div>
  );
}

/** Standalone page outside the frame; focuses the title on screen change. */
export function StandalonePage({
  title,
  why,
  children,
  footer,
}: {
  title: string;
  why?: ReactNode;
  children?: ReactNode;
  footer?: ReactNode;
}) {
  useDocumentTitle(title);
  const heading = useRef<HTMLHeadingElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: the title changing is the screen changing.
  useEffect(() => {
    heading.current?.focus();
  }, [title]);
  return (
    <div className="acct">
      <Controls />
      <main className="acct__column">
        <Wordmark size="md" />
        {/* Only the wordmark and the controls sit on the desk itself: the tones do not read on its grain. */}
        <Surface className="acct__card">
          <div className="acct__head">
            <h1 className="acct__title" tabIndex={-1} ref={heading}>
              {title}
            </h1>
            {why !== undefined && <p className="acct__why">{why}</p>}
          </div>
          {children}
          {footer !== undefined && <p className="acct__foot">{footer}</p>}
        </Surface>
      </main>
    </div>
  );
}
