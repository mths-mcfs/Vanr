import { ChevronRight } from "lucide-react";
import {
  Children,
  cloneElement,
  createContext,
  type HTMLAttributes,
  isValidElement,
  type MouseEventHandler,
  type ReactElement,
  type ReactNode,
  type Ref,
  useContext,
  useId,
} from "react";
import { cx } from "../internal/cx.ts";
import { SwitchControl } from "./Choice.tsx";
import { joinIds } from "./Field.tsx";
import { Icon } from "./Icon.tsx";

export type ScreenWidth = "narrow" | "default" | "wide" | "full";

export type ScreenProps = HTMLAttributes<HTMLDivElement> & {
  ref?: Ref<HTMLDivElement>;
  width?: ScreenWidth;
};

export function Screen({ width = "default", className, ...props }: ScreenProps) {
  return <div {...props} className={cx("vr-screen", `vr-screen--${width}`, className)} />;
}

const LIST_ROW = Symbol.for("vanr.listRow");

function markListRow<T extends object>(component: T): T {
  Object.defineProperty(component, LIST_ROW, { value: true });
  return component;
}

function isListRow(node: ReactNode): boolean {
  if (!isValidElement(node)) return false;
  const type: unknown = node.type;
  return (typeof type === "function" || typeof type === "object") && type !== null
    ? Reflect.get(type, LIST_ROW) === true
    : false;
}

const InList = createContext(false);

export type GroupLabelProps = HTMLAttributes<HTMLHeadingElement> & {
  as?: "h2" | "h3" | "h4" | "p";
};

export function GroupLabel({ as: Tag = "h2", className, ...props }: GroupLabelProps) {
  return <Tag {...props} className={cx("vr-group-label", className)} />;
}

export type GroupProps = HTMLAttributes<HTMLElement> & {
  label?: ReactNode;
  list?: boolean;
};

export function Group({ label, list, children, className, ...props }: GroupProps) {
  const labelId = useId();
  const asList = list ?? Children.toArray(children).every(isListRow);
  const named = label !== undefined && label !== null && label !== false;
  const Tag = asList ? "ul" : "div";
  const box = (
    <Tag
      {...props}
      // Explicit role="list" preserves list semantics in Safari with list-style: none.
      role={asList ? "list" : named ? "group" : props.role}
      aria-labelledby={named ? joinIds(labelId, props["aria-labelledby"]) : props["aria-labelledby"]}
      className={cx("vr-group", className)}
    >
      <InList.Provider value={asList}>{children}</InList.Provider>
    </Tag>
  );
  if (!named) return box;
  return (
    <>
      <GroupLabel id={labelId}>{label}</GroupLabel>
      {box}
    </>
  );
}

export type RowValueTone = "muted" | "strong" | "decision";

type RowAction = {
  link?: ReactElement;
  onClick?: MouseEventHandler<HTMLButtonElement>;
  disabled?: boolean;
};

type Trailing = ReactNode | "chevron";

function resolveTrailing(trailing: Trailing | undefined, link: ReactElement | undefined): Trailing {
  if (trailing !== undefined) return trailing;
  return link !== undefined ? "chevron" : null;
}

const shows = (node: Trailing) => node !== null && node !== false;

function linkRow(link: ReactElement, className: string, trailing: boolean, content: ReactNode): ReactElement {
  const element = link as ReactElement<Record<string, unknown>>;
  const own = typeof element.props.className === "string" ? element.props.className : undefined;
  return cloneElement(element, {
    className: cx(className, own),
    "data-interactive": true,
    "data-trailing": trailing || undefined,
    children: content,
  });
}

export type RowProps = RowAction & {
  title: ReactNode;
  detail?: ReactNode;
  value?: ReactNode;
  valueTone?: RowValueTone;
  leading?: ReactNode;
  trailing?: Trailing;
  kind?: "item" | "property";
  className?: string;
};

