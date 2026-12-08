// How the page stands as the workspace's knowledge: whose it is (the whole workspace or one sector), what kind
// of page it is (a document, a policy Business CI checks actions against, an FAQ for customer channels) and its
// status. A draft or an archived page becomes official only through the promotion's check (Promotion.tsx),
// which only who governs the page's official pages runs: an admin, or the lead of the page's sector. Scope,
// kind, archiving and going back to draft are fields of the page, written like its other properties, by the
// server's rules: a draft's fields are its writers', anything else (archiving, an official or archived page) the
// governor's, and a page goes into or out of a sector only by someone in it. Archiving, and any change to an
// official page, is confirmed first: Business CI and the customer FAQ read official pages.
import { useQueries } from "@tanstack/react-query";
import { queryKey, useApiQuery, useVanrClient } from "@vanr/client/react";
import {
  can,
  type Role,
  type Sector,
  type SectorMemberRole,
  type WikiDocKind,
  type WikiDocStatus,
  type WikiPage,
} from "@vanr/contract";
import { Button, ConfirmDialog, Field, Icon, SECTOR_TONES, SectorBadge, Select, SelectItem } from "@vanr/ui";
import { Archive, BadgeCheck, FilePen, Undo2 } from "lucide-react";
import { useState } from "react";
import { useMessages } from "../../../i18n/react.tsx";
import type { MetaWrite } from "./Props.tsx";

export const DOC_KINDS = ["doc", "policy", "faq_external"] as const satisfies readonly WikiDocKind[];
/** The scope select's "whole workspace" value: never a sector id. */
const GLOBAL = "global";

export const docKindOf = (page: Pick<WikiPage, "docKind">): WikiDocKind => page.docKind ?? "doc";
export const docStatusOf = (page: Pick<WikiPage, "docStatus">): WikiDocStatus => page.docStatus ?? "draft";

/**
 * Whether a write leaves the server keeping only the page's published text: archiving it, or changing the kind or
 * scope of a page that isn't a draft (an official or archived policy drops other people's unpublished text). Such a
 * write waits until the shared draft is published or discarded.
 */
export const waitsForDraft = (page: Pick<WikiPage, "docStatus">, write: MetaWrite) =>
  write.docStatus === "archived" ||
  (docStatusOf(page) !== "draft" && (write.docKind !== undefined || write.sectorId !== undefined));

/** A change waiting for its confirmation, and where the page stood when it was asked. */
type Confirming = {
  write: MetaWrite;
  version: number;
  status: WikiDocStatus;
  kind: WikiDocKind;
  sectorId: string | null;
};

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

/**
 * This person's role in each of the sectors, read from each sector's members (the server lists them only to
 * who is in it): a sector missing from the map is one they aren't in. Undefined until every read is done.
 */
export function useSectorRoles(
  workspaceId: string,
  sectorIds: readonly string[],
  userId: string | undefined,
  enabled: boolean,
): ReadonlyMap<string, SectorMemberRole> | undefined {
  const client = useVanrClient();
  const asked = enabled && userId !== undefined ? sectorIds : [];
  return useQueries({
    queries: asked.map((sectorId) => ({
      queryKey: queryKey(client, "listSectorMembers", { workspaceId, sectorId }),
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        client.call("listSectorMembers", { workspaceId, sectorId }, { signal }),
      retry: false,
    })),
    combine: (results) => {
      if (results.some((result) => result.isPending)) return undefined;
      const roles = new Map<string, SectorMemberRole>();
      results.forEach((result, index) => {
        const role = result.data?.find((member) => member.userId === userId)?.role;
        const sectorId = asked[index];
        if (role !== undefined && sectorId !== undefined) roles.set(sectorId, role);
      });
      return roles;
    },
  });
}

