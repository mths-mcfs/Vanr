// The person's notification preferences in this workspace: push and the "waiting on you" email,
// quiet (do not disturb and daily quiet hours), muted channels and the rules that sort notices. Push
// and email by kind live in a sub-view (`?view=kinds`), one group per kind. "Do not disturb" saves at
// once; the rest is a draft until Save, kept across both views.
import { isApiError } from "@vanr/client";
import { useApiMutation, useApiQuery, useVanrClient } from "@vanr/client/react";
import type {
  NotificationKind,
  NotificationRule,
  NotificationSettings,
  NotificationSettingsView,
  NotificationTab,
} from "@vanr/contract";
import {
  Button,
  Callout,
  Group,
  GroupActions,
  Icon,
  Input,
  Menu,
  MenuContent,
  MenuItem,
  MenuTrigger,
  Row,
  Screen,
  Select,
  SelectItem,
  SwitchRow,
} from "@vanr/ui";
import { ChevronLeft, Trash2 } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { z } from "zod";
import { AppLink, useRouteParams, useSearch } from "../../../app/navigation.tsx";
import { ScreenError, ScreenLoading, useDocumentTitle, useErrorMessage } from "../../../app/screens.tsx";
import { useLocale, useMessages } from "../../../i18n/react.tsx";
import { useClock } from "../../../platform/clock.tsx";
import {
  type BrowserPushStatus,
  disableBrowserPush,
  enableBrowserPush,
  getBrowserPushStatus,
  type PushSubscribeResult,
  syncBrowserPush,
} from "../../../platform/push.ts";
import { useSession } from "../../../session/react.tsx";
import { useOutcome } from "../settings/shared.tsx";

/** Every kind of notice, in the order the preferences list them. */
const KIND_ORDER = {
  approval: 1,
  question_for_you: 2,
  browser_intervention: 3,
  debate_turn: 4,
  debate_synthesis: 5,
  assignment_finished: 6,
  assignment_stopped: 7,
  dm: 8,
  mention: 9,
  thread_followup: 10,
  issue_ownership: 11,
  issue_discussion: 12,
  issue_progress: 13,
  calendar_proposal: 14,
  calendar_change: 15,
  routine_alert: 16,
  routine_report: 17,
  runner_connected: 18,
  reaction: 19,
} as const satisfies Record<NotificationKind, number>;
const KINDS = (Object.keys(KIND_ORDER) as NotificationKind[]).sort((a, b) => KIND_ORDER[a] - KIND_ORDER[b]);

/** The kinds that usually wait for an answer: by default they are the only ones that send email. */
const WAITING_KINDS: ReadonlySet<NotificationKind> = new Set([
  "approval",
  "question_for_you",
  "browser_intervention",
  "debate_turn",
]);
const EMAIL_DELAYS = [0, 5, 15, 60] as const;
const MAX_RULES = 50;
const ANY = "*";
const TABS: readonly NotificationTab[] = ["action_needed", "fyi"];

const View = z.object({ view: z.enum(["kinds"]).optional() });
const NO_VIEW: z.infer<typeof View> = {};
type PushFeedbackReason = Extract<PushSubscribeResult, { ok: false }>["reason"] | "disableFailed";
const PUSH_ERROR_KEY = {
  unsupported: "prefs.pushUnsupported",
  denied: "prefs.pushDenied",
  dismissed: "prefs.pushDismissed",
  failed: "prefs.pushFailed",
  disableFailed: "prefs.pushDisableFailed",
} as const satisfies Record<
  PushFeedbackReason,
  | "prefs.pushUnsupported"
  | "prefs.pushDenied"
  | "prefs.pushDismissed"
  | "prefs.pushFailed"
  | "prefs.pushDisableFailed"
>;

