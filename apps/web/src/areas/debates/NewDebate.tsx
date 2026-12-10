// Starting a debate, a sub-view of the list (`?view=new`): the question and its goal, the table (sectors
// first, in the order picked, each from its own official policies, then the people; the Principal Agent
// sums it up), each seat's role, and how it runs: what comes out of it, the rounds of challenge, the style,
// a deadline, the possible answers and a spending cap. Before starting, the most it can cost. It opens on
// the debate's own page.
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type { CreateDebateBody, DebateFormat, DebateRole, DebateStyle } from "@vanr/contract";
import {
  Button,
  Field,
  Group,
  Input,
  Row,
  Screen,
  Select,
  SelectItem,
  SwitchRow,
  Textarea,
  useToast,
} from "@vanr/ui";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { AppLink, useGo } from "../../app/navigation.tsx";
import { useErrorMessage } from "../../app/screens.tsx";
import { useMessages } from "../../i18n/react.tsx";
import { useClock } from "../../platform/clock.tsx";
import { BackLink, TextRow } from "./parts.tsx";
import {
  CAP_MAX,
  CAP_MIN,
  charCount,
  type Directory,
  GOAL_MAX,
  type ListState,
  OPTION_MAX,
  OPTIONS_MAX,
  OPTIONS_MIN,
  QUESTION_MAX,
  ROUND_CHOICES,
  SEATS_MAX,
  SECTORS_MAX,
  useMe,
  useMoney,
  useOnce,
  useSeesSpend,
} from "./shared.tsx";

const FORMATS = ["decision", "plan"] as const satisfies readonly DebateFormat[];
const STYLES = ["standard", "calibrated"] as const satisfies readonly DebateStyle[];
/** A sector or a person debates or plays devil's advocate; the checker is an agent's role only. */
const SEAT_ROLES = ["debater", "devil"] as const satisfies readonly DebateRole[];
/** The workspace's own number of rounds: one round of challenge at most, so the estimate takes one. */
const DEFAULT_ROUNDS = "default";
const DEFAULT_ESTIMATE_ROUNDS = 1;

/** The answers as typed, one per line: trimmed, blank lines dropped, repeats dropped. */
export function optionsOf(text: string): string[] {
  return [...new Set(text.split("\n").map((line) => line.trim()))].filter((line) => line !== "");
}

/** The answers the server takes: none, or 2 to 8, each within its length. Never cut to fit. */
export const optionsFit = (options: readonly string[]) =>
  options.length === 0 ||
  (options.length >= OPTIONS_MIN &&
    options.length <= OPTIONS_MAX &&
    options.every((option) => charCount(option) <= OPTION_MAX));

/** Toggles an id in a picking order: added at the end, or taken out. */
const toggle = (list: readonly string[], id: string, on: boolean) =>
  on ? (list.includes(id) ? [...list] : [...list, id]) : list.filter((each) => each !== id);

