// The customer's own Postgres databases, for the agent to read under the rules set on it: connected
// by a connection string or by its fields. The connection is encrypted by default (`require`); checking
// the server's certificate (`verify-full`) is a choice per connection, and no encryption at all only works
// where this server allows it. Vanr checks the connection when it is saved, says whether the login could
// change data (the agent still only reads) and suggests columns to hide. The password is never shown back.
import { isApiError, isStaleVersion } from "@vanr/client";
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type { DatabaseConnectInput, DatabaseConnection, DatabaseProvider } from "@vanr/contract";
import {
  Button,
  Callout,
  Checkbox,
  ConfirmDialog,
  Dialog,
  DialogContent,
  Field,
  Group,
  GroupActions,
  IdentityRow,
  Input,
  Radio,
  RadioGroup,
  Row,
  Select,
  SelectItem,
} from "@vanr/ui";
import { Database } from "lucide-react";
import { useEffect, useState } from "react";
import { useErrorMessage } from "../../../app/screens.tsx";
import { useMessages } from "../../../i18n/react.tsx";
import { useOutcome } from "../shared.tsx";
import {
  isLost,
  MarkTile,
  type Part,
  PartError,
  portOf,
  SECRET,
  useDraftBase,
  useForgetOnLoss,
  useForgetReadOnLoss,
  useLatch,
  useReturnFocus,
} from "./shared.tsx";

// The server's limits (routes/integrations.ts, dbInput and dbUpdateInput).
const LIMIT = { url: 2000, host: 253, name: 120, password: 500 } as const;
export const PROVIDERS = [
  "supabase",
  "neon",
  "railway",
  "rds",
  "render",
  "other",
] as const satisfies readonly DatabaseProvider[];
export const TLS = ["require", "verify-full", "disable"] as const;
type Tls = (typeof TLS)[number];
export const DB_ACTIONS = ["tables", "describe", "query"] as const;
type DbAction = (typeof DB_ACTIONS)[number];
/** How many suggested columns a row names before it only counts the rest. */
const SUGGESTED_SHOWN = 3;
const READS = ["listDatabases"] as const;

