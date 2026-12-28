import { Button, Icon, Menu, MenuContent, MenuTrigger } from "@vanr/ui";
import { MoreHorizontal } from "lucide-react";
import type { ReactNode } from "react";
import { useMessages } from "../../../i18n/react.tsx";

export function ScreenBar({ start, children }: { start?: ReactNode; children: ReactNode }) {
  return (
    <div className="bases__bar">
      <div className="bases__bar-start">{start}</div>
      <div className="bases__bar-end">{children}</div>
    </div>
  );
}

export function MoreMenu({ children }: { children: ReactNode }) {
  const t = useMessages("files");
  return (
    <Menu>
      <MenuTrigger asChild>
        <Button variant="ghost" icon={<Icon icon={MoreHorizontal} />} aria-label={t("bar.more")} />
      </MenuTrigger>
      <MenuContent align="end" className="bases__menu">
        {children}
      </MenuContent>
    </Menu>
  );
}
