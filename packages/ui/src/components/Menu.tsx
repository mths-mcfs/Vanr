import { Check } from "lucide-react";
import { ContextMenu as ContextPrimitive, DropdownMenu as DropdownPrimitive } from "radix-ui";
import type { ComponentPropsWithRef, ReactNode } from "react";
import { cx } from "../internal/cx.ts";
import { GlassLayer, type GlassOptics } from "../liquid-glass/index.ts";
import { Icon } from "./Icon.tsx";

const OVERLAY_GLASS_OPTICS: GlassOptics = {
  bendMode: "radial",
  tintColor: "var(--vr-bg-overlay)",
  borderColor: "var(--vr-line)",
  borderAlpha: 0.72,
  borderWidth: 1,
  frostMix: 0.89,
  frostEdge: 1.15,
  saturation: 1.4,
  refraction: 1,
  bendDepth: 0.7,
  bendCurve: 12,
  dispersion: 0.06,
  magnify: 0,
  light: 0.65,
  cursorLight: false,
  shadow: 1,
  dark: {
    tint: 0.84,
    tintColor: "var(--vr-bg-overlay)",
    borderColor: "#ffffff",
    borderAlpha: 0.22,
  },
};

type ItemExtras = {
  /** Leading icon, usually an <Icon />. */
  icon?: ReactNode;
  /** Keyboard shortcut hint, usually a <Kbd />. */
  shortcut?: ReactNode;
  tone?: "default" | "danger";
};

function ItemInner({ icon, shortcut, children }: ItemExtras & { children: ReactNode }) {
  return (
    <>
      {icon !== undefined && <span className="vr-menu-item__icon">{icon}</span>}
      <span className="vr-menu-item__label">{children}</span>
      {shortcut !== undefined && <span className="vr-menu-item__end">{shortcut}</span>}
    </>
  );
}

/* Dropdown menu */

export const Menu = DropdownPrimitive.Root;
export const MenuTrigger = DropdownPrimitive.Trigger;

export type MenuContentProps = ComponentPropsWithRef<typeof DropdownPrimitive.Content>;

export function MenuContent({
  className,
  children,
  sideOffset = 4,
  align = "start",
  ...props
}: MenuContentProps) {
  return (
    <DropdownPrimitive.Portal>
      <DropdownPrimitive.Content
        {...props}
        data-glass-host=""
        sideOffset={sideOffset}
        align={align}
        className={cx("vr-popover", "vr-menu", className)}
      >
        <GlassLayer
          material="clear"
          blur={10.25}
          tint={0.82}
          restHeight={64}
          swell={false}
          pull={false}
          optics={OVERLAY_GLASS_OPTICS}
        />
        <div className="vr-popover__scroll">{children}</div>
      </DropdownPrimitive.Content>
    </DropdownPrimitive.Portal>
  );
}

export type MenuItemProps = ComponentPropsWithRef<typeof DropdownPrimitive.Item> & ItemExtras;

export function MenuItem({ icon, shortcut, tone = "default", children, className, ...props }: MenuItemProps) {
  return (
    <DropdownPrimitive.Item
      {...props}
      data-glass-item=""
      data-tone={tone}
      className={cx("vr-menu-item", className)}
    >
      <ItemInner icon={icon} shortcut={shortcut}>
        {children}
      </ItemInner>
    </DropdownPrimitive.Item>
  );
}

export function MenuLabel({ className, ...props }: ComponentPropsWithRef<typeof DropdownPrimitive.Label>) {
  return <DropdownPrimitive.Label {...props} className={cx("vr-menu-label", className)} />;
}

export function MenuSeparator({
  className,
  ...props
}: ComponentPropsWithRef<typeof DropdownPrimitive.Separator>) {
  return <DropdownPrimitive.Separator {...props} className={cx("vr-menu-separator", className)} />;
}

/** A set of <MenuRadioItem /> options where one is chosen, such as a language or a theme. */
export const MenuRadioGroup = DropdownPrimitive.RadioGroup;

export type MenuRadioItemProps = ComponentPropsWithRef<typeof DropdownPrimitive.RadioItem>;

/** One option of a MenuRadioGroup. The chosen one carries a check mark. */
export function MenuRadioItem({ children, className, ...props }: MenuRadioItemProps) {
  return (
    <DropdownPrimitive.RadioItem
      {...props}
      data-glass-item=""
      className={cx("vr-menu-item", "vr-menu-item--choice", className)}
    >
      <span className="vr-menu-item__label">{children}</span>
      <DropdownPrimitive.ItemIndicator className="vr-menu-item__end">
        <Icon icon={Check} size="sm" />
      </DropdownPrimitive.ItemIndicator>
    </DropdownPrimitive.RadioItem>
  );
}

/* Context menu */

export const ContextMenu = ContextPrimitive.Root;
export const ContextMenuTrigger = ContextPrimitive.Trigger;

export type ContextMenuContentProps = ComponentPropsWithRef<typeof ContextPrimitive.Content>;

export function ContextMenuContent({ className, children, ...props }: ContextMenuContentProps) {
  return (
    <ContextPrimitive.Portal>
      <ContextPrimitive.Content
        {...props}
        data-glass-host=""
        className={cx("vr-popover", "vr-menu", className)}
      >
        <GlassLayer
          material="clear"
          blur={10.25}
          tint={0.82}
          restHeight={64}
          swell={false}
          pull={false}
          optics={OVERLAY_GLASS_OPTICS}
        />
        <div className="vr-popover__scroll">{children}</div>
      </ContextPrimitive.Content>
    </ContextPrimitive.Portal>
  );
}

export type ContextMenuItemProps = ComponentPropsWithRef<typeof ContextPrimitive.Item> & ItemExtras;

export function ContextMenuItem({
  icon,
  shortcut,
  tone = "default",
  children,
  className,
  ...props
}: ContextMenuItemProps) {
  return (
    <ContextPrimitive.Item
      {...props}
      data-glass-item=""
      data-tone={tone}
      className={cx("vr-menu-item", className)}
    >
      <ItemInner icon={icon} shortcut={shortcut}>
        {children}
      </ItemInner>
    </ContextPrimitive.Item>
  );
}

export function ContextMenuLabel({
  className,
  ...props
}: ComponentPropsWithRef<typeof ContextPrimitive.Label>) {
  return <ContextPrimitive.Label {...props} className={cx("vr-menu-label", className)} />;
}

export function ContextMenuSeparator({
  className,
  ...props
}: ComponentPropsWithRef<typeof ContextPrimitive.Separator>) {
  return <ContextPrimitive.Separator {...props} className={cx("vr-menu-separator", className)} />;
}
