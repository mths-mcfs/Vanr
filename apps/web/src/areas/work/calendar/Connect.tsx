// Connecting calendars, for the person who opens it: a sub-view of the calendar with its own address. Google
// Calendar both ways (only when the server has it set up), the other calendars whose busy times come in (never
// their titles), and the address that shows this calendar in another app (shown once, when made). Each is a
// group that opens with what it is, its state and, where it turns on and off, a switch.
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { prefixKey, useApiMutation, useApiQuery, useVanrClient } from "@vanr/client/react";
import type { OutsideCalendar, OutsideCalendarInput } from "@vanr/contract";
import {
  Button,
  Field,
  Group,
  GroupActions,
  IdentityRow,
  Input,
  Radio,
  RadioGroup,
  Row,
  Screen,
  Switch,
  Tile,
} from "@vanr/ui";
import { CalendarClock, CalendarSync, ChevronLeft, Link2, RefreshCw, Trash2 } from "lucide-react";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { AppLink } from "../../../app/navigation.tsx";
import { useErrorMessage } from "../../../app/screens.tsx";
import { useLocale, useLookup, useMessages } from "../../../i18n/react.tsx";
import { useOutcome } from "../issues/shared.tsx";
import { PartError, PartLoading } from "../parts.tsx";
import { FreeRow } from "./GroupDialog.tsx";

export function ConnectView({ workspaceId }: { workspaceId: string }) {
  const t = useMessages("work");
  const shell = useMessages("shell");
  return (
    <Screen width="narrow" className="work-cal-connect">
      <h1 className="vr-visually-hidden">{shell("route.calendar")}</h1>
      <section aria-label={t("connect.title")}>
        <AppLink route="calendar" params={{ workspaceId }} className="work-cal-back">
          <ChevronLeft size={16} aria-hidden="true" />
          {shell("route.calendar")}
        </AppLink>
        <Google workspaceId={workspaceId} />
        <Outside workspaceId={workspaceId} />
        <Feed workspaceId={workspaceId} />
      </section>
    </Screen>
  );
}

/** The on/off at the end of a group's first row: a short state, named by what it turns on. */
function OnOff({
  name,
  on,
  busy,
  onChange,
}: {
  name: string;
  on: boolean;
  busy: boolean;
  onChange: (next: boolean) => void;
}) {
  const t = useMessages("work");
  return (
    <Switch
      label={on ? t("connect.on") : t("connect.off")}
      labelPosition="start"
      aria-label={name}
      checked={on}
      disabled={busy}
      onCheckedChange={onChange}
    />
  );
}

function Feed({ workspaceId }: { workspaceId: string }) {
  const t = useMessages("work");
  const { locale } = useLocale();
  const outcome = useOutcome();
  const feed = useApiQuery("getCalendarFeed", { workspaceId });
  // The address with its token exists only in the answer that made it.
  const [made, setMade] = useState<string | null>(null);
  const invalidates = () => [{ method: "getCalendarFeed" as const, args: { workspaceId } }];
  const create = useApiMutation("createCalendarFeed", {
    invalidates,
    onSuccess: (result) => setMade(result.url ?? null),
    onError: (error) => outcome.failed(error),
  });
  const revoke = useApiMutation("revokeCalendarFeed", {
    invalidates,
    onSuccess: () => {
      setMade(null);
      outcome.done(t("feed.revoked"));
    },
    onError: (error) => outcome.failed(error),
  });
  const copy = async (url: string) => {
    try {
      await navigator.clipboard.writeText(url);
      outcome.done(t("feed.copied"));
    } catch (error) {
      outcome.failed(error);
    }
  };
  const data = feed.data;
  const on = data?.active === true;
  // Since when it is on, once the answer says so; nothing is claimed while it loads or failed.
  const since = data?.active === true ? data.createdAt : null;
  const name = t("feed.title");
  return (
    <>
      <Group className="work-cal-connect__group">
        <IdentityRow
          tile={<Tile tone="ink" icon={Link2} />}
          name={name}
          {...(data !== undefined && {
            description:
              since !== null
                ? t("feed.on", {
                    date: new Intl.DateTimeFormat(locale, { dateStyle: "medium" }).format(new Date(since)),
                  })
                : t("feed.off"),
            trailing: (
              <OnOff
                name={name}
                on={on}
                busy={create.isPending || revoke.isPending}
                onChange={(next) => (next ? create.mutate({ workspaceId }) : revoke.mutate({ workspaceId }))}
              />
            ),
          })}
        />
        {feed.isPending ? (
          <FreeRow>
            <PartLoading />
          </FreeRow>
        ) : feed.isError && feed.data === undefined ? (
          <FreeRow>
            <PartError title={t("week.failed")} error={feed.error} onRetry={() => void feed.refetch()} />
          </FreeRow>
        ) : (
          made !== null && (
            <FreeRow>
              <div className="work-cal-connect__made">
                <Field label={t("feed.address")} hint={t("feed.new")}>
                  <Input value={made} readOnly onFocus={(event) => event.currentTarget.select()} />
                </Field>
                <Button variant="quiet" onClick={() => void copy(made)}>
                  {t("feed.copy")}
                </Button>
              </div>
            </FreeRow>
          )
        )}
        {on && (
          <GroupActions>
            <Button variant="quiet" loading={create.isPending} onClick={() => create.mutate({ workspaceId })}>
              {t("feed.replace")}
            </Button>
          </GroupActions>
        )}
      </Group>
      <p className="work-cal-connect__about">{t("feed.body")}</p>
    </>
  );
}

