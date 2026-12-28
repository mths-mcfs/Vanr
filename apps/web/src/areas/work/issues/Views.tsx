import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type {
  IssueColumn,
  IssueField,
  IssueFieldValue,
  IssueFilter,
  IssueFilterKey,
  IssueFilterRule,
  IssueView,
} from "@vanr/contract";
import {
  Button,
  Dialog,
  DialogContent,
  Field,
  Input,
  Menu,
  MenuContent,
  MenuItem,
  MenuLabel,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuTrigger,
  Select,
  SelectItem,
  Switch,
} from "@vanr/ui";
import { Eye, EyeOff, Plus, SlidersHorizontal, X } from "lucide-react";
import { useState } from "react";
import { useMessages } from "../../../i18n/react.tsx";
import {
  completeFilter,
  EMPTY_FILTER,
  FILTER_MAX_RULES,
  FIXED_KEYS,
  isGroup,
  noValue,
  opsFor,
  ruleCount,
  type ValueKind,
  valueKindOf,
} from "./filter.ts";
import {
  type Actors,
  PRIORITIES,
  STAGES,
  useColumnName,
  useConfigures,
  useMyId,
  useOutcome,
} from "./shared.tsx";

const VIEW_NAME_MAX = 60;
const FIELD_TEXT_MAX = 2000;
export const ALL_ISSUES = "all";

export const OWNERS = ["all", "mine", "people", "agents", "unassigned"] as const;
export type Owner = (typeof OWNERS)[number];

const numberIn = (text: string): number | null => {
  const number = Number(text.replace(",", "."));
  return text.trim() === "" || !Number.isFinite(number) ? null : number;
};

function NumberValue({
  label,
  value,
  onChange,
}: {
  label: string;
  value: number | null;
  onChange: (value: number | null) => void;
}) {
  const [text, setText] = useState(value === null ? "" : String(value));
  // A change from outside (another key, the rule cleared) replaces the text; the text's own number doesn't.
  if (numberIn(text) !== value) setText(value === null ? "" : String(value));
  return (
    <Input
      aria-label={label}
      inputMode="decimal"
      value={text}
      onChange={(event) => {
        setText(event.target.value);
        onChange(numberIn(event.target.value));
      }}
    />
  );
}

type Ctx = { fields: readonly IssueField[]; columns: readonly IssueColumn[]; actors: Actors };

function ValueInput({
  kind,
  ruleKey,
  value,
  onChange,
  ctx,
}: {
  kind: ValueKind;
  ruleKey: IssueFilterKey;
  value: IssueFieldValue | null | undefined;
  onChange: (value: IssueFieldValue | null) => void;
  ctx: Ctx;
}) {
  const t = useMessages("work");
  const columnName = useColumnName();
  const label = t("filter.value");
  const choose = (options: { value: string; label: string }[]) => (
    <Select
      aria-label={label}
      value={typeof value === "string" ? value : ""}
      placeholder={t("filter.pick")}
      onValueChange={onChange}
    >
      {options.map((option) => (
        <SelectItem key={option.value} value={option.value}>
          {option.label}
        </SelectItem>
      ))}
    </Select>
  );
  switch (kind) {
    case "stage":
      return choose(STAGES.map((stage) => ({ value: stage, label: t(`stage.${stage}`) })));
    case "column":
      return choose(ctx.columns.map((column) => ({ value: column.id, label: columnName(column) })));
    case "priority":
      return choose(PRIORITIES.map((level) => ({ value: level, label: t(`priority.${level}`) })));
    case "person":
      return choose(ctx.actors.people.map((person) => ({ value: person.id, label: person.name })));
    case "agent":
      return choose(ctx.actors.agents.map((agent) => ({ value: agent.id, label: agent.name })));
    case "select": {
      const field = ctx.fields.find((each) => `field:${each.id}` === ruleKey);
      return choose((field?.options ?? []).map((option) => ({ value: option.id, label: option.label })));
    }
    case "bool":
      return (
        <Select
          aria-label={label}
          value={value === true ? "yes" : value === false ? "no" : ""}
          placeholder={t("filter.pick")}
          onValueChange={(next) => onChange(next === "yes")}
        >
          <SelectItem value="yes">{t("filter.yes")}</SelectItem>
          <SelectItem value="no">{t("filter.no")}</SelectItem>
        </Select>
      );
    case "number":
      return (
        <NumberValue label={label} value={typeof value === "number" ? value : null} onChange={onChange} />
      );
    case "date":
      return (
        <Input
          aria-label={label}
          type="date"
          value={typeof value === "string" ? value : ""}
          onChange={(event) => onChange(event.target.value === "" ? null : event.target.value)}
        />
      );
    default:
      return (
        <Input
          aria-label={label}
          value={typeof value === "string" ? value : ""}
          maxLength={FIELD_TEXT_MAX}
          onChange={(event) => onChange(event.target.value)}
        />
      );
  }
}

