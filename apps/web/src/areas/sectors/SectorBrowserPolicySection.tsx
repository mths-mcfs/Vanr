import { useApiMutation } from "@vanr/client/react";
import type {
  BrowserLevel,
  BrowserProfile,
  BrowserProfileStatus,
  Sector,
  SectorBrowserPolicy,
  SiteAccess,
  SiteRule,
} from "@vanr/contract";
import { BROWSER_LEVELS, SITE_PATTERN, SITES_MAX, sensitiveCategory } from "@vanr/core/browser-policy";
import {
  Button,
  Callout,
  Field,
  Group,
  GroupActions,
  Input,
  Radio,
  RadioGroup,
  Select,
  SelectItem,
  useToast,
} from "@vanr/ui";
import { Trash2 } from "lucide-react";
import { type FormEvent, useRef, useState } from "react";
import type { Locale } from "../../i18n/locales.ts";
import { useLocale } from "../../i18n/react.tsx";
import { sectorChanged } from "./access.ts";
import { isArchived } from "./shared.ts";

export interface SectorBrowserPolicySectionProps {
  workspaceId: string;
  sector: Pick<Sector, "id" | "status" | "archivedAt" | "policy">;
  canEdit: boolean;
  profiles?: readonly BrowserProfile[];
  headedAvailable?: boolean;
  onSave?: (policy: SectorBrowserPolicy) => Promise<void> | void;
}

interface CopyCatalog {
  title: string;
  intro: string;
  archivedNote: string;
  readOnlyNote: string;
  levelLabel: string;
  levels: Record<BrowserLevel, { label: string; hint: string }>;
  sitesLabel: string;
  noSites: string;
  access: Record<SiteAccess, string>;
  removeSite: (site: string) => string;
  siteField: string;
  siteHint: string;
  siteInvalid: string;
  siteAccess: string;
  addSite: string;
  tooManySites: (max: number) => string;
  sensitiveWarning: string;
  headedUnavailableTitle: string;
  headedUnavailableBody: string;
  profilesTitle: string;
  noProfiles: string;
  noPortalDomains: string;
  profileStatus: Record<BrowserProfileStatus, string>;
  profileMode: { headed: string; headless: string };
  save: string;
  saved: string;
  saveFailed: string;
}