function Outside({ workspaceId }: { workspaceId: string }) {
  const t = useMessages("work");
  const outcome = useOutcome();
  const client = useVanrClient();
  const queryClient = useQueryClient();
  const list = useApiQuery("listOutsideCalendars", { workspaceId });
  const [kind, setKind] = useState<"ics" | "caldav">("ics");
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  // Keep CalDAV password out of TanStack Query mutation variables so it is never retained in mutationCache.
  const pendingPassword = useRef<string | undefined>(undefined);
  const inFlightRef = useRef(0);
  const requestIdRef = useRef(0);
  const add = useMutation({
    gcTime: 0,
    mutationFn: async (input: {
      requestId: number;
      workspaceId: string;
      body: Omit<OutsideCalendarInput, "password">;
    }) => {
      const secret = pendingPassword.current;
      pendingPassword.current = undefined;
      try {
        return await client.call("addOutsideCalendar", {
          workspaceId: input.workspaceId,
          body: secret !== undefined ? { ...input.body, password: secret } : input.body,
        });
      } finally {
        inFlightRef.current = Math.max(0, inFlightRef.current - 1);
      }
    },
    onSuccess: async (added) => {
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: prefixKey(client, { method: "listOutsideCalendars", args: { workspaceId } }),
        }),
        queryClient.invalidateQueries({
          queryKey: prefixKey(client, { method: "getCalendar", args: { workspaceId } }),
        }),
      ]);
      setName("");
      setUrl("");
      setUsername("");
      setPassword("");
      outcome.done(t("outside.added", { name: added.name }));
    },
    onError: (error) => outcome.failed(error),
    onSettled: (_data, _error, input) => {
      pendingPassword.current = undefined;
      if (input.requestId === requestIdRef.current && inFlightRef.current === 0) {
        add.reset();
      }
    },
  });
  const resetMutation = useRef(add.reset);
  resetMutation.current = add.reset;
  useEffect(() => {
    return () => {
      pendingPassword.current = undefined;
      resetMutation.current();
    };
  }, []);
  const missingUsername = kind === "caldav" && password !== "" && username.trim() === "";
  const changeKind = (value: string) => {
    if (add.isPending || inFlightRef.current > 0) return;
    const next = value === "caldav" ? "caldav" : "ics";
    setKind(next);
    if (next === "ics") {
      setUsername("");
      setPassword("");
      pendingPassword.current = undefined;
      add.reset();
    }
  };
  const reset = () => {
    if (add.isPending || inFlightRef.current > 0) return;
    setKind("ics");
    setName("");
    setUrl("");
    setUsername("");
    setPassword("");
    pendingPassword.current = undefined;
    add.reset();
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (
      add.isPending ||
      inFlightRef.current > 0 ||
      name.trim() === "" ||
      url.trim() === "" ||
      missingUsername
    )
      return;
    const trimmedUser = username.trim();
    const secret = kind === "caldav" && password !== "" ? password : undefined;
    setPassword("");
    pendingPassword.current = secret;
    const requestId = ++requestIdRef.current;
    inFlightRef.current += 1;
    const body =
      kind === "caldav"
        ? {
            kind: "caldav" as const,
            name: name.trim(),
            url: url.trim(),
            ...(trimmedUser !== "" ? { username: trimmedUser } : {}),
          }
        : { name: name.trim(), url: url.trim() };
    add.mutate({ requestId, workspaceId, body });
  };
  const count = list.data?.length ?? 0;
  return (
    <>
      <Group className="work-cal-connect__group">
        <IdentityRow
          tile={<Tile tone="ink" icon={CalendarClock} />}
          name={t("outside.title")}
          description={count === 0 ? t("outside.none") : t("outside.count", { count })}
        />
        {list.isPending ? (
          <FreeRow>
            <PartLoading />
          </FreeRow>
        ) : list.isError && list.data === undefined ? (
          <FreeRow>
            <PartError title={t("outside.failed")} error={list.error} onRetry={() => void list.refetch()} />
          </FreeRow>
        ) : (
          list.data.map((each) => <OutsideRow key={each.id} workspaceId={workspaceId} calendar={each} />)
        )}
      </Group>
      <form className="work-cal-connect__form" onSubmit={submit} onReset={reset}>
        <Group label={t("outside.addTitle")}>
          <FreeRow>
            <RadioGroup
              className="work-cal-connect__kind"
              aria-label={t("outside.kind")}
              value={kind}
              disabled={add.isPending}
              onValueChange={changeKind}
            >
              <Radio value="ics" label={t("outside.kind.ics")} />
              <Radio value="caldav" label={t("outside.kind.caldav")} />
            </RadioGroup>
          </FreeRow>
          <FreeRow>
            <Field label={t("outside.name")}>
              <Input value={name} maxLength={80} onChange={(event) => setName(event.target.value)} />
            </Field>
          </FreeRow>
          <FreeRow>
            <Field label={kind === "caldav" ? t("outside.caldavUrl") : t("outside.url")}>
              <Input
                value={url}
                maxLength={2000}
                inputMode="url"
                onChange={(event) => setUrl(event.target.value)}
              />
            </Field>
          </FreeRow>
          {kind === "caldav" && (
            <FreeRow>
              <div className="work-cal-form__pair">
                <Field
                  label={t("outside.username")}
                  {...(missingUsername
                    ? { error: t("outside.passwordNeedsUsername") }
                    : { hint: t("outside.credentialsHint") })}
                >
                  <Input
                    value={username}
                    maxLength={320}
                    autoComplete="off"
                    onChange={(event) => setUsername(event.target.value)}
                  />
                </Field>
                <Field label={t("outside.password")}>
                  <Input
                    type="password"
                    value={password}
                    maxLength={500}
                    autoComplete="off"
                    onChange={(event) => setPassword(event.target.value)}
                  />
                </Field>
              </div>
            </FreeRow>
          )}
          <GroupActions>
            <Button
              type="submit"
              variant="primary"
              loading={add.isPending}
              disabled={name.trim() === "" || url.trim() === "" || missingUsername}
            >
              {t("outside.add")}
            </Button>
          </GroupActions>
        </Group>
      </form>
      <p className="work-cal-connect__about">{t("outside.body")}</p>
    </>
  );
}