function RuleRow({
  rule,
  onChange,
  onRemove,
  ctx,
}: {
  rule: IssueFilterRule;
  onChange: (rule: IssueFilterRule) => void;
  onRemove: () => void;
  ctx: Ctx;
}) {
  const t = useMessages("work");
  const kind = valueKindOf(rule.key, ctx.fields);
  return (
    <li className="work-filter__rule">
      <Select
        aria-label={t("filter.key")}
        value={rule.key}
        onValueChange={(key) => {
          onChange({ key, op: opsFor(valueKindOf(key, ctx.fields))[0] ?? "is", value: null });
        }}
      >
        {FIXED_KEYS.map((key) => (
          <SelectItem key={key} value={key}>
            {t(`filter.keys.${key}`)}
          </SelectItem>
        ))}
        {ctx.fields.map((field) => (
          <SelectItem key={field.id} value={`field:${field.id}`}>
            {field.name}
          </SelectItem>
        ))}
      </Select>
      <Select
        aria-label={t("filter.op")}
        value={rule.op}
        onValueChange={(value) => {
          const op = opsFor(kind).find((each) => each === value);
          if (op !== undefined) onChange({ ...rule, op, ...(noValue(op) && { value: null }) });
        }}
      >
        {opsFor(kind).map((op) => (
          <SelectItem key={op} value={op}>
            {t(`filter.ops.${op}`)}
          </SelectItem>
        ))}
      </Select>
      {!noValue(rule.op) && (
        <ValueInput
          kind={kind}
          ruleKey={rule.key}
          value={rule.value}
          onChange={(value) => onChange({ ...rule, value })}
          ctx={ctx}
        />
      )}
      <Button
        size="sm"
        variant="ghost"
        icon={<X size={14} />}
        aria-label={t("filter.remove")}
        onClick={onRemove}
      />
    </li>
  );
}