export function NewDebate({
  workspaceId,
  directory,
  runs,
}: {
  workspaceId: string;
  directory: Directory;
  /** Shows the settings of how it runs (`&runs=1`) instead of the question and the table. */
  runs: boolean;
}) {
  const t = useMessages("debates");
  const common = useMessages("common");
  const describe = useErrorMessage("debates");
  const toast = useToast();
  const go = useGo();
  const clock = useClock();
  const me = useMe(workspaceId);
  const seesSpend = useSeesSpend(workspaceId);
  const money = useMoney();
  const once = useOnce();
  const shell = useMessages("shell");
  const onClose = () => void go("debates", { workspaceId }, { search: {} });

  const [question, setQuestion] = useState("");
  const [goal, setGoal] = useState("");
  const [format, setFormat] = useState<DebateFormat>("decision");
  const [style, setStyle] = useState<DebateStyle>("standard");
  const [roles, setRoles] = useState<Record<string, DebateRole>>({});
  const [rounds, setRounds] = useState<string>(DEFAULT_ROUNDS);
  const [deadline, setDeadline] = useState("");
  const [optionText, setOptionText] = useState("");
  const [cap, setCap] = useState("");
  const [pickedSectors, setSectorIds] = useState<string[]>([]);
  const [pickedPeople, setUserIds] = useState<string[]>([]);
  // A pick whose sector or person left the lists while the form was open (archived, removed) leaves the
  // table: it counts nowhere, it is forgotten (it doesn't come back picked), and the form says so.
  const sectorIds = pickedSectors.filter((id) => directory.sectors.some((sector) => sector.id === id));
  const userIds = pickedPeople.filter((id) => directory.people.some((person) => person.id === id));
  const [dropped, setDropped] = useState<string[]>([]);
  const names = useRef(new Map<string, string>());
  for (const each of [...directory.sectors, ...directory.people]) names.current.set(each.id, each.name);
  const sectorsReady = directory.sectorsState.status === "ready";
  const peopleReady = directory.peopleState.status === "ready";
  useEffect(() => {
    const goneSectors = sectorsReady ? pickedSectors.filter((id) => !sectorIds.includes(id)) : [];
    const gonePeople = peopleReady ? pickedPeople.filter((id) => !userIds.includes(id)) : [];
    if (goneSectors.length === 0 && gonePeople.length === 0) return;
    if (goneSectors.length > 0) setSectorIds(sectorIds);
    if (gonePeople.length > 0) setUserIds(userIds);
    setDropped([...goneSectors, ...gonePeople].map((id) => names.current.get(id) ?? t("someone")));
  }, [sectorIds, sectorsReady, peopleReady, pickedSectors, pickedPeople, t, userIds]);

  const options = optionsOf(optionText);
  const optionsBad = !optionsFit(options);
  const capValue = cap.trim() === "" ? null : Number(cap.replace(",", "."));
  const capBad = capValue !== null && !(capValue >= CAP_MIN && capValue <= CAP_MAX);
  const deadlineAt = deadline === "" ? null : new Date(deadline);
  const deadlineBad =
    deadlineAt !== null && (Number.isNaN(deadlineAt.getTime()) || deadlineAt.getTime() <= clock.now());
  const roundCount = rounds === DEFAULT_ROUNDS ? null : Number(rounds);
  const seats = sectorIds.length + userIds.length;
  const roleOf = (key: string): DebateRole => roles[key] ?? "debater";
  const noDebater = sectorIds.length > 0 && sectorIds.every((id) => roleOf(`sector:${id}`) !== "debater");
  const pickedRoles = [
    ...sectorIds.map((id) => ({ speaker: { type: "sector" as const, id }, role: roleOf(`sector:${id}`) })),
    ...userIds.map((id) => ({ speaker: { type: "person" as const, id }, role: roleOf(`person:${id}`) })),
  ].filter((each) => each.role !== "debater");

  const estimate = useApiQuery(
    "estimateDebate",
    {
      workspaceId,
      query: { agentIds: [], sectorIds, rounds: roundCount ?? DEFAULT_ESTIMATE_ROUNDS, format },
    },
    // No placeholder: a figure for another table never shows as this one's while the new one loads.
    { enabled: sectorIds.length > 0 },
  );
  const create = useApiMutation("createDebate", {
    invalidates: () => [{ method: "listDebates", args: { workspaceId } }],
  });
  const ready =
    question.trim() !== "" &&
    sectorIds.length > 0 &&
    // A pick can come back to the lists after a replacement was chosen: the table may then be over.
    sectorIds.length <= SECTORS_MAX &&
    seats <= SEATS_MAX &&
    !optionsBad &&
    !capBad &&
    !deadlineBad &&
    !noDebater &&
    !create.isPending;

  const submit = () => {
    if (!ready) return;
    const title = question.trim();
    const body: CreateDebateBody = {
      title,
      goal: goal.trim() === "" ? title : goal.trim(),
      format,
      agentIds: [],
      sectorIds,
      // The order of picking is the order of speaking: the sectors first, then the people.
      speakers: [
        ...sectorIds.map((id) => ({ type: "sector" as const, id })),
        ...userIds.map((id) => ({ type: "person" as const, id })),
      ],
      ...(userIds.length > 0 && { userIds }),
      ...(roundCount !== null && { rounds: roundCount }),
      ...(deadlineAt !== null && { deadline: deadlineAt.toISOString() }),
      ...(options.length > 0 && { options }),
      ...(capValue !== null && { spendCapPercent: capValue }),
      ...(style !== "standard" && { style }),
      ...(pickedRoles.length > 0 && { roles: pickedRoles }),
    };
    // Two clicks before the button greys out would open two debates, each spending model calls.
    once((done) =>
      create.mutate(
        { workspaceId, body },
        {
          onSettled: done,
          onSuccess: (debate) => {
            toast.push({ tone: "success", title: t("start.started") });
            void go("debate", { workspaceId, debateId: debate.id }, { replace: true });
          },
        },
      ),
    );
  };

  const order = (list: readonly string[], id: string, offset: number) => {
    const at = list.indexOf(id);
    return at < 0 ? null : offset + at + 1;
  };
  const seatName = (name: string, at: number | null) =>
    at === null ? name : t("start.seat", { order: at, name });

  const estimateText =
    estimate.data === undefined
      ? null
      : (() => {
          const shown = seesSpend ? money(estimate.data.upToUsd) : null;
          return shown === null
            ? t("start.estimate.calls", { count: estimate.data.calls })
            : t("start.estimate.money", { count: estimate.data.calls, money: shown });
        })();
  const runsBad = optionsBad || capBad || deadlineBad;
  const runsSummary = t("start.runs.summary", {
    format: t(`start.format.${format}`),
    rounds:
      rounds === DEFAULT_ROUNDS
        ? t("start.runs.rounds.default")
        : rounds === "0"
          ? t("start.runs.rounds.vote")
          : t("start.runs.rounds.count", { count: Number(rounds) }),
  });
  const seatRows = [
    ...sectorIds.map((id) => ({ key: `sector:${id}`, id })),
    ...userIds.map((id) => ({ key: `person:${id}`, id })),
  ];

  return (
    <Screen width="narrow" className="debates">
      {runs ? (
        <BackLink route="debates" params={{ workspaceId }} search={{ view: "new" }}>
          {t("start.title")}
        </BackLink>
      ) : (
        <BackLink route="debates" params={{ workspaceId }}>
          {shell("route.debates")}
        </BackLink>
      )}
      <form
        id="debate-new"
        className="debate-new"
        aria-label={t("start.title")}
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        {runs ? (
          <Group label={t("start.runs")}>
            <Row
              kind="property"
              title={t("start.format")}
              value={
                <Select
                  aria-label={t("start.format")}
                  value={format}
                  onValueChange={(value) => setFormat(FORMATS.find((each) => each === value) ?? "decision")}
                >
                  {FORMATS.map((each) => (
                    <SelectItem key={each} value={each}>
                      {t(`start.format.${each}`)}
                    </SelectItem>
                  ))}
                </Select>
              }
            />
            <Row
              kind="property"
              title={t("start.rounds")}
              value={
                <Select aria-label={t("start.rounds")} value={rounds} onValueChange={setRounds}>
                  <SelectItem value={DEFAULT_ROUNDS}>{t("start.rounds.default")}</SelectItem>
                  <SelectItem value="0">{t("start.rounds.vote")}</SelectItem>
                  {ROUND_CHOICES.map((count) => (
                    <SelectItem key={count} value={String(count)}>
                      {t("start.rounds.count", { count })}
                    </SelectItem>
                  ))}
                </Select>
              }
            />
            <Row
              kind="property"
              title={t("start.style")}
              detail={t("start.style.hint")}
              value={
                <Select
                  aria-label={t("start.style")}
                  value={style}
                  onValueChange={(value) => setStyle(STYLES.find((each) => each === value) ?? "standard")}
                >
                  {STYLES.map((each) => (
                    <SelectItem key={each} value={each}>
                      {t(`start.style.${each}`)}
                    </SelectItem>
                  ))}
                </Select>
              }
            />
            <div className="debate-field">
              <Field label={t("start.deadline")} error={deadlineBad ? t("start.deadline.past") : undefined}>
                <Input
                  type="datetime-local"
                  value={deadline}
                  onChange={(event) => setDeadline(event.target.value)}
                />
              </Field>
            </div>
            <div className="debate-field">
              <Field
                label={t("start.options")}
                hint={t("start.options.hint")}
                error={optionsBad ? t("start.options.bad") : undefined}
              >
                <Textarea
                  rows={3}
                  value={optionText}
                  onChange={(event) => setOptionText(event.target.value)}
                />
              </Field>
            </div>
            <div className="debate-field">
              <Field
                label={t("start.cap")}
                hint={t("start.cap.hint")}
                error={capBad ? t("start.cap.bad") : undefined}
              >
                <Input
                  inputMode="decimal"
                  value={cap}
                  maxLength={6}
                  onChange={(event) => setCap(event.target.value)}
                />
              </Field>
            </div>
          </Group>
        ) : (
          <>
            <Group label={t("start.title")}>
              <div className="debate-field">
                <Field label={t("start.question")} hint={t("start.question.hint")} required>
                  <Input
                    value={question}
                    maxLength={QUESTION_MAX}
                    autoFocus
                    onChange={(event) => setQuestion(event.target.value)}
                  />
                </Field>
              </div>
              <div className="debate-field">
                <Field label={t("start.goal")} hint={t("start.goal.hint")}>
                  <Textarea
                    rows={3}
                    value={goal}
                    maxLength={GOAL_MAX}
                    onChange={(event) => setGoal(event.target.value)}
                  />
                </Field>
              </div>
            </Group>

            <SeatPicker
              legend={t("start.sectors")}
              hint={t("start.sectors.hint")}
              state={directory.sectorsState}
              failed={t("start.sectors.failed")}
              onRetry={directory.retry}
              empty={directory.sectors.length === 0 ? t("start.sectors.none") : null}
            >
              {directory.sectors.map((sector) => {
                const picked = sectorIds.includes(sector.id);
                return (
                  <SwitchRow
                    key={sector.id}
                    title={seatName(sector.name, order(sectorIds, sector.id, 0))}
                    checked={picked}
                    disabled={!picked && (sectorIds.length >= SECTORS_MAX || seats >= SEATS_MAX)}
                    onCheckedChange={(on) => setSectorIds(toggle(sectorIds, sector.id, on))}
                  />
                );
              })}
            </SeatPicker>
            <SeatPicker
              legend={t("start.people")}
              hint={t("start.people.hint")}
              state={directory.peopleState}
              failed={t("start.people.failed")}
              onRetry={directory.retry}
              empty={null}
            >
              {directory.people.map((person) => {
                const picked = userIds.includes(person.id);
                const name = person.id === me.id ? t("start.you", { name: person.name }) : person.name;
                return (
                  <SwitchRow
                    key={person.id}
                    title={seatName(name, order(userIds, person.id, sectorIds.length))}
                    checked={picked}
                    disabled={!picked && seats >= SEATS_MAX}
                    onCheckedChange={(on) => setUserIds(toggle(userIds, person.id, on))}
                  />
                );
              })}
            </SeatPicker>

            {seats > 0 && (
              <Group label={t("start.roles")}>
                <TextRow tone="muted">{t("start.roles.hint")}</TextRow>
                {seatRows.map(({ key, id }) => {
                  const name = names.current.get(id) ?? t("someone");
                  return (
                    <Row
                      key={key}
                      kind="property"
                      title={name}
                      value={
                        <Select
                          aria-label={t("start.roleOf", { name })}
                          value={roleOf(key)}
                          onValueChange={(value) =>
                            setRoles((all) => ({
                              ...all,
                              [key]: SEAT_ROLES.find((each) => each === value) ?? "debater",
                            }))
                          }
                        >
                          {SEAT_ROLES.map((each) => (
                            <SelectItem key={each} value={each}>
                              {t(`role.${each}`)}
                            </SelectItem>
                          ))}
                        </Select>
                      }
                    />
                  );
                })}
                {noDebater && (
                  <TextRow tone="danger" role="alert">
                    {t("start.roles.noDebater")}
                  </TextRow>
                )}
              </Group>
            )}

            <Group>
              <Row
                title={t("start.runs")}
                value={runsBad ? t("start.runs.fix") : runsSummary}
                valueTone={runsBad ? "decision" : "muted"}
                link={
                  <AppLink route="debates" params={{ workspaceId }} search={{ view: "new", runs: "1" }} />
                }
              />
            </Group>
          </>
        )}

        {dropped.length > 0 && (
          <p className="debates__note" role="status">
            {t("start.dropped", { count: dropped.length, names: dropped.join(", ") })}
          </p>
        )}
        {create.isError && (
          <p className="debates__note" data-tone="danger" role="alert">
            {describe(create.error)}
          </p>
        )}
        <div className="debate-new__foot">
          <EstimateNote
            picked={sectorIds.length > 0}
            state={
              estimate.data !== undefined
                ? "ready"
                : estimate.isError
                  ? "failed"
                  : estimate.isFetching
                    ? "loading"
                    : "idle"
            }
            text={estimateText}
          />
          <Button variant="quiet" onClick={onClose}>
            {common("action.cancel")}
          </Button>
          <Button variant="primary" type="submit" disabled={!ready} loading={create.isPending}>
            {t("start.submit")}
          </Button>
        </div>
      </form>
    </Screen>
  );
}