function OutsideRow({ workspaceId, calendar }: { workspaceId: string; calendar: OutsideCalendar }) {
  const t = useMessages("work");
  const { locale } = useLocale();
  const outcome = useOutcome();
  const lookup = useLookup("work");
  const describe = useErrorMessage("work");
  const invalidates = () => [
    { method: "listOutsideCalendars" as const, args: { workspaceId } },
    { method: "getCalendar" as const, args: { workspaceId } },
  ];
  const refresh = useApiMutation("refreshOutsideCalendar", {
    invalidates,
    onError: (error) => outcome.failed(error),
  });
  const remove = useApiMutation("deleteOutsideCalendar", {
    invalidates,
    onSuccess: () => outcome.done(t("outside.removed")),
    onError: (error) => outcome.failed(error),
  });
  const read =
    calendar.fetchedAt === null
      ? t("outside.never")
      : t("outside.read", {
          count: calendar.busyCount,
          when: new Intl.DateTimeFormat(locale, { dateStyle: "short", timeStyle: "short" }).format(
            new Date(calendar.fetchedAt),
          ),
        });
  const problem =
    calendar.error === null
      ? null
      : (lookup(`error.${calendar.error}`) ?? describe(new Error(calendar.error)));
  return (
    <Row
      kind="property"
      title={calendar.name}
      detail={`${calendar.host}${calendar.kind === "caldav" ? ` · ${t("outside.kind.caldav")}` : ""}`}
      value={problem ?? read}
      valueTone={problem === null ? "muted" : "decision"}
      trailing={
        <span className="work-cal-connect__tools">
          <Button
            size="sm"
            variant="ghost"
            icon={<RefreshCw size={14} />}
            aria-label={t("outside.refresh", { name: calendar.name })}
            loading={refresh.isPending}
            onClick={() => refresh.mutate({ workspaceId, calendarId: calendar.id })}
          />
          <Button
            size="sm"
            variant="ghost"
            icon={<Trash2 size={14} />}
            aria-label={t("outside.remove", { name: calendar.name })}
            loading={remove.isPending}
            onClick={() => remove.mutate({ workspaceId, calendarId: calendar.id })}
          />
        </span>
      }
    />
  );
}