export function useDatabases(workspaceId: string, offersId: string): Part {
  const t = useMessages("control");
  const outcome = useOutcome();
  const latch = useLatch();
  const focus = useReturnFocus(offersId);
  const forget = useForgetOnLoss(workspaceId, READS);
  const list = useApiQuery("listDatabases", { workspaceId });
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const [removing, setRemoving] = useState<DatabaseConnection | null>(null);
  const remove = useApiMutation("deleteDatabase", {
    invalidates: () => [{ method: "listDatabases" as const, args: { workspaceId } }],
  });
  useForgetReadOnLoss(workspaceId, READS, list.error);
  // Something gone, or no longer the person's to see, closes its dialog; a passing failure keeps it.
  const lost = isLost(list.error);
  // A database that is gone, or no longer the person's to see, drops its dialog for good: a later
  // failure of another kind never opens it again on what was read before.
  useEffect(() => {
    if (lost) setEditing(null);
  }, [lost]);
  const open = lost ? undefined : list.data?.find((each) => each.id === editing);
  const edit = (connection: DatabaseConnection) => {
    focus.remember();
    setEditing(connection.id);
  };

  const overlays = (
    <>
      {adding && (
        <AddDatabase
          key={workspaceId}
          workspaceId={workspaceId}
          onClose={() => setAdding(false)}
          onCloseAutoFocus={focus.onCloseAutoFocus}
        />
      )}
      {open !== undefined && (
        <EditDatabase
          key={`${workspaceId}/${open.id}`}
          workspaceId={workspaceId}
          connection={open}
          onClose={() => setEditing(null)}
          onCloseAutoFocus={focus.onCloseAutoFocus}
        />
      )}
      <ConfirmDialog
        returnFocus={focus.back}
        open={removing !== null}
        onOpenChange={(next) => {
          if (!next && !remove.isPending) setRemoving(null);
        }}
        tone="danger"
        title={t("db.disconnectTitle", { name: removing?.label ?? "" })}
        description={t("db.disconnectBody")}
        confirmLabel={t("svc.disconnect")}
        cancelLabel={t("wire.keep")}
        confirming={remove.isPending}
        onConfirm={() => {
          const target = removing;
          if (target === null) return;
          latch(() =>
            remove.mutateAsync({ workspaceId, databaseId: target.id }).then(
              () => {
                setRemoving(null);
                outcome.done(t("db.disconnected", { name: target.label }));
              },
              (error: unknown) => {
                setRemoving(null);
                forget(error);
                outcome.failed(error);
              },
            ),
          );
        }}
      />
    </>
  );

  if (list.isPending) return { kind: "databases", pending: true, groups: null, offers: [], overlays };
  if (list.isError)
    return {
      kind: "databases",
      pending: false,
      groups: <PartError title={t("db.failed")} error={list.error} onRetry={() => void list.refetch()} />,
      offers: [],
      overlays,
    };

  const groups = list.data.map((each) => {
    const refused = each.status === "reauth_required";
    const allowed = DB_ACTIONS.filter((action) => !each.disabledActions.includes(action));
    const named = each.hiddenSuggestion.slice(0, SUGGESTED_SHOWN);
    const more = each.hiddenSuggestion.length - named.length;
    return (
      <Group key={each.id} role="group" aria-label={each.label}>
        <IdentityRow
          tile={<MarkTile icon={Database} />}
          name={each.label}
          nameAs="h3"
          description={t("db.where", {
            provider: t(`db.provider.${each.provider}`),
            user: each.username,
            host: each.host,
            database: each.database,
          })}
          value={t(`db.status.${each.status}`)}
          valueTone={refused ? "decision" : "muted"}
        />
        <Row
          kind="property"
          title={t("db.allowed")}
          value={
            allowed.length === DB_ACTIONS.length
              ? t("db.allAllowed")
              : allowed.length === 0
                ? t("db.noneAllowed")
                : allowed.map((action) => t(`db.action.${action}`)).join(", ")
          }
          trailing="chevron"
          onClick={() => edit(each)}
        />
        <Row
          kind="property"
          title={t("conn.password")}
          value={t(refused ? "conn.passwordRefused" : "conn.passwordSaved")}
          valueTone={refused ? "decision" : "muted"}
          trailing="chevron"
          onClick={() => edit(each)}
        />
        {each.canWrite && <Row kind="property" title={t("db.canWrite")} />}
        {named.length > 0 && (
          <Row
            kind="property"
            title={t("db.privateTitle")}
            value={
              <span className="conn-clip">
                {more > 0 ? t("db.privateMore", { columns: named.join(", "), more }) : named.join(", ")}
              </span>
            }
          />
        )}
        <GroupActions>
          <Button
            variant="quiet"
            aria-label={t("db.disconnectNamed", { name: each.label })}
            onClick={() => {
              focus.remember();
              setRemoving(each);
            }}
          >
            {t("svc.disconnect")}
          </Button>
        </GroupActions>
      </Group>
    );
  });

  const offers = [
    <Row
      key="database"
      leading={<MarkTile icon={Database} size="sm" />}
      title={t("db.offerTitle")}
      detail={t("db.offerDetail")}
      trailing={
        <Button
          size="sm"
          variant="quiet"
          aria-label={t("conn.connectNamed", { name: t("db.offerTitle") })}
          onClick={() => {
            focus.remember();
            setAdding(true);
          }}
        >
          {t("svc.connect")}
        </Button>
      }
    />,
  ];

  return { kind: "databases", pending: false, groups, offers, overlays };
}

/**
 * The text of a refusal from the database side: the network rule's "TLS only" is about an encrypted
 * Postgres connection here, not about an https:// address as for connectors.
 */
function useDescribeDatabase() {
  const t = useMessages("control");
  const describe = useErrorMessage("control");
  return (error: unknown) =>
    isApiError(error) && error.rawCode === "tls_required" ? t("db.tlsRefused") : describe(error);
}

/** The sslmode a connection string asks for, when it names one of the three. */
export function sslmodeIn(text: string): Tls | undefined {
  const query = text.trim().split("?")[1];
  if (query === undefined) return undefined;
  const mode = new URLSearchParams(query.split("#")[0]).get("sslmode");
  return TLS.find((each) => each === mode);
}