export function GovernanceBar({
  workspaceId,
  page,
  role,
  userId,
  editable,
  governs,
  unpublished,
  busy,
  onMeta,
  onPromote,
}: {
  workspaceId: string;
  page: WikiPage;
  role: Role;
  userId: string | undefined;
  /** The page's fields may be changed by this person now. */
  editable: boolean;
  /** This person may make the page official (and change an official or archived page). */
  governs: boolean;
  /**
   * The shared draft has changes not published yet. A status change writes a version over it, and once a policy
   * isn't a draft the server keeps only the published text: so it waits until the draft is published or discarded.
   */
  unpublished: boolean;
  busy: boolean;
  /** Writes the change over `parentVersion`, the version this person decided on. */
  onMeta: (write: MetaWrite, parentVersion: number) => Promise<unknown>;
  onPromote: () => void;
}) {
  const t = useMessages("wiki");
  const common = useMessages("common");
  const sectors = useApiQuery("listSectors", { workspaceId }, { retry: false });
  const kind = docKindOf(page);
  const status = docStatusOf(page);
  const sectorId = page.sectorId ?? null;
  const admin = can(role, "configure");
  const [confirming, setConfirming] = useState<Confirming | null>(null);
  // A page's sector stays listed even if this person doesn't read it among the sectors.
  const listed: Pick<Sector, "id" | "name">[] = sectors.data ?? [];
  const known = sectorId === null ? undefined : listed.find((sector) => sector.id === sectorId);
  // A draft's fields are its writers'; an official or archived page's, the governor's (the server's rule).
  const fieldsEditable = editable && (status === "draft" || governs);
  const roles = useSectorRoles(
    workspaceId,
    listed.map((sector) => sector.id),
    userId,
    fieldsEditable && !admin,
  );
  // Where this person may put the page: a sector they are in (leaving the current one takes being in it too),
  // and for a page that isn't a draft, one they govern as well.
  const mayPut = (id: string | null) =>
    admin ||
    (id === null
      ? status === "draft"
      : status === "draft"
        ? roles?.has(id) === true
        : roles?.get(id) === "lead");
  const scopeEditable = fieldsEditable && (sectorId === null || mayPut(sectorId));
  const options = [
    ...listed.filter((sector) => sector.id === sectorId || mayPut(sector.id)),
    ...(sectorId === null || known !== undefined
      ? []
      : [{ id: sectorId, name: t("governance.sectorHidden") }]),
  ];
  const sectorName = (id: string) => listed.find((sector) => sector.id === id)?.name;
  const official = status === "official";
  // The page changed while its confirmation was open (someone else's write): what was asked is no longer what
  // the page is, so it is never sent, and the person looks at the page again.
  const outdated =
    confirming !== null &&
    (confirming.version !== page.version ||
      confirming.status !== status ||
      confirming.kind !== kind ||
      confirming.sectorId !== sectorId);
  // Kind and scope of a page that isn't a draft wait for the shared draft, as archiving and promoting do.
  const held = unpublished && status !== "draft";
  /**
   * Archiving, and any change to an official page or to an archived page's fields, is confirmed first; the rest
   * is written at once. Either way over the version on screen when it was decided.
   */
  const write = (change: MetaWrite) => {
    const asked = official || change.docStatus === "archived" || (status === "archived" && !change.docStatus);
    setConfirming(asked ? { write: change, version: page.version, status, kind, sectorId } : null);
    if (!asked) void onMeta(change, page.version);
  };
  const confirmText = ({ write: change, status: was }: Confirming) =>
    change.docStatus === "archived"
      ? {
          title: t("governance.confirm.archiveTitle", { title: page.title }),
          body: t("governance.confirm.archiveBody"),
        }
      : change.docStatus === "draft"
        ? {
            title: t("governance.confirm.draftTitle", { title: page.title }),
            body: t("governance.confirm.draftBody"),
          }
        : {
            title: t(
              was === "archived"
                ? "governance.confirm.changeArchivedTitle"
                : "governance.confirm.changeTitle",
              {
                title: page.title,
              },
            ),
            body:
              change.docKind !== undefined
                ? t("governance.confirm.kindBody", { kind: t(`governance.kind.${change.docKind}`) })
                : t("governance.confirm.scopeBody", {
                    scope:
                      change.sectorId == null
                        ? t("governance.global")
                        : (sectorName(change.sectorId) ?? t("governance.sectorHidden")),
                  }),
          };
  const pending = confirming === null ? null : confirmText(confirming);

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
              disabled={busy || held || !scopeEditable}
              onValueChange={(value) => {
                const next = value === GLOBAL ? null : value;
                if (next !== sectorId) write({ sectorId: next });
              }}
            >
              {(sectorId === null || mayPut(null)) && (
                <SelectItem value={GLOBAL}>{t("governance.global")}</SelectItem>
              )}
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
              disabled={busy || held}
              onValueChange={(value) => {
                const next = DOC_KINDS.find((each) => each === value);
                if (next !== undefined && next !== kind) write({ docKind: next });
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
          <Button
            size="sm"
            variant="primary"
            icon={<Icon icon={BadgeCheck} />}
            disabled={unpublished}
            onClick={onPromote}
          >
            {t("governance.promote")}
          </Button>
        )}
        {governs && editable && status !== "draft" && (
          <Button
            size="sm"
            variant="ghost"
            icon={<Icon icon={Undo2} />}
            disabled={busy}
            onClick={() => write({ docStatus: "draft" })}
          >
            {t("governance.toDraft")}
          </Button>
        )}
        {governs && editable && status !== "archived" && (
          <Button
            size="sm"
            variant="ghost"
            icon={<Icon icon={Archive} />}
            disabled={busy || unpublished}
            onClick={() => write({ docStatus: "archived" })}
          >
            {t("governance.archive")}
          </Button>
        )}
      </span>
      {governs && editable && unpublished && (
        <p className="wiki-governance__note">{t("governance.publishFirst")}</p>
      )}
      {outdated && (
        <p className="wiki-governance__note" role="alert">
          {t("governance.changed")}
        </p>
      )}
      {status !== "official" && !governs && editable && (
        <p className="wiki-governance__note">
          {sectorId === null ? t("governance.onlyAdmins") : t("governance.onlyLeads")}
        </p>
      )}
      <ConfirmDialog
        open={confirming !== null && !outdated}
        onOpenChange={(open) => !open && setConfirming(null)}
        tone={confirming?.write.docStatus === undefined ? "default" : "danger"}
        title={pending?.title ?? ""}
        description={pending?.body ?? ""}
        confirmLabel={
          confirming?.write.docStatus === "archived"
            ? t("governance.archive")
            : confirming?.write.docStatus === "draft"
              ? t("governance.toDraft")
              : t("governance.confirm.change")
        }
        cancelLabel={common("action.cancel")}
        onConfirm={() => {
          if (confirming !== null && !outdated) void onMeta(confirming.write, confirming.version);
          setConfirming(null);
        }}
      />
    </section>
  );
}
