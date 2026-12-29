import type * as T from "@vanr/contract";
import * as UI from "@vanr/ui";
import type { ReactNode } from "react";
import { useMessages } from "../../i18n/react.tsx";

export function BridgeTextField({
  label,
  value,
  onChange,
  type,
  placeholder,
  hint,
  error,
  required,
  disabled,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  type?: string;
  placeholder?: string;
  hint?: string;
  error?: string;
  required?: boolean;
  disabled?: boolean;
}) {
  return (
    <UI.Field label={label} hint={hint} error={error} required={required} disabled={disabled}>
      <UI.Input
        type={type}
        autoComplete={type === "password" ? "off" : undefined}
        value={value}
        placeholder={placeholder}
        onChange={(e) => onChange(e.target.value)}
      />
    </UI.Field>
  );
}

export function BridgeNote({ tone, children }: { tone?: "warn" | "bad"; children: ReactNode }) {
  return (
    <p className="bridges-note" data-tone={tone}>
      {children}
    </p>
  );
}

export function parseSenderLines(raw: string): string[] {
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

export function AudienceFields({
  audienceMode,
  allowlist,
  blocklist,
  onAudienceModeChange,
  onAllowlistChange,
  onBlocklistChange,
}: {
  audienceMode: T.DeskAudienceMode;
  allowlist: string;
  blocklist: string;
  onAudienceModeChange: (mode: T.DeskAudienceMode) => void;
  onAllowlistChange: (value: string) => void;
  onBlocklistChange: (value: string) => void;
}) {
  const t = useMessages("desk");
  const isOpen = audienceMode === "open";
  return (
    <>
      <UI.Field
        label={t("bridges.dialog.audienceMode")}
        hint={t(isOpen ? "bridges.dialog.audienceOpenHint" : "bridges.dialog.audienceAllowlistHint")}
      >
        <div className="desk-seg" role="tablist" aria-label={t("bridges.dialog.audienceMode")}>
          <button
            type="button"
            role="tab"
            aria-selected={!isOpen}
            className="desk-seg__item"
            onClick={() => onAudienceModeChange("allowlist")}
          >
            {t("bridges.audience.allowlist")}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={isOpen}
            className="desk-seg__item"
            onClick={() => onAudienceModeChange("open")}
          >
            {t("bridges.audience.open")}
          </button>
        </div>
      </UI.Field>
      {isOpen && (
        <p className="bridges-field bridges-note" data-tone="warn">
          {t("bridges.dialog.audienceOpenWarning")}
        </p>
      )}
      <UI.Field
        label={t(isOpen ? "bridges.dialog.allowlistGroups" : "bridges.dialog.allowlist")}
        hint={t(isOpen ? "bridges.dialog.allowlistGroupsHint" : "bridges.dialog.allowlistHint")}
      >
        <UI.Textarea rows={3} value={allowlist} onChange={(e) => onAllowlistChange(e.target.value)} />
      </UI.Field>
      <UI.Field label={t("bridges.dialog.blocklist")} hint={t("bridges.dialog.blocklistHint")}>
        <UI.Textarea rows={2} value={blocklist} onChange={(e) => onBlocklistChange(e.target.value)} />
      </UI.Field>
    </>
  );
}