type Fields = { host: string; port: string; database: string; username: string };
const NO_FIELDS: Fields = { host: "", port: "5432", database: "", username: "" };

/** Connects a database. The string and the password live only in this dialog and leave with the one call. */
function AddDatabase({
  workspaceId,
  onClose,
  onCloseAutoFocus,
}: {
  workspaceId: string;
  onClose: () => void;
  onCloseAutoFocus: (event: Event) => void;
}) {
  const t = useMessages("control");
  const common = useMessages("common");
  const describe = useDescribeDatabase();
  const outcome = useOutcome();
  const latch = useLatch();
  const forget = useForgetOnLoss(workspaceId, READS);
  const [provider, setProvider] = useState<DatabaseProvider>("supabase");
  const [name, setName] = useState("");
  const [by, setBy] = useState<"url" | "fields">("url");
  const [url, setUrl] = useState("");
  const [fields, setFields] = useState<Fields>(NO_FIELDS);
  const [password, setPassword] = useState("");
  const [tls, setTls] = useState<Tls>("require");
  const connect = useApiMutation("createDatabase", {
    ...SECRET,
    invalidates: () => [{ method: "listDatabases" as const, args: { workspaceId } }],
  });
  const port = portOf(fields.port);
  const ready =
    by === "url"
      ? url.trim() !== ""
      : fields.host.trim() !== "" &&
        fields.database.trim() !== "" &&
        fields.username.trim() !== "" &&
        port !== null &&
        password !== "";
  const input = (): DatabaseConnectInput => ({
    provider,
    // An sslmode written in the string wins, `require` included: the server only reads `disable` and
    // `verify-full` from the string, so the choice sent along says the same.
    sslmode: (by === "url" ? sslmodeIn(url) : undefined) ?? tls,
    ...(name.trim() !== "" && { label: name.trim() }),
    ...(by === "url"
      ? { url: url.trim(), ...(password !== "" && { password }) }
      : {
          host: fields.host.trim(),
          port: port ?? 5432,
          database: fields.database.trim(),
          username: fields.username.trim(),
          password,
        }),
  });
  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && !connect.isPending) onClose();
      }}
    >
      <DialogContent
        onCloseAutoFocus={onCloseAutoFocus}
        size="lg"
        closeLabel={common("action.close")}
        title={t("db.addTitle")}
        description={t("db.addLead")}
      >
        <form
          className="section-form"
          aria-label={t("db.addTitle")}
          onSubmit={(event) => {
            event.preventDefault();
            if (!ready) return;
            latch(() =>
              connect.mutateAsync({ workspaceId, body: input() }).then(
                (created) => {
                  setUrl("");
                  setPassword("");
                  connect.reset();
                  outcome.done(t("db.connected", { name: created.label }));
                  onClose();
                },
                (error: unknown) => {
                  forget(error);
                  if (isLost(error)) {
                    outcome.failed(error);
                    onClose();
                  }
                },
              ),
            );
          }}
        >
          <div className="wire-pair">
            <Field label={t("db.providerLabel")}>
              <Select
                value={provider}
                disabled={connect.isPending}
                onValueChange={(next) => {
                  const found = PROVIDERS.find((each) => each === next);
                  if (found !== undefined) setProvider(found);
                }}
              >
                {PROVIDERS.map((each) => (
                  <SelectItem key={each} value={each}>
                    {t(`db.provider.${each}`)}
                  </SelectItem>
                ))}
              </Select>
            </Field>
            <Field label={t("db.name")} hint={t("db.nameHint")}>
              <Input
                value={name}
                maxLength={LIMIT.name}
                disabled={connect.isPending}
                onChange={(event) => setName(event.target.value)}
              />
            </Field>
          </div>
          <Field label={t("db.by")}>
            <RadioGroup
              value={by}
              disabled={connect.isPending}
              onValueChange={(next) => {
                // A connection on its way keeps its form: its answer still has to arrive and say how it went.
                if (connect.isPending) return;
                setBy(next === "fields" ? "fields" : "url");
                // What was typed for one way never goes with the other.
                setUrl("");
                setPassword("");
                connect.reset();
              }}
            >
              <Radio value="url" label={t("db.byUrl")} hint={t("db.byUrlHint")} />
              <Radio value="fields" label={t("db.byFields")} hint={t("db.byFieldsHint")} />
            </RadioGroup>
          </Field>
          {by === "url" ? (
            <>
              <Field label={t("db.url")} hint={t("db.urlHint")} required>
                <Input
                  type="password"
                  value={url}
                  maxLength={LIMIT.url}
                  autoComplete="new-password"
                  spellCheck={false}
                  placeholder="postgres://"
                  disabled={connect.isPending}
                  onChange={(event) => setUrl(event.target.value)}
                />
              </Field>
              <Field label={t("db.password")} hint={t("db.passwordApart")}>
                <Input
                  type="password"
                  value={password}
                  maxLength={LIMIT.password}
                  autoComplete="new-password"
                  disabled={connect.isPending}
                  onChange={(event) => setPassword(event.target.value)}
                />
              </Field>
            </>
          ) : (
            <div className="wire-pair">
              <Field label={t("db.host")} required>
                <Input
                  value={fields.host}
                  maxLength={LIMIT.host}
                  autoComplete="off"
                  disabled={connect.isPending}
                  onChange={(event) => setFields({ ...fields, host: event.target.value })}
                />
              </Field>
              <Field
                label={t("db.port")}
                error={fields.port.trim() !== "" && port === null ? t("wire.portInvalid") : undefined}
                required
              >
                <Input
                  value={fields.port}
                  inputMode="numeric"
                  maxLength={5}
                  disabled={connect.isPending}
                  onChange={(event) => setFields({ ...fields, port: event.target.value })}
                />
              </Field>
              <Field label={t("db.database")} required>
                <Input
                  value={fields.database}
                  maxLength={LIMIT.name}
                  autoComplete="off"
                  disabled={connect.isPending}
                  onChange={(event) => setFields({ ...fields, database: event.target.value })}
                />
              </Field>
              <Field label={t("db.username")} required>
                <Input
                  value={fields.username}
                  maxLength={LIMIT.name}
                  autoComplete="off"
                  disabled={connect.isPending}
                  onChange={(event) => setFields({ ...fields, username: event.target.value })}
                />
              </Field>
              <Field label={t("db.password")} required>
                <Input
                  type="password"
                  value={password}
                  maxLength={LIMIT.password}
                  autoComplete="new-password"
                  disabled={connect.isPending}
                  onChange={(event) => setPassword(event.target.value)}
                />
              </Field>
            </div>
          )}
          <Field label={t("db.tls")} hint={t(by === "url" ? "db.tlsUrlHint" : "db.tlsHint")}>
            <Select
              value={tls}
              disabled={connect.isPending}
              onValueChange={(next) => {
                const found = TLS.find((each) => each === next);
                if (found !== undefined) setTls(found);
              }}
            >
              {TLS.map((each) => (
                <SelectItem key={each} value={each}>
                  {t(`db.tlsMode.${each}`)}
                </SelectItem>
              ))}
            </Select>
          </Field>
          {connect.isError && !isLost(connect.error) && (
            <Callout tone="danger" role="alert">
              {describe(connect.error)}
            </Callout>
          )}
          <div className="section-form__actions">
            <Button variant="ghost" disabled={connect.isPending} onClick={onClose}>
              {common("action.cancel")}
            </Button>
            <Button type="submit" variant="primary" disabled={!ready} loading={connect.isPending}>
              {t("db.connect")}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** The connection's name, a new password (needed after the database stopped accepting it), and what agents may ask. */