export function PreferencesScreen() {
  const t = useMessages("inbox");
  const shell = useMessages("shell");
  const { workspaceId } = useRouteParams("notificationSettings");
  const saved = useApiQuery("getNotificationSettings", { workspaceId });
  useDocumentTitle(shell("route.notificationSettings"));
  return (
    <>
      <h1 className="vr-visually-hidden">{shell("route.notificationSettings")}</h1>
      {saved.isPending ? (
        <ScreenLoading />
      ) : saved.isError ? (
        <ScreenError
          title={t("prefs.failed")}
          error={saved.error}
          onRetry={() => void saved.refetch()}
          namespace="inbox"
        />
      ) : (
        <PreferencesForm workspaceId={workspaceId} saved={saved.data} refetchSaved={() => saved.refetch()} />
      )}
    </>
  );
}

function withoutVersion(settings: NotificationSettings | NotificationSettingsView): NotificationSettings {
  const { version: _v, ...plain } = settings as NotificationSettingsView;
  return plain;
}

function stableJson(value: unknown): string {
  return JSON.stringify(value, (_key, each: unknown) =>
    each !== null && typeof each === "object" && !Array.isArray(each)
      ? Object.fromEntries(Object.entries(each).sort(([a], [b]) => (a < b ? -1 : 1)))
      : each,
  );
}

function sameNonDndSettings(
  a: NotificationSettings | NotificationSettingsView,
  b: NotificationSettings | NotificationSettingsView,
): boolean {
  const { dndUntil: _da, ...restA } = withoutVersion(a);
  const { dndUntil: _db, ...restB } = withoutVersion(b);
  return stableJson(restA) === stableJson(restB);
}

