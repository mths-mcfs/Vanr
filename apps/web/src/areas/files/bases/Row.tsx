// One row: an identity (its title, which edits in place, and the base it belongs to), its properties as
// key-value rows that edit in place, its page of text, and who made and changed it. The side panel over
// the base and the full page share this editor; on the full page the base's name leads back to it.
// The title saves on leaving it or on Enter; the text saves when asked, and only once it changed.
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type { Base, BaseTable } from "@vanr/contract";
import {
  Button,
  ConfirmDialog,
  Drawer,
  DrawerContent,
  Group,
  GroupActions,
  Icon,
  IdentityRow,
  MenuItem,
  Row,
  Screen,
  Tile,
} from "@vanr/ui";
import { Maximize2, Table2, Trash2 } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { AppLink, useGo, useRouteParams } from "../../../app/navigation.tsx";
import { ScreenError, ScreenLoading, useDocumentTitle } from "../../../app/screens.tsx";
import { useLocale, useMessages } from "../../../i18n/react.tsx";
import { useActorName, useRelativeTime } from "../shared.tsx";
import { MoreMenu, ScreenBar } from "./bar.tsx";
import { CellEditor, TEXT_MAX } from "./cells.tsx";
import { useSaveRow } from "./data.ts";
import type { CellContext } from "./model.ts";

const BODY_MAX = 500_000;

function RowEditor({
  workspaceId,
  base,
  table,
  rowId,
  onDeleted,
  full,
  lead,
  aside,
  confirming,
  setConfirming,
}: {
  workspaceId: string;
  base: Base;
  table: BaseTable;
  rowId: string;
  onDeleted: () => void;
  full: boolean;
  /** The identity's sentence: the base the row belongs to. */
  lead: ReactNode;
  /** The identity's trailing: the way to the full page, in the panel. */
  aside?: ReactNode;
  /** Whether the person is confirming the row's deletion, asked from outside on the full page. */
  confirming: boolean;
  setConfirming: (confirming: boolean) => void;
}) {
  const t = useMessages("files");
  const common = useMessages("common");
  const { locale } = useLocale();
  const names = useActorName(workspaceId);
  const when = useRelativeTime();
  const row = useApiQuery("getBaseRow", { workspaceId, baseId: base.id, rowId });
  const save = useSaveRow(workspaceId, base.id);
  const [title, setTitle] = useState(() => {
    const value = row.data?.props[table.titlePropId];
    return typeof value === "string" ? value : "";
  });
  const [body, setBody] = useState(() => row.data?.body ?? "");
  const saved = row.data;
  const savedTitle =
    typeof saved?.props[table.titlePropId] === "string" ? String(saved.props[table.titlePropId]) : "";
  // A change made elsewhere shows here, unless the person typed in the field since they last sent
  // it: then what they typed stays, even if it happens to match an older text.
  const titleTyped = useRef(false);
  const bodyTyped = useRef(false);
  useEffect(() => {
    if (!titleTyped.current) setTitle(savedTitle);
  }, [savedTitle]);
  useEffect(() => {
    if (!bodyTyped.current) setBody(saved?.body ?? "");
  }, [saved?.body]);
  const files = useApiQuery("listFiles", { workspaceId });
  const remove = useApiMutation("deleteBaseRow", {
    invalidates: () => [{ method: "createBaseTableQuery", args: { workspaceId, tableId: table.id } }],
    onSuccess: onDeleted,
  });

  if (row.isPending) return <ScreenLoading />;
  if (row.isError || saved === undefined) {
    return (
      <ScreenError
        title={t("row.failed")}
        error={row.error}
        onRetry={() => void row.refetch()}
        namespace="files"
      />
    );
  }
  const fileTitles = new Map((files.data ?? []).map((file) => [file.id, file.title]));
  const context: CellContext = {
    names,
    locale,
    linked: saved.linked ?? {},
    files: (id) => fileTitles.get(id) ?? id,
  };
  const commit = async (patch: Parameters<typeof save>[1]) => {
    await save(saved, patch);
    await row.refetch();
  };
  return (
    <div className="bases__row">
      <Group>
        <IdentityRow
          tile={<Tile tone="ink" icon={Table2} />}
          nameAs="p"
          name={
            <input
              className="bases__row-title"
              aria-label={t("row.title")}
              placeholder={t("row.untitled")}
              value={title}
              maxLength={TEXT_MAX}
              onChange={(event) => {
                titleTyped.current = true;
                setTitle(event.target.value);
              }}
              onBlur={() => {
                titleTyped.current = false;
                if (title !== savedTitle) void commit({ props: { [table.titlePropId]: title } });
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter") event.currentTarget.blur();
              }}
            />
          }
          description={lead}
          trailing={aside}
        />
        {table.defs
          .filter((def) => def.id !== table.titlePropId)
          .map((def) => (
            <Row
              key={def.id}
              kind="property"
              className="bases__field"
              title={def.name}
              value={
                <CellEditor
                  workspaceId={workspaceId}
                  def={def}
                  row={saved}
                  context={context}
                  rowTitle={savedTitle}
                  relationTargets={base.relationTargets}
                  onSave={(value) => void commit({ props: { [def.id]: value } })}
                />
              }
            />
          ))}
      </Group>
      <Group label={t("row.body")}>
        <textarea
          className="bases__body"
          aria-label={t("row.body")}
          placeholder={t("row.bodyPlaceholder")}
          rows={full ? 14 : 8}
          value={body}
          maxLength={BODY_MAX}
          onChange={(event) => {
            bodyTyped.current = true;
            setBody(event.target.value);
          }}
        />
        <GroupActions>
          <Button
            variant="primary"
            disabled={body === saved.body}
            onClick={() => {
              bodyTyped.current = false;
              void commit({ body });
            }}
          >
            {t("row.saveBody")}
          </Button>
        </GroupActions>
      </Group>
      <p className="bases__note bases__row-foot">
        <span>
          {t("row.made", { name: names(saved.createdBy), when: when(saved.createdAt) })}{" "}
          {t("row.changed", { name: names(saved.editedBy), when: when(saved.editedAt) })}
        </span>
        {!full && (
          <Button size="sm" variant="quiet" className="bases__danger" onClick={() => setConfirming(true)}>
            {t("row.delete")}
          </Button>
        )}
      </p>
      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title={t("row.deleteTitle")}
        description={t("row.deleteBody")}
        confirmLabel={t("row.delete")}
        cancelLabel={common("action.cancel")}
        tone="danger"
        confirming={remove.isPending}
        onConfirm={() => remove.mutate({ workspaceId, baseId: base.id, rowId })}
      />
    </div>
  );
}

