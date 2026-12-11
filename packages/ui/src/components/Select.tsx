import { Check, ChevronDown } from "lucide-react";
import { Select as SelectPrimitive } from "radix-ui";
import type { ComponentPropsWithRef, ReactNode } from "react";
import { cx } from "../internal/cx.ts";
import { GlassLayer, type GlassOptics } from "../liquid-glass/index.ts";
import { markFieldControl, useFieldControl } from "./Field.tsx";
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

type RootProps = ComponentPropsWithRef<typeof SelectPrimitive.Root>;

export type SelectProps = Omit<ComponentPropsWithRef<typeof SelectPrimitive.Trigger>, "children" | "dir"> & {
  value?: string;
  defaultValue?: string;
  onValueChange?: (value: string) => void;
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  name?: string;
  required?: boolean;
  disabled?: boolean;
  /** Shown while nothing is selected. */
  placeholder?: ReactNode;
  size?: "sm" | "md" | "lg";
  dir?: RootProps["dir"];
  /** <SelectItem /> elements. */
  children: ReactNode;
};

export function Select({
  value,
  defaultValue,
  onValueChange,
  open,
  defaultOpen,
  onOpenChange,
  name,
  required,
  disabled,
  placeholder,
  size = "md",
  dir,
  children,
  className,
  ...triggerProps
}: SelectProps) {
  const wiring = useFieldControl({ ...triggerProps, required, disabled });
  return (
    <SelectPrimitive.Root
      {...(value !== undefined && { value })}
      {...(defaultValue !== undefined && { defaultValue })}
      {...(onValueChange !== undefined && { onValueChange })}
      {...(open !== undefined && { open })}
      {...(defaultOpen !== undefined && { defaultOpen })}
      {...(onOpenChange !== undefined && { onOpenChange })}
      {...(name !== undefined && { name })}
      {...(dir !== undefined && { dir })}
      required={wiring.required ?? false}
      disabled={wiring.disabled ?? false}
    >
      <SelectPrimitive.Trigger
        {...triggerProps}
        id={wiring.id}
        aria-labelledby={wiring["aria-labelledby"]}
        aria-describedby={wiring["aria-describedby"]}
        aria-invalid={wiring["aria-invalid"]}
        className={cx("vr-control", "vr-select", `vr-control--${size}`, className)}
      >
        <SelectPrimitive.Value placeholder={placeholder} />
        <SelectPrimitive.Icon className="vr-select__chevron">
          <Icon icon={ChevronDown} size="sm" />
        </SelectPrimitive.Icon>
      </SelectPrimitive.Trigger>
      <SelectPrimitive.Portal>
        <SelectPrimitive.Content
          data-glass-host=""
          className="vr-popover vr-select__content"
          position="popper"
          sideOffset={4}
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
          <SelectPrimitive.Viewport className="vr-select__viewport">{children}</SelectPrimitive.Viewport>
        </SelectPrimitive.Content>
      </SelectPrimitive.Portal>
    </SelectPrimitive.Root>
  );
}

export type SelectItemProps = ComponentPropsWithRef<typeof SelectPrimitive.Item>;

export function SelectItem({ children, className, ...props }: SelectItemProps) {
  return (
    <SelectPrimitive.Item
      {...props}
      data-glass-item=""
      className={cx("vr-menu-item", "vr-select__item", className)}
    >
      <SelectPrimitive.ItemText>{children}</SelectPrimitive.ItemText>
      <SelectPrimitive.ItemIndicator className="vr-menu-item__end">
        <Icon icon={Check} size="sm" />
      </SelectPrimitive.ItemIndicator>
    </SelectPrimitive.Item>
  );
}

markFieldControl(Select, "labelable");