function EditDatabase({
  workspaceId,
  connection,
  onClose,
  onCloseAutoFocus,
}: {
  workspaceId: string;
  connection: DatabaseConnection;
  onClose: () => void;
  onCloseAutoFocus: (event: Event) => void;
}) {
  const t = useMessages("control");
  const common = useMessages("common");
  const describe = useDescribeDatabase();
  const outcome = useOutcome();
  const latch = useLatch();
  const forget = useForgetOnLoss(workspaceId, READS);
  // The name as the dialog opened with it: someone else's rename meanwhile is not this person's edit.
  const [openedLabel] = useState(connection.label);
  const [name, setName] = useState(connection.label);
  const [password, setPassword] = useState("");
  // Only the actions this person toggled. Every other one shows, and is saved, as the server has it now.
  const [picked, setPicked] = useState<Partial<Record<DbAction, boolean>>>({});
  // The rules version the first toggle was made over: a reload meanwhile doesn't move it, so the 409 decides.
  const base = useDraftBase(connection.rulesVersion, Object.keys(picked).length > 0);
  const save = useApiMutation("updateDatabase", {
    ...SECRET,
    invalidates: () => [{ method: "listDatabases" as const, args: { workspaceId } }],
  });
  const renewing = connection.status === "reauth_required";
  const ready = name.trim() !== "" && (!renewing || password !== "");
  const isOff = (action: DbAction) => picked[action] ?? connection.disabledActions.includes(action);
  const nextOff = DB_ACTIONS.filter(isOff);
  const actionsChanged = DB_ACTIONS.some(
    (action) => isOff(action) !== connection.disabledActions.includes(action),
  );
  // Picking what the server has for an action right now is no pick at all, so an action toggled and
  // toggled back never undoes a change someone else makes to it later.
  const toggle = (action: DbAction, allowed: boolean) => {
    const next = { ...picked };
    if (!allowed === connection.disabledActions.includes(action)) delete next[action];
    else next[action] = !allowed;
    setPicked(next);
  };
  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && !save.isPending) onClose();
      }}
    >
      <DialogContent
        onCloseAutoFocus={onCloseAutoFocus}
        size="md"
        closeLabel={common("action.close")}
        title={connection.label}
        description={t("db.editLead")}
      >
        <form
          className="section-form"
          aria-label={t("db.editNamed", { name: connection.label })}
          onSubmit={(event) => {
            event.preventDefault();
            if (!ready) return;
            latch(() =>
              save
                .mutateAsync({
                  workspaceId,
                  databaseId: connection.id,
                  body: {
                    ...(name.trim() !== openedLabel && { label: name.trim() }),
                    // Only what changed goes: an untouched list never undoes someone else's change.
                    // With the version the toggles were made over: someone else's save meanwhile answers 409.
                    ...(actionsChanged && {
                      disabledActions: nextOff,
                      rulesVersion: base,
                    }),
                    ...(password !== "" && { password }),
                  },
                })
                .then(
                  (saved) => {
                    setPassword("");
                    save.reset();
                    outcome.done(t(password !== "" ? "db.renewed" : "db.saved", { name: saved.label }));
                    onClose();
                  },
                  (error: unknown) => {
                    forget(error);
                    // A stale save drops the toggled actions: they were made over a list that is no longer there.
                    if (isStaleVersion(error)) setPicked({});
                    if (isLost(error)) {
                      outcome.failed(error);
                      onClose();
                    }
                  },
                ),
            );
          }}
        >
          {renewing && (
            <Callout tone="warning" role="status">
              {t("db.renewNeeded")}
            </Callout>
          )}
          <Field label={t("db.name")} required>
            <Input
              value={name}
              maxLength={LIMIT.name}
              disabled={save.isPending}
              onChange={(event) => setName(event.target.value)}
            />
          </Field>
          <Field
            label={t("db.newPassword")}
            hint={renewing ? undefined : t("db.newPasswordHint")}
            required={renewing}
          >
            <Input
              type="password"
              value={password}
              maxLength={LIMIT.password}
              autoComplete="new-password"
              disabled={save.isPending}
              onChange={(event) => setPassword(event.target.value)}
            />
          </Field>
          <fieldset className="wire-rules">
            <legend className="page__heading">{t("db.allowed")}</legend>
            {DB_ACTIONS.map((action) => (
              <Checkbox
                key={action}
                checked={!isOff(action)}
                disabled={save.isPending}
                onCheckedChange={(checked) => toggle(action, checked === true)}
                label={t(`db.action.${action}`)}
              />
            ))}
          </fieldset>
          {save.isError && !isLost(save.error) && (
            <Callout tone="danger" role="alert">
              {describe(save.error)}
            </Callout>
          )}
          <div className="section-form__actions">
            <Button variant="ghost" disabled={save.isPending} onClick={onClose}>
              {common("action.cancel")}
            </Button>
            <Button type="submit" variant="primary" disabled={!ready} loading={save.isPending}>
              {t("db.save")}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
