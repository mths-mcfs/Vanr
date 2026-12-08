import * as UI from "@vanr/ui";
import { useMessages } from "../../i18n/react.tsx";
import {
  type DeskRuntimeForm,
  PERSONA_NAME_MAX,
  PERSONA_SIGNATURE_MAX,
  PERSONA_TONE_MAX,
} from "./deskRuntime.ts";

type Persona = DeskRuntimeForm["persona"];

/** How the channel signs and sounds to customers, whoever writes the reply. */
export function PersonaEditor({
  persona,
  onChange,
}: {
  persona: Persona;
  onChange: (next: Persona) => void;
}) {
  const t = useMessages("desk");
  const set = (patch: Partial<Persona>) => onChange({ ...persona, ...patch });
  const nameMissing = !persona.name.trim() && Boolean(persona.signature.trim() || persona.tone.trim());
  return (
    <section className="desk-grid" aria-label={t("deskRuntime.persona.section")}>
      <h3 className="desk-strong desk-section-title">{t("deskRuntime.persona.section")}</h3>
      <p className="desk-sm desk-muted">{t("deskRuntime.persona.lead")}</p>
      <UI.Field
        label={t("deskRuntime.persona.name")}
        hint={t("deskRuntime.persona.nameHint")}
        error={nameMissing ? t("deskRuntime.persona.nameRequired") : undefined}
      >
        <UI.Input
          value={persona.name}
          maxLength={PERSONA_NAME_MAX}
          placeholder={t("deskRuntime.persona.namePlaceholder")}
          onChange={(e) => set({ name: e.target.value })}
        />
      </UI.Field>
      <UI.Field label={t("deskRuntime.persona.signature")} hint={t("deskRuntime.persona.signatureHint")}>
        <UI.Textarea
          rows={2}
          value={persona.signature}
          maxLength={PERSONA_SIGNATURE_MAX}
          onChange={(e) => set({ signature: e.target.value })}
        />
      </UI.Field>
      <UI.Field label={t("deskRuntime.persona.tone")} hint={t("deskRuntime.persona.toneHint")}>
        <UI.Input
          value={persona.tone}
          maxLength={PERSONA_TONE_MAX}
          placeholder={t("deskRuntime.persona.tonePlaceholder")}
          onChange={(e) => set({ tone: e.target.value })}
        />
      </UI.Field>
    </section>
  );
}