export function FilterBuilder({
  filter,
  onChange,
  ctx,
  depth = 1,
  total,
}: {
  filter: IssueFilter;
  onChange: (filter: IssueFilter) => void;
  ctx: Ctx;
  depth?: number;
  total?: number;
}) {
  const t = useMessages("work");
  const set = (at: number, rule: IssueFilterRule | IssueFilter | null) =>
    onChange({
      ...filter,
      rules:
        rule === null
          ? filter.rules.filter((_, index) => index !== at)
          : filter.rules.map((each, index) => (index === at ? rule : each)),
    });
  const count = total ?? ruleCount(filter);
  const full = count >= FILTER_MAX_RULES;
  const blank: IssueFilterRule = { key: "status", op: "is", value: null };
  return (
    <div className={depth > 1 ? "work-filter work-filter--nested" : "work-filter"}>
      <Select
        className="work-filter__match"
        aria-label={t("filter.match")}
        value={filter.match}
        onValueChange={(match) => onChange({ ...filter, match: match === "any" ? "any" : "all" })}
      >
        {(["all", "any"] as const).map((match) => (
          <SelectItem key={match} value={match}>
            {t(`filter.match.${match}`)}
          </SelectItem>
        ))}
      </Select>
      <ul className="work-filter__rules">
        {filter.rules.map((rule, at) =>
          isGroup(rule) ? (
            // biome-ignore lint/suspicious/noArrayIndexKey: a rule has no id; its place is what it is
            <li key={at} className="work-filter__rule work-filter__rule--group">
              <FilterBuilder
                filter={rule}
                onChange={(group) => set(at, group)}
                ctx={ctx}
                depth={depth + 1}
                total={count}
              />
              <Button
                size="sm"
                variant="ghost"
                icon={<X size={14} />}
                aria-label={t("filter.removeGroup")}
                onClick={() => set(at, null)}
              />
            </li>
          ) : (
            <RuleRow
              // biome-ignore lint/suspicious/noArrayIndexKey: a rule has no id; its place is what it is
              key={at}
              rule={rule}
              onChange={(next) => set(at, next)}
              onRemove={() => set(at, null)}
              ctx={ctx}
            />
          ),
        )}
      </ul>
      <div className="work-actions work-actions--start">
        <Button
          size="sm"
          variant="secondary"
          icon={<Plus size={14} />}
          disabled={full}
          onClick={() => onChange({ ...filter, rules: [...filter.rules, blank] })}
        >
          {t("filter.addRule")}
        </Button>
        {depth === 1 && (
          <Button
            size="sm"
            variant="secondary"
            icon={<Plus size={14} />}
            disabled={full}
            onClick={() =>
              onChange({
                ...filter,
                rules: [...filter.rules, { match: filter.match === "all" ? "any" : "all", rules: [blank] }],
              })
            }
          >
            {t("filter.addGroup")}
          </Button>
        )}
      </div>
    </div>
  );
}