function Google({ workspaceId }: { workspaceId: string }) {
  const t = useMessages("work");
  const { locale } = useLocale();
  const outcome = useOutcome();
  const status = useApiQuery("getGoogleCalendar", { workspaceId });
  const invalidates = () => [
    { method: "getGoogleCalendar" as const, args: { workspaceId } },
    { method: "getCalendar" as const, args: { workspaceId } },
  ];
  const connect = useApiMutation("connectGoogleCalendar", {
    onSuccess: ({ url }) => window.location.assign(url),
    onError: (error) => outcome.failed(error),
  });
  const sync = useApiMutation("syncGoogleCalendar", {
    invalidates,
    onSuccess: () => outcome.done(t("google.synced")),
    onError: (error) => outcome.failed(error),
  });
  const disconnect = useApiMutation("disconnectGoogleCalendar", {
    invalidates,
    onSuccess: () => outcome.done(t("google.disconnected")),
    onError: (error) => outcome.failed(error),
  });
  if (status.data === undefined || !status.data.configured) return null;
  const g = status.data;
  const name = t("google.title");
  const when = new Intl.DateTimeFormat(locale, { dateStyle: "short", timeStyle: "short" });
  const synced = [
    ...(g.syncedAt === null ? [] : [t("google.syncedAt", { when: when.format(new Date(g.syncedAt)) })]),
    ...(g.push ? [] : [t("google.pushOff")]),
  ].join(" ");
  return (
    <>
      <Group className="work-cal-connect__group">
        <IdentityRow
          tile={<Tile tone="cobalt" icon={CalendarSync} />}
          name={name}
          description={g.email === null ? t("google.off") : t("google.connectedAs", { email: g.email })}
          trailing={
            <OnOff
              name={name}
              on={g.email !== null}
              busy={connect.isPending || disconnect.isPending}
              onChange={(next) =>
                next ? connect.mutate({ workspaceId }) : disconnect.mutate({ workspaceId })
              }
            />
          }
        />
        {g.email !== null && (
          <>
            <Row kind="property" title={t("google.counts", { imported: g.imported, sent: g.sent })} />
            {synced !== "" && <FreeRow tone="muted">{synced}</FreeRow>}
            {g.error === "reconnect" && <FreeRow tone="decision">{t("google.reconnect")}</FreeRow>}
            <GroupActions>
              {g.error === "reconnect" ? (
                <Button
                  variant="primary"
                  loading={connect.isPending}
                  onClick={() => connect.mutate({ workspaceId })}
                >
                  {t("google.connect")}
                </Button>
              ) : (
                <Button variant="quiet" loading={sync.isPending} onClick={() => sync.mutate({ workspaceId })}>
                  {t("google.sync")}
                </Button>
              )}
            </GroupActions>
          </>
        )}
      </Group>
      {/* Before connecting and while connected: what goes to Google, and that disconnecting takes it off. */}
      <p className="work-cal-connect__about">{t("google.body")}</p>
    </>
  );
}
