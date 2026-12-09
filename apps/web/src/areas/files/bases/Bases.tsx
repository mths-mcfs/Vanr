// The workspace's bases: one row each, with where it lives as the detail and how many rows it has. A new
// base starts from a name (the screen's one primary action), or from the "more" menu: a CSV or XLSX
// file, a table in Files, or a linked view of another base, whose rows it shares: an edit on either
// side shows on both.
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type { Base } from "@vanr/contract";
import {
  Button,
  Callout,
  Dialog,
  DialogContent,
  EmptyState,
  Field,
  Group,
  Icon,
  Input,
  MenuItem,
  Row,
  Screen,
} from "@vanr/ui";
import { FileSpreadsheet, Link2, Plus, Upload } from "lucide-react";
import { useId, useRef, useState } from "react";
import { AppLink, useGo, useRouteParams } from "../../../app/navigation.tsx";
import { ScreenError, ScreenLoading, useDocumentTitle, useErrorMessage } from "../../../app/screens.tsx";
import { useMessages } from "../../../i18n/react.tsx";
import { TITLE_MAX, useRelativeTime } from "../shared.tsx";
import { MoreMenu, ScreenBar } from "./bar.tsx";

type Making = "new" | "fromFile" | "linked" | null;

export function BasesScreen() {
  const t = useMessages("files");
  const { workspaceId } = useRouteParams("bases");
  const go = useGo();
  const when = useRelativeTime();
  const describe = useErrorMessage("files");
  const bases = useApiQuery("listBases", { workspaceId });
  const [making, setMaking] = useState<Making>(null);
  const picker = useRef<HTMLInputElement>(null);
  const xlsxPicker = useRef<HTMLInputElement>(null);
  useDocumentTitle(t("bases.title"));
  const opened = (base: Base) => void go("base", { workspaceId, baseId: base.id });
  const importCsv = useApiMutation("importBase", {
    invalidates: () => [{ method: "listBases", args: { workspaceId } }],
    onSuccess: opened,
  });
  const importXlsx = useApiMutation("importBaseXlsx", {
    invalidates: () => [{ method: "listBases", args: { workspaceId } }],
    onSuccess: opened,
  });

  const actions = (
    <ScreenBar>
      <Button variant="primary" icon={<Icon icon={Plus} />} onClick={() => setMaking("new")}>
        {t("bases.new")}
      </Button>
      <MoreMenu>
        <MenuItem icon={<Icon icon={Upload} />} onSelect={() => picker.current?.click()}>
          {t("bases.importCsv")}
        </MenuItem>
        <MenuItem icon={<Icon icon={Upload} />} onSelect={() => xlsxPicker.current?.click()}>
          {t("bases.importXlsx")}
        </MenuItem>
        <MenuItem icon={<Icon icon={FileSpreadsheet} />} onSelect={() => setMaking("fromFile")}>
          {t("bases.fromFile")}
        </MenuItem>
        <MenuItem icon={<Icon icon={Link2} />} onSelect={() => setMaking("linked")}>
          {t("bases.linked")}
        </MenuItem>
      </MoreMenu>
      <input
        ref={picker}
        type="file"
        accept=".csv,text/csv"
        hidden
        aria-label={t("bases.importCsv")}
        data-testid="bases-import"
        onChange={async (event) => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (file === undefined) return;
          importCsv.mutate({
            workspaceId,
            body: { title: file.name.replace(/\.csv$/i, "").slice(0, TITLE_MAX), csv: await file.text() },
          });
        }}
      />
      <input
        ref={xlsxPicker}
        type="file"
        accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        hidden
        aria-label={t("bases.importXlsx")}
        data-testid="bases-import-xlsx"
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (file === undefined) return;
          const baseTitle =
            file.name
              .replace(/\.xlsx$/i, "")
              .trim()
              .slice(0, TITLE_MAX) || file.name.slice(0, TITLE_MAX);
          importXlsx.mutate({
            workspaceId,
            query: { title: baseTitle },
            body: file,
          });
        }}
      />
    </ScreenBar>
  );

  let body: React.ReactNode;
  if (bases.isPending) body = <ScreenLoading />;
  else if (bases.isError) {
    body = (
      <ScreenError
        title={t("bases.failed")}
        error={bases.error}
        onRetry={() => void bases.refetch()}
        namespace="files"
      />
    );
  } else if (bases.data.length === 0) {
    body = (
      <EmptyState
        title={t("bases.empty.title")}
        description={t("bases.empty.body")}
        action={
          <Button variant="primary" onClick={() => setMaking("new")}>
            {t("bases.new")}
          </Button>
        }
      />
    );
  } else {
    body = (
      <Group aria-label={t("bases.list")}>
        {bases.data.map((base) => (
          <Row
            key={base.id}
            title={base.title}
            detail={
              base.page !== null
                ? t("bases.onPage", { page: base.page.title })
                : base.kind === "linked"
                  ? t("bases.isLinked")
                  : t("bases.changed", { when: when(base.updatedAt) })
            }
            value={base.kind === "linked" ? undefined : t("bases.rows", { count: base.rowCount })}
            // The link goes by the base's name; the detail and the count are read with the row.
            link={<AppLink route="base" params={{ workspaceId, baseId: base.id }} aria-label={base.title} />}
          />
        ))}
      </Group>
    );
  }

  return (
    <Screen className="bases">
      <h1 className="vr-visually-hidden">{t("bases.title")}</h1>
      {actions}
      {(importCsv.isError || importXlsx.isError) && (
        <Callout tone="danger" role="alert" title={t("bases.importFailed")}>
          {describe(importXlsx.error ?? importCsv.error)}
        </Callout>
      )}
      {body}
      {making === "new" && (
        <NewBase workspaceId={workspaceId} onClose={() => setMaking(null)} onDone={opened} />
      )}
      {making === "fromFile" && (
        <FromFile workspaceId={workspaceId} onClose={() => setMaking(null)} onDone={opened} />
      )}
      {making === "linked" && (
        <LinkedView workspaceId={workspaceId} onClose={() => setMaking(null)} onDone={opened} />
      )}
    </Screen>
  );
}

