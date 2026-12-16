// Template strip shown on an empty page while editing: five lightweight built-in starters
// (populated directly into the editor) plus workspace templates applied through `apply-template`.
import type { WikiPage, WikiPageSummary } from "@vanr/contract";
import { Button, Icon } from "@vanr/ui";
import { CalendarDays, FileCode2, FileText, type LucideIcon, Scale, ShieldCheck, Wrench } from "lucide-react";
import { useMemo } from "react";
import { useMessages } from "../../../i18n/react.tsx";

const STARTERS: readonly {
  id: "meeting" | "rfc" | "runbook" | "policy" | "decision";
  icon: LucideIcon;
}[] = [
  { id: "meeting", icon: CalendarDays },
  { id: "rfc", icon: FileCode2 },
  { id: "runbook", icon: Wrench },
  { id: "policy", icon: ShieldCheck },
  { id: "decision", icon: Scale },
];

export function EmptyTemplates({
  page,
  pages,
  busy,
  onApplyStarter,
  onApplyWorkspace,
}: {
  page: WikiPage;
  pages: readonly WikiPageSummary[];
  busy: boolean;
  onApplyStarter: (markdown: string) => void;
  onApplyWorkspace: (templateId: string) => Promise<void>;
}) {
  const t = useMessages("wiki");
  const workspaceTemplates = useMemo(
    () =>
      pages.filter(
        (each) =>
          each.isTemplate === true &&
          each.slug !== page.slug &&
          (page.id === undefined || each.id !== page.id) &&
          each.id !== undefined,
      ),
    [pages, page.id, page.slug],
  );

  return (
    <section className="wiki-templates" aria-label={t("templates.heading")}>
      <p className="wiki-templates__heading">{t("templates.heading")}</p>
      <div className="wiki-templates__list">
        {STARTERS.map((starter) => (
          <Button
            key={starter.id}
            size="sm"
            variant="quiet"
            disabled={busy}
            icon={<Icon icon={starter.icon} />}
            onClick={() => onApplyStarter(t(`templates.body.${starter.id}`))}
          >
            {t(`templates.starter.${starter.id}`)}
          </Button>
        ))}
      </div>
      {workspaceTemplates.length > 0 && (
        <>
          <p className="wiki-templates__sub">{t("templates.workspace")}</p>
          <div className="wiki-templates__list">
            {workspaceTemplates.map((tmpl) => (
              <Button
                key={tmpl.id}
                size="sm"
                variant="quiet"
                disabled={busy}
                icon={tmpl.icon ? <span aria-hidden="true">{tmpl.icon}</span> : <Icon icon={FileText} />}
                onClick={() => {
                  if (tmpl.id !== undefined) void onApplyWorkspace(tmpl.id);
                }}
              >
                {tmpl.title}
              </Button>
            ))}
          </div>
        </>
      )}
    </section>
  );
}