export function ViewMenu({
  workspaceId,
  viewId,
  onView,
  filter,
  onFilter,
  owner,
  onOwner,
  showCanceled,
  onShowCanceled,
  ctx,
}: {
  workspaceId: string;
  viewId: string;
  onView: (viewId: string) => void;
  filter: IssueFilter;
  onFilter: (filter: IssueFilter) => void;
  owner: Owner;
  onOwner: (owner: Owner) => void;
  showCanceled: boolean;
  onShowCanceled: (show: boolean) => void;
  ctx: Ctx;
}) {
  const t = useMessages("work");
  const common = useMessages("common");
  const outcome = useOutcome();
  const me = useMyId();
  const admin = useConfigures(workspaceId);
  const views = useApiQuery("listIssueViews", { workspaceId });
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [shared, setShared] = useState(false);
  const invalidates = () => [{ method: "listIssueViews" as const, args: { workspaceId } }];
  const add = useApiMutation("createIssueView", { invalidates, onError: (error) => outcome.failed(error) });
  const change = useApiMutation("updateIssueView", {
    invalidates,
    onError: (error) => outcome.failed(error),
  });
  const remove = useApiMutation("deleteIssueView", {
    invalidates,
    onError: (error) => outcome.failed(error),
  });
  const active = views.data?.find((view) => view.id === viewId) ?? null;
  const mine = active?.createdBy === me;
  const count = ruleCount(completeFilter(filter));

  const pick = (id: string) => {
    onView(id);
    const view = views.data?.find((each: IssueView) => each.id === id);
    onFilter(view === undefined ? EMPTY_FILTER : view.filter);
  };
  const applied = active?.name ?? (count > 0 ? t("filter.titleCount", { count }) : t("views.all"));
  const label = owner === "all" ? applied : `${applied} · ${t(`tracker.owner.${owner}`)}`;

  return (
    <>
      <Menu>
        <MenuTrigger asChild>
          <Button variant="quiet" icon={<SlidersHorizontal size={16} />} className="work-bar__views">
            {label}
          </Button>
        </MenuTrigger>
        <MenuContent align="end" className="work-views">
          <MenuLabel>{t("views.label")}</MenuLabel>
          <MenuRadioGroup value={viewId} onValueChange={pick}>
            <MenuRadioItem value={ALL_ISSUES}>{t("views.all")}</MenuRadioItem>
            {(views.data ?? []).map((view) => (
              <MenuRadioItem key={view.id} value={view.id}>
                {view.shared ? `${view.name} · ${t("views.sharedTag")}` : view.name}
              </MenuRadioItem>
            ))}
          </MenuRadioGroup>
          <MenuSeparator />
          <MenuLabel>{t("tracker.owner")}</MenuLabel>
          <MenuRadioGroup
            value={owner}
            onValueChange={(value) => onOwner(OWNERS.find((each) => each === value) ?? "all")}
          >
            {OWNERS.map((each) => (
              <MenuRadioItem key={each} value={each}>
                {t(`tracker.owner.${each}`)}
              </MenuRadioItem>
            ))}
          </MenuRadioGroup>
          <MenuSeparator />
          <MenuItem icon={<SlidersHorizontal size={16} />} onSelect={() => setOpen(true)}>
            {t("filter.edit")}
          </MenuItem>
          {count > 0 && (
            <MenuItem icon={<X size={16} />} onSelect={() => pick(ALL_ISSUES)}>
              {t("filter.clear")}
            </MenuItem>
          )}
          <MenuItem
            icon={showCanceled ? <EyeOff size={16} /> : <Eye size={16} />}
            onSelect={() => onShowCanceled(!showCanceled)}
          >
            {showCanceled ? t("tracker.hideCanceled") : t("tracker.showCanceled")}
          </MenuItem>
        </MenuContent>
      </Menu>
      {open && (
        <Dialog open onOpenChange={(next) => !next && setOpen(false)}>
          <DialogContent
            size="lg"
            title={active === null ? t("filter.title") : active.name}
            closeLabel={common("action.close")}
            footer={
              <>
                {active !== null && (mine || (active.shared && admin)) && (
                  <Button
                    variant="danger"
                    loading={remove.isPending}
                    onClick={() =>
                      remove.mutate({ workspaceId, viewId: active.id }, { onSuccess: () => pick(ALL_ISSUES) })
                    }
                  >
                    {t("views.delete")}
                  </Button>
                )}
                {active !== null && mine && (
                  <Button
                    variant="secondary"
                    loading={change.isPending}
                    onClick={() =>
                      change.mutate(
                        { workspaceId, viewId: active.id, body: { filter: completeFilter(filter) } },
                        { onSuccess: () => setOpen(false) },
                      )
                    }
                  >
                    {t("views.update")}
                  </Button>
                )}
                <Button variant="primary" onClick={() => setOpen(false)}>
                  {t("filter.apply")}
                </Button>
              </>
            }
          >
            <FilterBuilder filter={filter} onChange={onFilter} ctx={ctx} />
            <form
              className="work-views__save"
              onSubmit={(event) => {
                event.preventDefault();
                if (name.trim() === "" || count === 0) return;
                add.mutate(
                  { workspaceId, body: { name: name.trim(), filter: completeFilter(filter), shared } },
                  {
                    onSuccess: (view) => {
                      onView(view.id);
                      setName("");
                      setOpen(false);
                      outcome.done(t("views.saved", { name: view.name }));
                    },
                  },
                );
              }}
            >
              <Field label={t("views.saveAs")}>
                <Input
                  value={name}
                  maxLength={VIEW_NAME_MAX}
                  onChange={(event) => setName(event.target.value)}
                />
              </Field>
              <Switch label={t("views.shared")} checked={shared} onCheckedChange={setShared} />
              <Button type="submit" disabled={name.trim() === "" || count === 0} loading={add.isPending}>
                {t("views.save")}
              </Button>
            </form>
          </DialogContent>
        </Dialog>
      )}
    </>
  );
}