const COPY: Record<Locale, CopyCatalog> = {
  en: {
    title: "Browser policy",
    intro:
      "Choose where this sector's processes can read and act in the browser. Without a saved policy, sites outside the list stay blocked.",
    archivedNote: "This sector is archived. Its browser policy is read only.",
    readOnlyNote: "Only a workspace admin can change this policy.",
    levelLabel: "Outside the list",
    levels: {
      strict: { label: "Strict", hint: "Sites outside the list are blocked." },
      balanced: { label: "Balanced", hint: "Sites outside the list are read only." },
      free: { label: "Free", hint: "Processes can read and act on any site outside the list." },
    },
    sitesLabel: "Allowed sites",
    noSites: "No sites on the list.",
    access: {
      read: "Read",
      write: "Read and act",
    },
    removeSite: (site) => `Remove ${site}`,
    siteField: "Site",
    siteHint: "Enter a domain. Add *. in front to include subdomains.",
    siteInvalid: "Enter a valid domain, with or without *. in front.",
    siteAccess: "Allowed on this site",
    addSite: "Add site",
    tooManySites: (max) => `You can add up to ${max} sites.`,
    sensitiveWarning:
      "This site handles sensitive data such as banking, email, health or identity. Processes always ask a person to take over.",
    headedUnavailableTitle: "Visible browser windows are unavailable",
    headedUnavailableBody:
      "The connected runner has no display. Profiles that require a visible window cannot open until a runner with a display connects.",
    profilesTitle: "Dedicated browser profiles",
    noProfiles: "No dedicated browser profiles configured for this sector.",
    noPortalDomains: "No portal domains",
    profileStatus: {
      active: "Active",
      disabled: "Disabled",
      archived: "Archived",
    },
    profileMode: {
      headed: "Visible window",
      headless: "No window",
    },
    save: "Save browser policy",
    saved: "Browser policy saved",
    saveFailed: "Could not save browser policy",
  },
  "pt-BR": {
    title: "Política do navegador",
    intro:
      "Escolha onde os processos deste setor podem ler e agir no navegador. Sem política salva, sites fora da lista ficam bloqueados.",
    archivedNote: "Este setor está arquivado. A política do navegador é somente leitura.",
    readOnlyNote: "Apenas admins do workspace podem alterar esta política.",
    levelLabel: "Fora da lista",
    levels: {
      strict: { label: "Restrito", hint: "Sites fora da lista ficam bloqueados." },
      balanced: { label: "Equilibrado", hint: "Sites fora da lista ficam só para leitura." },
      free: { label: "Livre", hint: "Processos podem ler e agir em qualquer site fora da lista." },
    },
    sitesLabel: "Sites permitidos",
    noSites: "Nenhum site na lista.",
    access: {
      read: "Ler",
      write: "Ler e agir",
    },
    removeSite: (site) => `Remover ${site}`,
    siteField: "Site",
    siteHint: "Informe um domínio. Use *. na frente para incluir subdomínios.",
    siteInvalid: "Informe um domínio válido, com ou sem *. na frente.",
    siteAccess: "Permissão no site",
    addSite: "Adicionar site",
    tooManySites: (max) => `Você pode adicionar até ${max} sites.`,
    sensitiveWarning:
      "Este site trata dados sensíveis como banco, e-mail, saúde ou identidade. Processos sempre pedem que uma pessoa assuma.",
    headedUnavailableTitle: "Janelas visíveis do navegador indisponíveis",
    headedUnavailableBody:
      "O runner conectado não tem tela disponível. Perfis que exigem janela visível não abrem até conectar um runner com tela.",
    profilesTitle: "Perfis de navegador dedicados",
    noProfiles: "Nenhum perfil de navegador dedicado configurado para este setor.",
    noPortalDomains: "Sem domínios de portal",
    profileStatus: {
      active: "Ativo",
      disabled: "Desativado",
      archived: "Arquivado",
    },
    profileMode: {
      headed: "Janela visível",
      headless: "Sem janela",
    },
    save: "Salvar política do navegador",
    saved: "Política do navegador salva",
    saveFailed: "Não foi possível salvar a política do navegador",
  },
};

function useSafeLocale(): Locale {
  try {
    // biome-ignore lint/correctness/useHookAtTopLevel: useContext runs unconditionally before provider absence throws
    return useLocale().locale;
  } catch {
    return "en";
  }
}

function useSafeToast(): { push: (toast: { tone: "success"; title: string }) => void } | null {
  try {
    // biome-ignore lint/correctness/useHookAtTopLevel: useContext runs unconditionally before provider absence throws
    return useToast();
  } catch {
    return null;
  }
}

function normalizeSite(typed: string): string | undefined {
  const site = typed.trim().toLowerCase();
  return SITE_PATTERN.test(site) ? site : undefined;
}

function resolveBrowserPolicy(browser: SectorBrowserPolicy | undefined): SectorBrowserPolicy {
  if (browser === undefined) return { level: "strict", sites: [] };
  return {
    level: browser.level,
    sites: browser.sites.map((rule) => ({ pattern: rule.pattern, access: rule.access })),
  };
}

function policyKey(policy: SectorBrowserPolicy): string {
  return JSON.stringify({ level: policy.level, sites: policy.sites });
}

function formatSaveError(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim() !== "") return error.message;
  return fallback;
}

export function SectorBrowserPolicySection(props: SectorBrowserPolicySectionProps) {
  if (props.onSave !== undefined) {
    return <SectorBrowserPolicyForm {...props} persist={props.onSave} />;
  }
  return <SectorBrowserPolicyWithApi {...props} />;
}

function SectorBrowserPolicyWithApi(props: SectorBrowserPolicySectionProps) {
  const update = useApiMutation("updateSector", {
    invalidates: () => sectorChanged(props.workspaceId, props.sector.id),
  });
  const persist = async (next: SectorBrowserPolicy) => {
    await update.mutateAsync({
      workspaceId: props.workspaceId,
      sectorId: props.sector.id,
      body: { policy: { ...props.sector.policy, browser: next } },
    });
  };
  return <SectorBrowserPolicyForm {...props} persist={persist} />;
}