/** The sectors or the people to seat, one switch each, once their list is there. */
function SeatPicker({
  legend,
  hint,
  state,
  failed,
  onRetry,
  empty,
  children,
}: {
  legend: string;
  hint: string;
  state: ListState;
  failed: string;
  onRetry: () => void;
  empty: string | null;
  children: ReactNode;
}) {
  const common = useMessages("common");
  const describe = useErrorMessage("debates");
  return (
    <Group label={legend}>
      <TextRow tone="muted">{hint}</TextRow>
      {state.status === "loading" ? (
        <TextRow tone="muted" role="status">
          {common("state.loading")}
        </TextRow>
      ) : state.status === "failed" ? (
        <div className="debate-text" data-tone="danger" role="alert">
          <div className="debate-text__body">
            <span>{failed}</span>: {describe(state.error)}
          </div>
          <Button size="sm" variant="quiet" onClick={onRetry}>
            {common("action.retry")}
          </Button>
        </div>
      ) : empty !== null ? (
        <TextRow tone="muted">{empty}</TextRow>
      ) : (
        children
      )}
    </Group>
  );
}

function EstimateNote({
  picked,
  state,
  text,
}: {
  picked: boolean;
  state: "idle" | "loading" | "failed" | "ready";
  text: string | null;
}) {
  const t = useMessages("debates");
  const shown = !picked
    ? t("start.estimate.pick")
    : state === "ready" && text !== null
      ? text
      : state === "failed"
        ? t("start.estimate.failed")
        : t("start.estimate.loading");
  return (
    <p className="debate-new__estimate" role="status">
      {shown}
    </p>
  );
}