export function Row({
  title,
  detail,
  value,
  valueTone = "muted",
  leading,
  trailing,
  kind = "item",
  link,
  onClick,
  disabled,
  className,
}: RowProps) {
  const inList = useContext(InList);
  const end = resolveTrailing(trailing, link);
  const hasEnd = shows(end);
  const content = (
    <>
      {leading !== undefined && <span className="vr-row__leading">{leading}</span>}
      <span className="vr-row__title">{title}</span>
      {detail !== undefined && <span className="vr-row__detail">{detail}</span>}
      {value !== undefined && (
        <span className="vr-row__value" data-tone={valueTone}>
          {value}
        </span>
      )}
      {end === "chevron" ? (
        <Icon icon={ChevronRight} className="vr-row__chevron" />
      ) : (
        hasEnd && <span className="vr-row__trailing">{end}</span>
      )}
    </>
  );
  const classes = cx("vr-row", `vr-row--${kind}`, className);
  const Item = inList ? "li" : "div";
  if (link === undefined && onClick === undefined)
    return (
      <Item className={cx("vr-row", `vr-row--${kind}`, className)} data-trailing={hasEnd || undefined}>
        {content}
      </Item>
    );
  const row =
    link !== undefined ? (
      linkRow(link, classes, hasEnd, content)
    ) : (
      <button
        type="button"
        className={cx("vr-row", `vr-row--${kind}`, className)}
        data-interactive
        data-trailing={hasEnd || undefined}
        onClick={onClick}
        disabled={disabled}
      >
        {content}
      </button>
    );
  return inList ? <li className="vr-group__item">{row}</li> : row;
}

export type SwitchRowProps = {
  title: ReactNode;
  detail?: ReactNode;
  checked?: boolean;
  defaultChecked?: boolean;
  onCheckedChange?: (checked: boolean) => void;
  disabled?: boolean;
  name?: string;
  value?: string;
  id?: string;
  "aria-describedby"?: string;
  className?: string;
};

export function SwitchRow({ title, detail, className, id, ...props }: SwitchRowProps) {
  const inList = useContext(InList);
  const generated = useId();
  const controlId = id ?? `${generated}-control`;
  const detailId = `${generated}-detail`;
  const Item = inList ? "li" : "div";
  return (
    <Item
      className={cx("vr-row", "vr-row--property", "vr-row--switch", className)}
      data-trailing
      data-disabled={props.disabled || undefined}
    >
      <label className="vr-row__title" htmlFor={controlId}>
        {title}
      </label>
      {detail !== undefined && (
        <span className="vr-row__detail" id={detailId}>
          {detail}
        </span>
      )}
      <span className="vr-row__trailing">
        <SwitchControl
          {...props}
          id={controlId}
          aria-describedby={joinIds(props["aria-describedby"], detail !== undefined && detailId)}
        />
      </span>
    </Item>
  );
}

export type IdentityRowProps = RowAction & {
  tile: ReactNode;
  name: ReactNode;
  description?: ReactNode;
  nameAs?: "h1" | "h2" | "h3" | "p";
  value?: ReactNode;
  valueTone?: RowValueTone;
  trailing?: Trailing;
  className?: string;
};

export function IdentityRow({
  tile,
  name,
  description,
  nameAs = "h2",
  value,
  valueTone = "muted",
  trailing,
  link,
  onClick,
  disabled,
  className,
}: IdentityRowProps) {
  const inList = useContext(InList);
  const end = resolveTrailing(trailing, link);
  const hasEnd = shows(end);
  const Name = link === undefined && onClick !== undefined ? "span" : nameAs;
  const content = (
    <>
      {tile}
      <span className="vr-identity__text">
        <Name className="vr-identity__name">{name}</Name>
        {description !== undefined && <span className="vr-identity__description">{description}</span>}
      </span>
      {value !== undefined && (
        <span className="vr-identity__value" data-tone={valueTone}>
          {value}
        </span>
      )}
      {end === "chevron" ? (
        <Icon icon={ChevronRight} className="vr-identity__chevron" />
      ) : (
        hasEnd && <span className="vr-identity__trailing">{end}</span>
      )}
    </>
  );
  const Item = inList ? "li" : "div";
  if (link === undefined && onClick === undefined)
    return (
      <Item className={cx("vr-identity", className)} data-trailing={hasEnd || undefined}>
        {content}
      </Item>
    );
  const row =
    link !== undefined ? (
      linkRow(link, cx("vr-identity", className), hasEnd, content)
    ) : (
      <button
        type="button"
        className={cx("vr-identity", className)}
        data-interactive
        data-trailing={hasEnd || undefined}
        onClick={onClick}
        disabled={disabled}
      >
        {content}
      </button>
    );
  return inList ? <li className="vr-group__item">{row}</li> : row;
}

export type GroupActionsProps = HTMLAttributes<HTMLElement>;

export function GroupActions({ className, ...props }: GroupActionsProps) {
  const Item = useContext(InList) ? "li" : "div";
  return <Item {...props} className={cx("vr-group-actions", className)} />;
}

markListRow(Row);
markListRow(SwitchRow);
