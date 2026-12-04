// `?`: accessible modal listing the workspace's keyboard shortcuts and navigation chords.
import { Dialog, DialogContent } from "@vanr/ui";
import { Fragment } from "react";
import { useMessages } from "../i18n/react.tsx";
import { FRAME_SHORTCUTS, type ShortcutGroup } from "./hotkeys.ts";
import { Shortcut } from "./Shortcut.tsx";

const GROUPS: readonly ShortcutGroup[] = ["general", "navigation"];

type ShortcutsDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  focusOpener: () => void;
};

export function ShortcutsDialog({ open, onOpenChange, focusOpener }: ShortcutsDialogProps) {
  const t = useMessages("shell");
  const common = useMessages("common");

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="shortcuts"
        size="md"
        title={t("shortcuts.title")}
        description={t("shortcuts.description")}
        closeLabel={common("action.close")}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          focusOpener();
        }}
      >
        <div className="shortcuts__groups">
          {GROUPS.map((group) => {
            const entries = FRAME_SHORTCUTS.filter((item) => item.group === group);
            const headingId = `shortcuts-group-${group}`;
            return (
              <section key={group} className="shortcuts__group" aria-labelledby={headingId}>
                <h3 className="shortcuts__heading" id={headingId}>
                  {t(`shortcuts.group.${group}`)}
                </h3>
                <dl className="shortcuts__list">
                  {entries.map((entry) => (
                    <div key={entry.id} className="shortcuts__row">
                      <dt className="shortcuts__label">{t(entry.labelKey)}</dt>
                      <dd className="shortcuts__keys">
                        {entry.hotkeys.map((hotkey, index) => (
                          // biome-ignore lint/suspicious/noArrayIndexKey: alternative bindings are static and ordered.
                          <Fragment key={index}>
                            {index > 0 && <span className="shortcut__then">{t("shortcuts.or")}</span>}
                            <Shortcut hotkey={hotkey} thenLabel={t("shortcuts.then")} />
                          </Fragment>
                        ))}
                      </dd>
                    </div>
                  ))}
                </dl>
              </section>
            );
          })}
        </div>
      </DialogContent>
    </Dialog>
  );
}