/** The row in a side panel over the base. */
export function RowPanel({
  workspaceId,
  base,
  table,
  rowId,
  onClose,
}: {
  workspaceId: string;
  base: Base;
  table: BaseTable;
  rowId: string;
  onClose: () => void;
}) {
  const t = useMessages("files");
  const common = useMessages("common");
  const [confirming, setConfirming] = useState(false);
  return (
    <Drawer open onOpenChange={(open) => !open && onClose()}>
      <DrawerContent
        side="right"
        variant="floating"
        title={t("row.panel")}
        className="bases__drawer bases__panel"
      >
        <div className="bases__drawer-head">
          <AppLink
            className="bases__drawer-link"
            route="baseRow"
            params={{ workspaceId, baseId: base.id, rowId }}
          >
            <Icon icon={Maximize2} size="sm" /> {t("row.fullPage")}
          </AppLink>
          <Button size="sm" variant="quiet" onClick={onClose}>
            {common("action.close")}
          </Button>
        </div>
        <RowEditor
          // Another row is another draft: nothing typed for one goes to the next.
          key={rowId}
          workspaceId={workspaceId}
          base={base}
          table={table}
          rowId={rowId}
          onDeleted={onClose}
          full={false}
          lead={base.title}
          confirming={confirming}
          setConfirming={setConfirming}
        />
      </DrawerContent>
    </Drawer>
  );
}

/** The row on a page of its own; the base's name leads back to it. */
export function RowScreen() {
  const t = useMessages("files");
  const { workspaceId, baseId, rowId } = useRouteParams("baseRow");
  const go = useGo();
  const base = useApiQuery("getBase", { workspaceId, baseId });
  const row = useApiQuery("getBaseRow", { workspaceId, baseId, rowId });
  const [confirming, setConfirming] = useState(false);
  useDocumentTitle(base.data?.title ?? t("bases.title"));
  if (base.isPending) {
    return (
      <>
        <h1 className="vr-visually-hidden">{t("row.panel")}</h1>
        <ScreenLoading />
      </>
    );
  }
  if (base.isError) {
    return (
      <>
        <h1 className="vr-visually-hidden">{t("row.panel")}</h1>
        <ScreenError
          title={t("base.failed")}
          error={base.error}
          onRetry={() => void base.refetch()}
          namespace="files"
        />
      </>
    );
  }
  const table = base.data.tables.find((each) => each.id === row.data?.tableId) ?? base.data.tables[0];
  return (
    <Screen width="narrow" className="bases">
      <h1 className="vr-visually-hidden">{t("row.panel")}</h1>
      <ScreenBar>
        <MoreMenu>
          <MenuItem tone="danger" icon={<Icon icon={Trash2} />} onSelect={() => setConfirming(true)}>
            {t("row.delete")}
          </MenuItem>
        </MoreMenu>
      </ScreenBar>
      {table === undefined ? (
        <p className="bases__note">{t("base.noTable")}</p>
      ) : (
        <RowEditor
          key={rowId}
          workspaceId={workspaceId}
          base={base.data}
          table={table}
          rowId={rowId}
          full
          lead={
            <AppLink
              className="bases__back"
              route="base"
              params={{ workspaceId, baseId }}
              aria-label={t("row.back", { base: base.data.title })}
            >
              {base.data.title}
            </AppLink>
          }
          confirming={confirming}
          setConfirming={setConfirming}
          onDeleted={() => void go("base", { workspaceId, baseId })}
        />
      )}
    </Screen>
  );
}
