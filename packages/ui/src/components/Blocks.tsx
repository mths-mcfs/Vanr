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

// The block language every screen is built with: a Screen column holds Groups, a Group is a raised
// box of rows (Row, SwitchRow, IdentityRow) that may end in GroupActions. Styles: blocks.css.

/* ---------- Screen ---------- */

/** narrow: 680px, conversations and forms. default: 760px, lists. wide and full: real tables,
 *  boards and calendars only. */
export type ScreenWidth = "narrow" | "default" | "wide" | "full";

export type ScreenProps = HTMLAttributes<HTMLDivElement> & {
  ref?: Ref<HTMLDivElement>;
  width?: ScreenWidth;
};

/**
 * The content column of a screen inside the sheet: centered, with the first block 40px from the
 * top. It has no title slot on purpose: a screen about one thing opens with an IdentityRow, and a
 * list screen opens with its first group. Not for content outside the sheet (dialogs, panels).
 */
export function Screen({ width = "default", className, ...props }: ScreenProps) {
  return <div {...props} className={cx("vr-screen", `vr-screen--${width}`, className)} />;
}

/* ---------- Group ---------- */

const LIST_ROW = Symbol.for("vanr.listRow");

/** Marks a component whose element is one line of a list group. */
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

/** Whether the group around a row rendered as a list, so the row renders as (or in) its item. */
const InList = createContext(false);

export type GroupLabelProps = HTMLAttributes<HTMLHeadingElement> & {
  /** The heading level in the screen's outline. A label is a section heading, so h2 by default. */
  as?: "h2" | "h3" | "h4" | "p";
};

/**
 * The quiet label above a group: 13px, subtle, 34px above and 10px below. Prefer Group's `label`
 * prop, which also names the group; use this alone only above something that is not a Group.
 * Never a page title: screens have none.
 */
export function GroupLabel({ as: Tag = "h2", className, ...props }: GroupLabelProps) {
  return <Tag {...props} className={cx("vr-group-label", className)} />;
}

export type GroupProps = HTMLAttributes<HTMLElement> & {
  /** The quiet label above the box. It also names the group for assistive tech. */
  label?: ReactNode;
  /** Forces list semantics on or off. By default the group is a list when every child is a Row or
   *  a SwitchRow written directly inside it (arrays from .map() count). */
  list?: boolean;
};

/**
 * The one block type: a raised box of rows split by a faint hairline. Every piece of a screen is a
 * group: an identity, a list, a decision, a set of settings. Not for a single sentence or an empty
 * state (write the sentence on the sheet), and never nested in another group.
 */
export function Group({ label, list, children, className, ...props }: GroupProps) {
  const labelId = useId();
  const asList = list ?? Children.toArray(children).every(isListRow);
  const named = label !== undefined && label !== null && label !== false;
  const Tag = asList ? "ul" : "div";
  const box = (
    <Tag
      {...props}
      // An explicit role keeps the list a list where list-style: none would drop it (Safari).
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

/* ---------- Rows ---------- */

/** muted (default): a status or a date. strong: the figure the row is about. decision: waits for
 *  the person, in amber; nothing else uses it. */
export type RowValueTone = "muted" | "strong" | "decision";

type RowAction = {
  /**
   * Makes the row navigate. Pass the element that renders the anchor, with no children: an
   * AppLink in the web app, or a plain <a href>. The row renders its content inside it and shows
   * a chevron unless `trailing` says otherwise.
   */
  link?: ReactElement;
  /** Makes the row a button. Ignored when `link` is set. */
  onClick?: MouseEventHandler<HTMLButtonElement>;
  /** Button rows only. */
  disabled?: boolean;
};

type Trailing = ReactNode | "chevron";

/** The trailing slot a row ends up with: link rows default to a chevron, null drops it. */
function resolveTrailing(trailing: Trailing | undefined, link: ReactElement | undefined): Trailing {
  if (trailing !== undefined) return trailing;
  return link !== undefined ? "chevron" : null;
}

const shows = (node: Trailing) => node !== null && node !== false;

/** The link a row was given, carrying the row's class and content. */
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
  /** What the line is. One line, cut with an ellipsis. */
  title: ReactNode;
  /** A muted middle column: when it runs, where it lives. Aligned across the rows of a group. */
  detail?: ReactNode;
  /**
   * Right-aligned: a status, a date, a figure, people. A <small> inside it reads as a quiet note
   * after the figure ("US$ 38 <small>of US$ 120</small>"); a Meter or Avatars sit in it as well.
   */
  value?: ReactNode;
  valueTone?: RowValueTone;
  /** Before the title: a Tile size="sm", an Avatar, a small marker. */
  leading?: ReactNode;
  /** After the value: "chevron" for navigation, or a short node. Link rows get a chevron by
   *  default; pass null to drop it. A switch goes in a SwitchRow, not here. */
  trailing?: Trailing;
  /** item (default): a thing in a list, 56px, title in weight 500. property: a key and its value,
   *  50px, title in weight 400. */
  kind?: "item" | "property";
  className?: string;
};

/**
 * One line of a group. Static, a link (`link`) or a button (`onClick`); never a link that also
 * holds a button or a switch. Use IdentityRow for the first row of a group about one thing, and
 * SwitchRow for an on/off setting.
 */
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
  /** The setting, in words. It is the switch's label: clicking it toggles the switch. */
  title: ReactNode;
  /** A muted line that explains the setting; it becomes the switch's description. */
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

/**
 * An on/off setting as a row of a group: the title on the left is the label, the switch on the
 * right applies at once. For a switch with a caption (an identity row's "Running"), use Switch with
 * labelPosition="start" in IdentityRow's `trailing`.
 */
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
  /** A Tile: the sector's tone and icon, or the Principal Agent's face. */
  tile: ReactNode;
  /** The thing's name. It is the screen's subject, so it is not repeated as a page title. */
  name: ReactNode;
  /** One sentence: what the thing is or does. */
  description?: ReactNode;
  /** The name's element. h2 by default; pass h1 when this identity opens the screen. A button row
   *  always renders a span, since a button cannot hold a heading. */
  nameAs?: "h1" | "h2" | "h3" | "p";
  /** A short status on the right: "due today" (tone decision), "until Friday". */
  value?: ReactNode;
  valueTone?: RowValueTone;
  /** "chevron" for navigation, or a node: a Switch with labelPosition="start". Link rows get a
   *  chevron by default; pass null to drop it. */
  trailing?: Trailing;
  className?: string;
};

/**
 * The first row of a group that presents one thing: a sector, the agent, a decision, a process, a
 * person. A tile, the name (16px, 600) and one sentence under it. Only first, only once per group;
 * a list of things uses Row with a small leading tile instead.
 */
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

/**
 * The last line of a group, holding its buttons on the right, 8px apart. One Button
 * variant="primary" at most, the others variant="quiet"; a destructive action goes last or in the
 * screen's "more" menu. Not for a lone link: make that a Row.
 */
export function GroupActions({ className, ...props }: GroupActionsProps) {
  const Item = useContext(InList) ? "li" : "div";
  return <Item {...props} className={cx("vr-group-actions", className)} />;
}

markListRow(Row);
markListRow(SwitchRow);