type Making2 = { workspaceId: string; onClose: () => void; onDone: (base: Base) => void };

function NewBase({ workspaceId, onClose, onDone }: Making2) {
  const t = useMessages("files");
  const common = useMessages("common");
  const describe = useErrorMessage("files");
  const [title, setTitle] = useState("");
  const create = useApiMutation("createBase", {
    invalidates: () => [{ method: "listBases", args: { workspaceId } }],
    onSuccess: onDone,
  });
  const formId = useId();
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        title={t("bases.new")}
        closeLabel={common("action.close")}
        footer={
          <>
            <Button variant="quiet" onClick={onClose}>
              {common("action.cancel")}
            </Button>
            <Button
              variant="primary"
              type="submit"
              form={formId}
              disabled={title.trim() === ""}
              loading={create.isPending}
            >
              {t("bases.create")}
            </Button>
          </>
        }
      >
        <form
          id={formId}
          className="files__stack"
          onSubmit={(event) => {
            event.preventDefault();
            if (title.trim() !== "") create.mutate({ workspaceId, body: { title: title.trim() } });
          }}
        >
          <Field label={t("bases.name")} required>
            <Input value={title} maxLength={TITLE_MAX} onChange={(event) => setTitle(event.target.value)} />
          </Field>
          {create.isError && (
            <Callout tone="danger" role="alert">
              {describe(create.error)}
            </Callout>
          )}
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** A base made from a table in Files (only the tables written in the app, not any uploaded CSV). */
function FromFile({ workspaceId, onClose, onDone }: Making2) {
  const t = useMessages("files");
  const common = useMessages("common");
  const describe = useErrorMessage("files");
  const tables = useApiQuery("listFiles", { workspaceId, query: { kind: "table" } });
  const convert = useApiMutation("createBaseFromFile", {
    invalidates: () => [{ method: "listBases", args: { workspaceId } }],
    onSuccess: onDone,
  });
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent title={t("bases.fromFile")} closeLabel={common("action.close")}>
        {tables.isPending ? (
          <ScreenLoading />
        ) : tables.isError ? (
          <ScreenError error={tables.error} onRetry={() => void tables.refetch()} namespace="files" />
        ) : tables.data.length === 0 ? (
          <p className="page__muted">{t("bases.noTables")}</p>
        ) : (
          <Group aria-label={t("bases.tables")}>
            {tables.data.map((file) => (
              <Row
                key={file.id}
                title={file.title}
                trailing={
                  <Button
                    size="sm"
                    variant="quiet"
                    loading={convert.isPending && convert.variables?.body.fileId === file.id}
                    aria-label={t("bases.useTable", { title: file.title })}
                    onClick={() => convert.mutate({ workspaceId, body: { fileId: file.id } })}
                  >
                    {t("bases.use")}
                  </Button>
                }
              />
            ))}
          </Group>
        )}
        {convert.isError && (
          <Callout tone="danger" role="alert">
            {describe(convert.error)}
          </Callout>
        )}
      </DialogContent>
    </Dialog>
  );
}

/** A linked view: a new base that shows the rows of another base's source. */
function LinkedView({ workspaceId, onClose, onDone }: Making2) {
  const t = useMessages("files");
  const common = useMessages("common");
  const describe = useErrorMessage("files");
  const bases = useApiQuery("listBases", { workspaceId });
  const sources = (bases.data ?? []).filter((each) => each.kind === "database" && each.tableId !== null);
  const [title, setTitle] = useState("");
  const [source, setSource] = useState("");
  const create = useApiMutation("createBase", {
    invalidates: () => [{ method: "listBases", args: { workspaceId } }],
    onSuccess: onDone,
  });
  const formId = useId();
  const sourceId = useId();
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        title={t("bases.linked")}
        description={t("bases.linkedLead")}
        closeLabel={common("action.close")}
        footer={
          <>
            <Button variant="quiet" onClick={onClose}>
              {common("action.cancel")}
            </Button>
            <Button
              variant="primary"
              type="submit"
              form={formId}
              disabled={title.trim() === "" || source === ""}
              loading={create.isPending}
            >
              {t("bases.create")}
            </Button>
          </>
        }
      >
        <form
          id={formId}
          className="files__stack"
          onSubmit={(event) => {
            event.preventDefault();
            create.mutate({ workspaceId, body: { title: title.trim(), linkedTableId: source } });
          }}
        >
          <Field label={t("bases.linkedSource")} controlId={sourceId} required>
            <select
              id={sourceId}
              className="bases__select bases__select--field"
              value={source}
              onChange={(event) => setSource(event.target.value)}
            >
              <option value="">{t("property.chooseBase")}</option>
              {sources.map((each) => (
                <option key={each.id} value={each.tableId ?? ""}>
                  {each.title}
                </option>
              ))}
            </select>
          </Field>
          <Field label={t("bases.name")} required>
            <Input value={title} maxLength={TITLE_MAX} onChange={(event) => setTitle(event.target.value)} />
          </Field>
          {create.isError && (
            <Callout tone="danger" role="alert">
              {describe(create.error)}
            </Callout>
          )}
        </form>
      </DialogContent>
    </Dialog>
  );
}