function SectorBrowserPolicyForm({
  sector,
  canEdit,
  profiles,
  headedAvailable,
  persist,
}: SectorBrowserPolicySectionProps & {
  persist: (policy: SectorBrowserPolicy) => Promise<void> | void;
}) {
  const locale = useSafeLocale();
  const toast = useSafeToast();
  const copy = COPY[locale];
  const archived = isArchived(sector);
  const propPolicy = resolveBrowserPolicy(sector.policy.browser);
  const propSignature = `${sector.id}:${policyKey(propPolicy)}`;

  const [syncedSignature, setSyncedSignature] = useState(propSignature);
  const [syncedSectorId, setSyncedSectorId] = useState(sector.id);
  const [baseline, setBaseline] = useState<SectorBrowserPolicy>(propPolicy);
  const [level, setLevel] = useState<BrowserLevel>(propPolicy.level);
  const [sites, setSites] = useState<SiteRule[]>(propPolicy.sites);
  const [typed, setTyped] = useState("");
  const [access, setAccess] = useState<SiteAccess>("read");
  const [pending, setPending] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const latestSignatureRef = useRef(propSignature);
  latestSignatureRef.current = propSignature;
  const latestSectorIdRef = useRef(sector.id);
  latestSectorIdRef.current = sector.id;
  const submitCounterRef = useRef(0);
  const inFlightIdRef = useRef<number | null>(null);

  if (syncedSignature !== propSignature) {
    setSyncedSignature(propSignature);
    setBaseline(propPolicy);
    setLevel(propPolicy.level);
    setSites(propPolicy.sites);
    setTyped("");
    setAccess("read");
    setSaveError(null);
    if (syncedSectorId !== sector.id) {
      setSyncedSectorId(sector.id);
      inFlightIdRef.current = null;
      setPending(false);
    }
  }

  const canModify = canEdit && !archived;
  const editable = canModify && !pending;
  const normalizedSite = normalizeSite(typed);
  const alreadyListed = normalizedSite !== undefined && sites.some((each) => each.pattern === normalizedSite);
  const atLimit = sites.length >= SITES_MAX && !alreadyListed;
  const tooMany = sites.length > SITES_MAX;
  const currentPolicy: SectorBrowserPolicy = { level, sites };
  const dirty = policyKey(currentPolicy) !== policyKey(baseline);
  const ready = editable && dirty && !tooMany;
  const typedSensitive =
    normalizedSite === undefined ? null : sensitiveCategory(normalizedSite.replace(/^\*\./, ""));
  const hasSensitiveSite =
    typedSensitive !== null ||
    sites.some((each) => sensitiveCategory(each.pattern.replace(/^\*\./, "")) !== null);

  const addSite = () => {
    if (!editable || normalizedSite === undefined || atLimit) return;
    setSites((prev) => [
      ...prev.filter((each) => each.pattern !== normalizedSite),
      { pattern: normalizedSite, access },
    ]);
    setTyped("");
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (!ready || inFlightIdRef.current !== null) return;
    const submitId = submitCounterRef.current + 1;
    submitCounterRef.current = submitId;
    inFlightIdRef.current = submitId;
    const submitSignature = propSignature;
    const submitSectorId = sector.id;
    setPending(true);
    setSaveError(null);
    const next: SectorBrowserPolicy = {
      level,
      sites: sites.map((rule) => ({ pattern: rule.pattern, access: rule.access })),
    };
    try {
      await persist(next);
      if (latestSignatureRef.current === submitSignature) {
        setBaseline(next);
      }
      if (latestSectorIdRef.current === submitSectorId) {
        toast?.push({ tone: "success", title: copy.saved });
      }
    } catch (error) {
      if (latestSignatureRef.current === submitSignature) {
        setSaveError(formatSaveError(error, copy.saveFailed));
      }
    } finally {
      if (inFlightIdRef.current === submitId) {
        inFlightIdRef.current = null;
        setPending(false);
      }
    }
  };

  return (
    <form aria-label={copy.title} onSubmit={(event) => void handleSubmit(event)}>
      <Group label={copy.title}>
        <div className="sector-fields">
          <p className="sector-fields__note">{copy.intro}</p>
          {archived ? (
            <p className="sector-fields__note">{copy.archivedNote}</p>
          ) : !canEdit ? (
            <p className="sector-fields__note">{copy.readOnlyNote}</p>
          ) : null}

          <RadioGroup
            value={level}
            disabled={!editable}
            aria-label={copy.levelLabel}
            onValueChange={(next) => setLevel(BROWSER_LEVELS.find((each) => each === next) ?? level)}
          >
            {BROWSER_LEVELS.map((each) => (
              <Radio key={each} value={each} label={copy.levels[each].label} hint={copy.levels[each].hint} />
            ))}
          </RadioGroup>

          {sites.length === 0 ? (
            <p className="sector-fields__note">{copy.noSites}</p>
          ) : (
            <ul className="agent-plain" aria-label={copy.sitesLabel}>
              {sites.map((rule) => (
                <li key={rule.pattern} className="access-rule">
                  <code>{rule.pattern}</code>
                  <span className="sector-fields__note">{copy.access[rule.access]}</span>
                  {editable && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      icon={<Trash2 size={16} />}
                      aria-label={copy.removeSite(rule.pattern)}
                      onClick={() => setSites((prev) => prev.filter((each) => each.pattern !== rule.pattern))}
                    />
                  )}
                </li>
              ))}
            </ul>
          )}

          {(tooMany || (atLimit && normalizedSite !== undefined)) && (
            <p className="agent-error" role="alert">
              {copy.tooManySites(SITES_MAX)}
            </p>
          )}

          {canModify && (
            <div className="access-add">
              <Field
                label={copy.siteField}
                hint={copy.siteHint}
                error={typed.trim() !== "" && normalizedSite === undefined ? copy.siteInvalid : undefined}
              >
                <Input
                  value={typed}
                  disabled={!editable}
                  spellCheck={false}
                  onChange={(event) => setTyped(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      addSite();
                    }
                  }}
                />
              </Field>
              <Field label={copy.siteAccess}>
                <Select
                  value={access}
                  disabled={!editable}
                  onValueChange={(next) => setAccess(next === "write" ? "write" : "read")}
                >
                  <SelectItem value="read">{copy.access.read}</SelectItem>
                  <SelectItem value="write">{copy.access.write}</SelectItem>
                </Select>
              </Field>
              <Button
                type="button"
                variant="quiet"
                disabled={!editable || normalizedSite === undefined || atLimit}
                onClick={addSite}
              >
                {copy.addSite}
              </Button>
            </div>
          )}

          {hasSensitiveSite && <Callout tone="warning">{copy.sensitiveWarning}</Callout>}

          {headedAvailable === false && (
            <Callout tone="warning" title={copy.headedUnavailableTitle}>
              {copy.headedUnavailableBody}
            </Callout>
          )}

          {profiles !== undefined && (
            <div className="sector-form">
              <p className="sector-fields__note">{copy.profilesTitle}</p>
              {profiles.length === 0 ? (
                <p className="sector-fields__note">{copy.noProfiles}</p>
              ) : (
                <ul className="agent-plain" aria-label={copy.profilesTitle}>
                  {profiles.map((profile) => (
                    <li key={profile.id} className="access-rule">
                      <span>{profile.label}</span>
                      <span className="sector-fields__note">
                        {profile.portalDomains.length > 0
                          ? profile.portalDomains.join(", ")
                          : copy.noPortalDomains}
                      </span>
                      <span className="sector-fields__note">{copy.profileStatus[profile.status]}</span>
                      <span className="sector-fields__note">
                        {profile.headed ? copy.profileMode.headed : copy.profileMode.headless}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}

          {saveError !== null && <Callout tone="danger">{saveError}</Callout>}
        </div>

        {canModify && (
          <GroupActions>
            <Button variant="primary" type="submit" disabled={!ready} loading={pending}>
              {copy.save}
            </Button>
          </GroupActions>
        )}
      </Group>
    </form>
  );
}