function PreferencesForm({
  workspaceId,
  saved,
  refetchSaved,
}: {
  workspaceId: string;
  saved: NotificationSettingsView;
  refetchSaved: () => Promise<{ data?: NotificationSettingsView }>;
}) {
  const t = useMessages("inbox");
  const common = useMessages("common");
  const { locale } = useLocale();
  const clock = useClock();
  const outcome = useOutcome("inbox");
  const describe = useErrorMessage("inbox");
  const client = useVanrClient();
  const { me } = useSession();
  const { view } = useSearch(View, NO_VIEW);
  const channels = useApiQuery("listChannels", { workspaceId });
  const people = useApiQuery("getPeople", { workspaceId });
  const workspace = useApiQuery("getSettings", { workspaceId });
  const [draft, setDraft] = useState<NotificationSettings | null>(null);
  const [devicePush, setDevicePush] = useState<BrowserPushStatus | null>(null);
  const [pushBusy, setPushBusy] = useState(false);
  const [pushError, setPushError] = useState<PushFeedbackReason | null>(null);
  const mountedRef = useRef(true);
  const pushBusyRef = useRef(false);
  const syncedOnceRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const setBusy = useCallback((next: boolean) => {
    pushBusyRef.current = next;
    if (mountedRef.current) setPushBusy(next);
  }, []);
  useEffect(() => {
    let active = true;
    const init = async () => {
      const status = await getBrowserPushStatus();
      if (!active || !mountedRef.current) return;
      setDevicePush(status);
      if (
        saved.push &&
        !syncedOnceRef.current &&
        (status === "subscribed" || status === "unsubscribed") &&
        !pushBusyRef.current
      ) {
        syncedOnceRef.current = true;
        setBusy(true);
        const result = await syncBrowserPush(client);
        if (!active || !mountedRef.current) {
          pushBusyRef.current = false;
          return;
        }
        setBusy(false);
        if (result.ok) {
          setDevicePush("subscribed");
        } else {
          const nextStatus = await getBrowserPushStatus();
          if (active && mountedRef.current) {
            setDevicePush(nextStatus);
            setPushError(result.reason);
          }
        }
      }
    };
    void init();
    return () => {
      active = false;
    };
  }, [client, saved.push, setBusy]);
  const invalidates = () => [{ method: "getNotificationSettings" as const, args: { workspaceId } }];
  const save = useApiMutation("setNotificationSettings", { invalidates });
  const quiet = useApiMutation("setNotificationSettings", { invalidates });

  // Track the latest server-confirmed view separately from the exact snapshot the current draft started from.
  const savedPlain = withoutVersion(saved);
  const confirmedRef = useRef<NotificationSettingsView>(saved);
  const draftBaseRef = useRef<NotificationSettingsView>(saved);
  const draftRef = useRef<NotificationSettings | null>(null);
  const savingRef = useRef(false);
  const reconcileOnSyncRef = useRef(false);
  const replaceDraft = useCallback((next: NotificationSettings | null) => {
    draftRef.current = next;
    setDraft(next);
  }, []);
  useEffect(() => {
    confirmedRef.current = saved;
    if (reconcileOnSyncRef.current) {
      reconcileOnSyncRef.current = false;
      draftBaseRef.current = saved;
      replaceDraft(null);
      return;
    }
    if (draftRef.current === null) {
      draftBaseRef.current = saved;
    }
  }, [saved, replaceDraft]);
  const busy = save.isPending || quiet.isPending;
  const s = draft ?? savedPlain;
  const set = (patch: Partial<NotificationSettings>) => {
    if (draftRef.current === null) {
      draftBaseRef.current = confirmedRef.current;
    }
    const next = { ...s, ...patch };
    if (!savingRef.current && sameNonDndSettings(next, draftBaseRef.current)) {
      draftBaseRef.current = confirmedRef.current;
      replaceDraft(null);
      return;
    }
    replaceDraft(next);
  };
  const dirty = draft !== null && !sameNonDndSettings(draft, draftBaseRef.current);
  const time = (iso: string) =>
    new Intl.DateTimeFormat(locale, { weekday: "short", hour: "2-digit", minute: "2-digit" }).format(
      new Date(iso),
    );

  const saveBar = (dirty || save.isPending || save.isError) && (
    <>
      {save.isError && (
        <Callout tone="danger" role="alert" title={t("prefs.saveFailed")} className="prefs__alert">
          {describe(save.error)}
        </Callout>
      )}
      <div className="prefs__save">
        {dirty && (
          <Button
            variant="quiet"
            onClick={() => {
              draftBaseRef.current = confirmedRef.current;
              reconcileOnSyncRef.current = false;
              replaceDraft(null);
            }}
          >
            {t("prefs.discard")}
          </Button>
        )}
        <Button
          variant="primary"
          disabled={!dirty || quiet.isPending}
          loading={save.isPending}
          onClick={() => {
            savingRef.current = true;
            save.mutate(
              // The emails follow the interface language.
              { workspaceId, body: { ...s, locale, expectedVersion: draftBaseRef.current.version } },
              {
                onSuccess: (next) => {
                  savingRef.current = false;
                  confirmedRef.current = next;
                  draftBaseRef.current = next;
                  reconcileOnSyncRef.current = false;
                  // Reconcile edits made during Save by value, normalizing to the saved locale and dndUntil.
                  if (draftRef.current === null) {
                    replaceDraft(null);
                  } else {
                    const normalized = {
                      ...draftRef.current,
                      locale: next.locale,
                      dndUntil: next.dndUntil,
                    };
                    if (sameNonDndSettings(normalized, next)) {
                      replaceDraft(null);
                    } else {
                      replaceDraft(normalized);
                    }
                  }
                  outcome.done(t("prefs.saved"));
                },
                onError: (error) => {
                  savingRef.current = false;
                  if (isApiError(error) && error.status === 409) {
                    reconcileOnSyncRef.current = true;
                    void refetchSaved().then((result) => {
                      if (!mountedRef.current || !reconcileOnSyncRef.current) return;
                      if (result.data === undefined) return;
                      reconcileOnSyncRef.current = false;
                      confirmedRef.current = result.data;
                      draftBaseRef.current = result.data;
                      replaceDraft(null);
                    });
                  } else if (
                    draftRef.current !== null &&
                    sameNonDndSettings(draftRef.current, draftBaseRef.current)
                  ) {
                    draftBaseRef.current = confirmedRef.current;
                    replaceDraft(null);
                  }
                },
              },
            );
          }}
        >
          {t("prefs.save")}
        </Button>
      </div>
    </>
  );

  if (view === "kinds") {
    const effective = (kind: NotificationKind, channel: "push" | "email") =>
      s.kinds[kind]?.[channel] ?? (channel === "push" ? true : WAITING_KINDS.has(kind));
    const setKind = (kind: NotificationKind, channel: "push" | "email", on: boolean) =>
      set({ kinds: { ...s.kinds, [kind]: { ...s.kinds[kind], [channel]: on } } });
    return (
      <Screen width="narrow" className="prefs">
        <AppLink className="prefs__back" route="notificationSettings" params={{ workspaceId }}>
          <Icon icon={ChevronLeft} size="sm" />
          {t("prefs.back")}
        </AppLink>
        {(!s.push || !s.email) && <p className="prefs__note prefs__note--lead">{t("prefs.kindsOff")}</p>}
        {KINDS.map((kind) => (
          <Group key={kind} label={t(`prefs.when.${kind}`)}>
            <SwitchRow
              title={t("prefs.byPush")}
              checked={effective(kind, "push")}
              disabled={!s.push}
              onCheckedChange={(on) => setKind(kind, "push", on)}
            />
            <SwitchRow
              title={t("prefs.byEmail")}
              checked={effective(kind, "email")}
              disabled={!s.email}
              onCheckedChange={(on) => setKind(kind, "email", on)}
            />
          </Group>
        ))}
        {saveBar}
      </Screen>
    );
  }

  // The server reads quiet hours in the person's own time zone here, else the workspace's.
  const timezone =
    people.data?.find((person) => person.userId === me?.user.id)?.timezone ?? workspace.data?.timezone;
  const memberOf = (channels.data ?? []).filter((channel) => channel.isMember);
  const channelsFailed = channels.isError && (
    <Callout
      tone="danger"
      role="alert"
      className="prefs__alert"
      title={t("prefs.channelsFailed")}
      actions={
        <Button size="sm" onClick={() => void channels.refetch()}>
          {common("action.retry")}
        </Button>
      }
    />
  );
  const channelName = (id: string) => {
    const found = channels.data?.find((channel) => channel.id === id);
    return found === undefined ? id : `#${found.name}`;
  };
  const muted = Object.entries(s.channels)
    .filter(([, toggle]) => toggle.push === false && toggle.email === false)
    .map(([id]) => id);
  const setRule = (index: number, patch: Partial<NotificationRule>) =>
    set({ rules: s.rules.map((rule, at) => (at === index ? withRule(rule, patch) : rule)) });
  const dndOn = s.dndUntil !== null && Date.parse(s.dndUntil) > clock.now();

  /** Do not disturb saves at once, alone: the rest of the draft stays a draft. */
  const setDnd = (until: Date | null) => {
    const dndUntil = until === null ? null : until.toISOString();
    quiet.mutate(
      { workspaceId, body: { dndUntil } },
      {
        onSuccess: (next) => {
          confirmedRef.current = next;
          // Only advance the draft base version when nothing outside dndUntil changed on the server.
          if (draftRef.current === null || sameNonDndSettings(draftBaseRef.current, next)) {
            draftBaseRef.current = next;
          }
          if (draftRef.current !== null) {
            replaceDraft({ ...draftRef.current, dndUntil: next.dndUntil });
          }
          outcome.done(
            until === null ? t("prefs.dndOffDone") : t("prefs.dndOnDone", { time: time(dndUntil ?? "") }),
          );
        },
        onError: outcome.failed,
      },
    );
  };
  const morning = new Date(clock.now());
  morning.setDate(morning.getDate() + 1);
  morning.setHours(8, 0, 0, 0);

  const onPushToggle = async (push: boolean) => {
    if (pushBusyRef.current) return;
    setPushError(null);
    if (!push) {
      set({ push: false });
      return;
    }
    setBusy(true);
    const result = await enableBrowserPush(client);
    setBusy(false);
    if (!mountedRef.current) return;
    if (!result.ok) {
      setPushError(result.reason);
      if (result.reason === "denied" || result.reason === "unsupported") {
        setDevicePush(result.reason);
      }
      return;
    }
    syncedOnceRef.current = true;
    setDevicePush("subscribed");
    if (draftRef.current === null) {
      draftBaseRef.current = confirmedRef.current;
    }
    const next = { ...(draftRef.current ?? withoutVersion(confirmedRef.current)), push: true };
    if (!savingRef.current && sameNonDndSettings(next, draftBaseRef.current)) {
      draftBaseRef.current = confirmedRef.current;
      replaceDraft(null);
      return;
    }
    replaceDraft(next);
  };

  const onEnableDevice = async () => {
    if (pushBusyRef.current) return;
    setPushError(null);
    setBusy(true);
    const result = await enableBrowserPush(client);
    setBusy(false);
    if (!mountedRef.current) return;
    if (!result.ok) {
      setPushError(result.reason);
      if (result.reason === "denied" || result.reason === "unsupported") {
        setDevicePush(result.reason);
      }
      return;
    }
    syncedOnceRef.current = true;
    setDevicePush("subscribed");
  };

  const onDisableDevice = async () => {
    if (pushBusyRef.current) return;
    setPushError(null);
    setBusy(true);
    const result = await disableBrowserPush(client);
    setBusy(false);
    if (!mountedRef.current) return;
    if (!result.ok) {
      setPushError(result.reason === "unsupported" ? "unsupported" : "disableFailed");
      if (result.reason === "unsupported") setDevicePush("unsupported");
      return;
    }
    setDevicePush("unsubscribed");
  };

  const pushDeviceRow =
    devicePush === "subscribed" ? (
      <Row
        kind="property"
        title={t("prefs.pushDevice")}
        value={<span role="status">{t("prefs.pushDeviceOn")}</span>}
        trailing={
          <Button
            size="sm"
            variant="quiet"
            loading={pushBusy}
            disabled={pushBusy}
            onClick={() => void onDisableDevice()}
          >
            {t("prefs.pushDisableDevice")}
          </Button>
        }
      />
    ) : s.push && (devicePush === "prompt" || devicePush === "unsubscribed") ? (
      <Row
        kind="property"
        title={t("prefs.pushDevice")}
        value={<span role="status">{t("prefs.pushDeviceOff")}</span>}
        trailing={
          <Button
            size="sm"
            variant="quiet"
            loading={pushBusy}
            disabled={pushBusy}
            onClick={() => void onEnableDevice()}
          >
            {t("prefs.pushEnableDevice")}
          </Button>
        }
      />
    ) : s.push && devicePush === "denied" ? (
      <Row
        kind="property"
        title={t("prefs.pushDevice")}
        value={<span role="status">{t("prefs.pushDeviceDenied")}</span>}
      />
    ) : s.push && devicePush === "unsupported" ? (
      <Row
        kind="property"
        title={t("prefs.pushDevice")}
        value={<span role="status">{t("prefs.pushDeviceUnsupported")}</span>}
      />
    ) : null;

  return (
    <Screen width="narrow" className="prefs">
      <Group label={t("prefs.delivery")}>
        <SwitchRow
          title={t("prefs.push")}
          checked={s.push}
          disabled={pushBusy}
          onCheckedChange={(push) => void onPushToggle(push)}
        />
        {pushDeviceRow}
        <SwitchRow title={t("prefs.email")} checked={s.email} onCheckedChange={(email) => set({ email })} />
        <Row
          kind="property"
          title={t("prefs.emailDelay")}
          value={
            <Select
              size="sm"
              aria-label={t("prefs.emailDelay")}
              disabled={!s.email}
              value={String(s.emailDelayMinutes)}
              onValueChange={(value) => set({ emailDelayMinutes: Number(value) })}
            >
              {[...new Set([...EMAIL_DELAYS, s.emailDelayMinutes])]
                .sort((a, b) => a - b)
                .map((minutes) => (
                  <SelectItem key={minutes} value={String(minutes)}>
                    {minutes === 0 ? t("prefs.emailNow") : t("prefs.emailAfter", { count: minutes })}
                  </SelectItem>
                ))}
            </Select>
          }
        />
        <Row
          kind="property"
          title={t("prefs.kinds")}
          link={<AppLink route="notificationSettings" params={{ workspaceId }} search={{ view: "kinds" }} />}
        />
      </Group>
      {pushError !== null && (
        <Callout
          tone={pushError === "dismissed" ? "info" : "danger"}
          role={pushError === "dismissed" ? "status" : "alert"}
          title={t(PUSH_ERROR_KEY[pushError])}
          className="prefs__alert"
        />
      )}

      <Group label={t("prefs.quiet")}>
        <Row
          kind="property"
          title={t("prefs.dnd")}
          value={
            <span role="status">
              {dndOn && s.dndUntil !== null
                ? t("prefs.dndUntil", { time: time(s.dndUntil) })
                : t("prefs.dndOff")}
            </span>
          }
          trailing={
            <Menu>
              <MenuTrigger asChild>
                <Button size="sm" variant="quiet" loading={quiet.isPending} disabled={save.isPending}>
                  {t(dndOn ? "prefs.dndChange" : "prefs.dndStart")}
                </Button>
              </MenuTrigger>
              <MenuContent align="end">
                <MenuItem disabled={busy} onSelect={() => setDnd(new Date(clock.now() + 3_600_000))}>
                  {t("prefs.dndHour")}
                </MenuItem>
                <MenuItem disabled={busy} onSelect={() => setDnd(morning)}>
                  {t("prefs.dndMorning")}
                </MenuItem>
                {dndOn && (
                  <MenuItem disabled={busy} onSelect={() => setDnd(null)}>
                    {t("prefs.dndStop")}
                  </MenuItem>
                )}
              </MenuContent>
            </Menu>
          }
        />
        <SwitchRow
          title={t("prefs.quietHours")}
          detail={timezone === undefined ? undefined : t("prefs.quietTimezone", { timezone })}
          checked={s.quietHours.enabled}
          onCheckedChange={(enabled) => set({ quietHours: { ...s.quietHours, enabled } })}
        />
        {/* The times only matter while quiet hours are on. */}
        {s.quietHours.enabled && (
          <>
            <Row
              kind="property"
              title={t("prefs.quietFrom")}
              value={
                <Input
                  type="time"
                  size="sm"
                  className="prefs__time"
                  aria-label={t("prefs.quietFromLabel")}
                  value={s.quietHours.start}
                  onChange={(event) =>
                    set({ quietHours: { ...s.quietHours, start: event.target.value || s.quietHours.start } })
                  }
                />
              }
            />
            <Row
              kind="property"
              title={t("prefs.quietTo")}
              value={
                <Input
                  type="time"
                  size="sm"
                  className="prefs__time"
                  aria-label={t("prefs.quietToLabel")}
                  value={s.quietHours.end}
                  onChange={(event) =>
                    set({ quietHours: { ...s.quietHours, end: event.target.value || s.quietHours.end } })
                  }
                />
              }
            />
          </>
        )}
      </Group>
      <p className="prefs__note">{t("prefs.critical")}</p>

      <Group label={t("prefs.muted")}>
        {muted.map((id) => (
          <Row
            key={id}
            kind="property"
            title={channelName(id)}
            trailing={
              <Button
                size="sm"
                variant="quiet"
                aria-label={t("prefs.unmute", { channel: channelName(id) })}
                onClick={() => {
                  const { [id]: _unmuted, ...rest } = s.channels;
                  set({ channels: rest });
                }}
              >
                {t("prefs.unmuteShort")}
              </Button>
            }
          />
        ))}
        <Row
          kind="property"
          title={t("prefs.mute")}
          value={
            <Select
              size="sm"
              aria-label={t("prefs.mute")}
              value=""
              placeholder={t("prefs.mutePick")}
              disabled={memberOf.every((channel) => muted.includes(channel.id))}
              onValueChange={(id) =>
                set({ channels: { ...s.channels, [id]: { push: false, email: false } } })
              }
            >
              {memberOf
                .filter((channel) => !muted.includes(channel.id))
                .map((channel) => (
                  <SelectItem key={channel.id} value={channel.id}>
                    #{channel.name}
                  </SelectItem>
                ))}
            </Select>
          }
        />
      </Group>
      {channelsFailed}
      <p className="prefs__note">{t("prefs.mutedHint")}</p>

      <Group label={t("prefs.rules")}>
        {s.rules.length === 0 ? (
          <Row kind="property" title={<span className="prefs__quiet">{t("prefs.rulesNone")}</span>} />
        ) : (
          s.rules.map((rule, index) => (
            <Row
              key={rule.id}
              kind="property"
              className="prefs__rule-row"
              title={
                <span className="prefs__rule">
                  <Select
                    size="sm"
                    aria-label={t("prefs.ruleKind", { n: index + 1 })}
                    value={rule.kind ?? ANY}
                    onValueChange={(value) => setRule(index, { kind: KINDS.find((kind) => kind === value) })}
                  >
                    <SelectItem value={ANY}>{t("prefs.anyKind")}</SelectItem>
                    {KINDS.map((kind) => (
                      <SelectItem key={kind} value={kind}>
                        {t(`kindName.${kind}`)}
                      </SelectItem>
                    ))}
                  </Select>
                  <Select
                    size="sm"
                    aria-label={t("prefs.ruleChannel", { n: index + 1 })}
                    value={rule.channelId ?? ANY}
                    onValueChange={(value) =>
                      setRule(index, { channelId: value === ANY ? undefined : value })
                    }
                  >
                    <SelectItem value={ANY}>{t("prefs.anyChannel")}</SelectItem>
                    {memberOf.map((channel) => (
                      <SelectItem key={channel.id} value={channel.id}>
                        #{channel.name}
                      </SelectItem>
                    ))}
                  </Select>
                  <span className="prefs__arrow">{t("prefs.goesTo")}</span>
                  <Select
                    size="sm"
                    aria-label={t("prefs.ruleTab", { n: index + 1 })}
                    value={rule.tab}
                    onValueChange={(value) =>
                      setRule(index, { tab: TABS.find((tab) => tab === value) ?? rule.tab })
                    }
                  >
                    {TABS.map((tab) => (
                      <SelectItem key={tab} value={tab}>
                        {t(`prefs.sort.${tab}`)}
                      </SelectItem>
                    ))}
                  </Select>
                </span>
              }
              trailing={
                <Button
                  size="sm"
                  variant="ghost"
                  icon={<Icon icon={Trash2} size="sm" />}
                  aria-label={t("prefs.ruleRemove", { n: index + 1 })}
                  onClick={() => set({ rules: s.rules.filter((_, at) => at !== index) })}
                />
              }
            />
          ))
        )}
        <GroupActions>
          <Button
            variant="quiet"
            disabled={s.rules.length >= MAX_RULES}
            onClick={() => set({ rules: [...s.rules, { id: crypto.randomUUID().slice(0, 12), tab: "fyi" }] })}
          >
            {t("prefs.ruleAdd")}
          </Button>
        </GroupActions>
      </Group>
      <p className="prefs__note">
        {s.rules.length >= MAX_RULES ? t("prefs.rulesFull", { max: MAX_RULES }) : t("prefs.rulesHint")}
      </p>

      {saveBar}
    </Screen>
  );
}

/** A rule with the patch applied; a field set back to "any" is dropped rather than kept undefined. */
function withRule(rule: NotificationRule, patch: Partial<NotificationRule>): NotificationRule {
  const next: NotificationRule = { ...rule, ...patch };
  for (const key of ["kind", "channelId", "agentId"] as const) if (next[key] === undefined) delete next[key];
  return next;
}
