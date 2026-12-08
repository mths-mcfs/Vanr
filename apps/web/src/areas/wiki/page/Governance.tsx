// How the page stands as the workspace's knowledge: whose it is (the whole workspace or one sector), what kind
// of page it is (a document, a policy Business CI checks actions against, an FAQ for customer channels) and its
// status. A draft or an archived page becomes official only through the promotion's check (Promotion.tsx),
// which only who governs the page's official pages runs: an admin, or the lead of the page's sector. Scope,
// kind, archiving and going back to draft are fields of the page, written like its other properties.
import { useApiQuery } from "@vanr/client/react";
import {
  can,
  type Role,
  type Sector,
  type WikiDocKind,
  type WikiDocStatus,
  type WikiPage,
} from "@vanr/contract";
import { Button, Field, Icon, SECTOR_TONES, SectorBadge, Select, SelectItem } from "@vanr/ui";
import { Archive, BadgeCheck, FilePen, Undo2 } from "lucide-react";
import { useMessages } from "../../../i18n/react.tsx";
import type { MetaWrite } from "./Props.tsx";

export const DOC_KINDS = ["doc", "policy", "faq_external"] as const satisfies readonly WikiDocKind[];
/** The scope select's "whole workspace" value: never a sector id. */
const GLOBAL = "global";

export const docKindOf = (page: Pick<WikiPage, "docKind">): WikiDocKind => page.docKind ?? "doc";
export const docStatusOf = (page: Pick<WikiPage, "docStatus">): WikiDocStatus => page.docStatus ?? "draft";

/** A sector's badge tone, the same for the same sector everywhere on the screen. */
export function sectorTone(id: string) {
  let hash = 0;
  for (const char of id) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return SECTOR_TONES[hash % SECTOR_TONES.length] ?? "ink";
}

/**
 * Whether this person governs the page's official status, as the server decides it: an admin always; for a
 * sector's page, its lead too. Read from the sector's members only when that can change the answer.
 */
export function useGoverns(
  workspaceId: string,
  sectorId: string | null,
  role: Role,
  userId: string | undefined,
) {
  const admin = can(role, "configure");
  const members = useApiQuery(
    "listSectorMembers",
    { workspaceId, sectorId: sectorId ?? "" },
    { enabled: !admin && sectorId !== null && userId !== undefined, retry: false },
  );
  if (admin) return true;
  return members.data?.some((member) => member.userId === userId && member.role === "lead") === true;
}

export function GovernanceBar({
  workspaceId,
  page,
  editable,
  governs,
  busy,
  onMeta,
  onPromote,
}: {
  workspaceId: string;
  page: WikiPage;
  /** The page's fields may be changed by this person now. */
  editable: boolean;
  /** This person may make the page official (and change an official page's status). */
  governs: boolean;
  busy: boolean;
  onMeta: (write: MetaWrite) => Promise<unknown>;
  onPromote: () => void;
}) {
  const t = useMessages("wiki");
  const sectors = useApiQuery("listSectors", { workspaceId }, { retry: false });
  const kind = docKindOf(page);
  const status = docStatusOf(page);
  const sectorId = page.sectorId ?? null;
  // A page's sector stays listed even if this person doesn't read it among the sectors.
  const listed: Pick<Sector, "id" | "name">[] = sectors.data ?? [];
  const known = sectorId === null ? undefined : listed.find((sector) => sector.id === sectorId);
  const options =
    sectorId === null || known !== undefined
      ? listed
      : [...listed, { id: sectorId, name: t("governance.sectorHidden") }];
  // An official page is the governors' to change: the others read where it stands.
  const fieldsEditable = editable && (status !== "official" || governs);

  return (
    <section className="wiki-governance" aria-label={t("governance.label")} data-status={status}>
      <span className="wiki-governance__status" data-status={status} role="note">
        <Icon icon={status === "official" ? BadgeCheck : status === "archived" ? Archive : FilePen} />
        {t(`governance.status.${status}`)}
      </span>
      {fieldsEditable ? (
        <>
          <Field label={t("governance.scope")}>
            <Select
              value={sectorId ?? GLOBAL}
              disabled={busy}
              onValueChange={(value) => {
                const next = value === GLOBAL ? null : value;
                if (next !== sectorId) void onMeta({ sectorId: next });
              }}
            >
              <SelectItem value={GLOBAL}>{t("governance.global")}</SelectItem>
              {options.map((sector) => (
                <SelectItem key={sector.id} value={sector.id}>
                  {sector.name}
                </SelectItem>
              ))}
            </Select>
          </Field>
          <Field label={t("governance.kind")}>
            <Select
              value={kind}
              disabled={busy}
              onValueChange={(value) => {
                const next = DOC_KINDS.find((each) => each === value);
                if (next !== undefined && next !== kind) void onMeta({ docKind: next });
              }}
            >
              {DOC_KINDS.map((each) => (
                <SelectItem key={each} value={each}>
                  {t(`governance.kind.${each}`)}
                </SelectItem>
              ))}
            </Select>
          </Field>
        </>
      ) : (
        <span className="wiki-governance__facts">
          {sectorId === null ? (
            <span>{t("governance.global")}</span>
          ) : (
            <SectorBadge
              name={known?.name ?? t("governance.sectorHidden")}
              tone={sectorTone(sectorId)}
              aria-label={t("governance.sectorOf", { sector: known?.name ?? t("governance.sectorHidden") })}
            />
          )}
          <span>{t(`governance.kind.${kind}`)}</span>
        </span>
      )}
      <span className="wiki-governance__actions">
        {status !== "official" && governs && editable && (
          <Button size="sm" variant="primary" icon={<Icon icon={BadgeCheck} />} onClick={onPromote}>
            {t("governance.promote")}
          </Button>
        )}
        {fieldsEditable && status !== "draft" && (
          <Button
            size="sm"
            variant="ghost"
            icon={<Icon icon={Undo2} />}
            disabled={busy}
            onClick={() => void onMeta({ docStatus: "draft" })}
          >
            {t("governance.toDraft")}
          </Button>
        )}
        {fieldsEditable && status !== "archived" && (
          <Button
            size="sm"
            variant="ghost"
            icon={<Icon icon={Archive} />}
            disabled={busy}
            onClick={() => void onMeta({ docStatus: "archived" })}
          >
            {t("governance.archive")}
          </Button>
        )}
      </span>
      {status !== "official" && !governs && editable && (
        <p className="wiki-governance__note">
          {sectorId === null ? t("governance.onlyAdmins") : t("governance.onlyLeads")}
        </p>
      )}
    </section>
  );
}
