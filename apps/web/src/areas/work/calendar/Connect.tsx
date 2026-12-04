// Connecting calendars, for the person who opens it: the address that shows this calendar in another app
// (shown once, when made), the other calendars whose busy times come in (never their titles), and Google
// Calendar both ways. Google only shows when the server has it set up.
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { prefixKey, useApiMutation, useApiQuery, useVanrClient } from "@vanr/client/react";
import type { OutsideCalendar, OutsideCalendarInput } from "@vanr/contract";
import { Button, Dialog, DialogContent, Field, Input, Radio, RadioGroup } from "@vanr/ui";
import { RefreshCw, Trash2 } from "lucide-react";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { useErrorMessage } from "../../../app/screens.tsx";
import { useLocale, useLookup, useMessages } from "../../../i18n/react.tsx";
import { useOutcome } from "../issues/shared.tsx";
import { PartError, PartLoading } from "../parts.tsx";

export function ConnectDialog({ workspaceId, onClose }: { workspaceId: string; onClose: () => void }) {
  const t = useMessages("work");
  const common = useMessages("common");
  return (
    <Dialog open onOpenChange={(next) => !next && onClose()}>
      <DialogContent title={t("connect.title")} closeLabel={common("action.close")}>
        <div className="work-connect">
          <Feed workspaceId={workspaceId} />
          <Outside workspaceId={workspaceId} />
          <Google workspaceId={workspaceId} />
        </div>
      </DialogContent>
    </Dialog>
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
  const on = feed.data?.active === true;
  return (
    <section className="work-connect__part" aria-labelledby="cal-feed">
      <h3 id="cal-feed" className="work-subhead">
        {t("feed.title")}
      </h3>
      <p className="page__muted">{t("feed.body")}</p>
      {feed.isPending ? (
        <PartLoading />
      ) : feed.isError && feed.data === undefined ? (
        <PartError title={t("week.failed")} error={feed.error} onRetry={() => void feed.refetch()} />
      ) : (
        <>
          {made !== null ? (
            <div className="work-connect__made">
              <Field label={t("feed.address")} hint={t("feed.new")}>
                <Input value={made} readOnly onFocus={(event) => event.currentTarget.select()} />
              </Field>
              <Button size="sm" onClick={() => void copy(made)}>
                {t("feed.copy")}
              </Button>
            </div>
          ) : (
            on &&
            feed.data.createdAt !== null && (
              <p>
                {t("feed.on", {
                  date: new Intl.DateTimeFormat(locale, { dateStyle: "medium" }).format(
                    new Date(feed.data.createdAt),
                  ),
                })}
              </p>
            )
          )}
          <div className="work-connect__actions">
            <Button
              size="sm"
              variant={on ? "secondary" : "primary"}
              loading={create.isPending}
              onClick={() => create.mutate({ workspaceId })}
            >
              {on ? t("feed.replace") : t("feed.create")}
            </Button>
            {on && (
              <Button
                size="sm"
                variant="ghost"
                loading={revoke.isPending}
                onClick={() => revoke.mutate({ workspaceId })}
              >
                {t("feed.revoke")}
              </Button>
            )}
          </div>
        </>
      )}
    </section>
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
  return (
    <section className="work-connect__part" aria-labelledby="cal-outside">
      <h3 id="cal-outside" className="work-subhead">
        {t("outside.title")}
      </h3>
      <p className="page__muted">{t("outside.body")}</p>
      {list.isPending ? (
        <PartLoading />
      ) : list.isError && list.data === undefined ? (
        <PartError title={t("outside.failed")} error={list.error} onRetry={() => void list.refetch()} />
      ) : (
        list.data.length > 0 && (
          <ul className="work-connect__list">
            {list.data.map((each) => (
              <OutsideRow key={each.id} workspaceId={workspaceId} calendar={each} />
            ))}
          </ul>
        )
      )}
      <form className="work-connect__form" onSubmit={submit} onReset={reset}>
        <RadioGroup
          className="work-connect__kind"
          aria-label={t("outside.kind")}
          value={kind}
          disabled={add.isPending}
          onValueChange={changeKind}
        >
          <Radio value="ics" label={t("outside.kind.ics")} />
          <Radio value="caldav" label={t("outside.kind.caldav")} />
        </RadioGroup>
        <Field label={t("outside.name")}>
          <Input value={name} maxLength={80} onChange={(event) => setName(event.target.value)} />
        </Field>
        <Field label={kind === "caldav" ? t("outside.caldavUrl") : t("outside.url")}>
          <Input
            value={url}
            maxLength={2000}
            inputMode="url"
            onChange={(event) => setUrl(event.target.value)}
          />
        </Field>
        <Button
          type="submit"
          size="sm"
          loading={add.isPending}
          disabled={name.trim() === "" || url.trim() === "" || missingUsername}
        >
          {t("outside.add")}
        </Button>
        {kind === "caldav" && (
          <div className="work-connect__creds">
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
        )}
      </form>
    </section>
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
    <li className="work-connect__row">
      <div>
        <p className="work-connect__name">
          {calendar.name}{" "}
          <span className="page__muted">
            {calendar.host}
            {calendar.kind === "caldav" ? ` · ${t("outside.kind.caldav")}` : ""}
          </span>
        </p>
        <p className={problem === null ? "page__muted" : "work-connect__error"}>{problem ?? read}</p>
      </div>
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
    </li>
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
  return (
    <section className="work-connect__part" aria-labelledby="cal-google">
      <h3 id="cal-google" className="work-subhead">
        {t("google.title")}
      </h3>
      {/* Before connecting and while connected: what goes to Google, and that disconnecting takes it off. */}
      <p className="page__muted">{t("google.body")}</p>
      {g.email === null ? (
        <>
          <div className="work-connect__actions">
            <Button
              size="sm"
              variant="primary"
              loading={connect.isPending}
              onClick={() => connect.mutate({ workspaceId })}
            >
              {t("google.connect")}
            </Button>
          </div>
        </>
      ) : (
        <>
          <p>{t("google.connectedAs", { email: g.email })}</p>
          <p className="page__muted">
            {t("google.counts", { imported: g.imported, sent: g.sent })}
            {g.syncedAt !== null &&
              ` ${t("google.syncedAt", {
                when: new Intl.DateTimeFormat(locale, { dateStyle: "short", timeStyle: "short" }).format(
                  new Date(g.syncedAt),
                ),
              })}`}
            {!g.push && ` ${t("google.pushOff")}`}
          </p>
          {g.error === "reconnect" && <p className="work-connect__error">{t("google.reconnect")}</p>}
          <div className="work-connect__actions">
            {g.error === "reconnect" ? (
              <Button
                size="sm"
                variant="primary"
                loading={connect.isPending}
                onClick={() => connect.mutate({ workspaceId })}
              >
                {t("google.connect")}
              </Button>
            ) : (
              <Button size="sm" loading={sync.isPending} onClick={() => sync.mutate({ workspaceId })}>
                {t("google.sync")}
              </Button>
            )}
            <Button
              size="sm"
              variant="ghost"
              loading={disconnect.isPending}
              onClick={() => disconnect.mutate({ workspaceId })}
            >
              {t("google.disconnect")}
            </Button>
          </div>
        </>
      )}
    </section>
  );
}
