import { Tabs as TabsPrimitive } from "radix-ui";
import { type ComponentPropsWithRef, createContext, useContext, useState } from "react";
import { cx } from "../internal/cx.ts";
import { GlassLens } from "../liquid-glass/index.ts";

const TabsContext = createContext<string | null>(null);

export type TabsProps = ComponentPropsWithRef<typeof TabsPrimitive.Root>;

export function Tabs({ value, defaultValue, onValueChange, ...props }: TabsProps) {
  const [uncontrolled, setUncontrolled] = useState<string | undefined>(defaultValue);
  const active = value !== undefined ? value : (uncontrolled ?? null);

  return (
    <TabsContext.Provider value={active}>
      <TabsPrimitive.Root
        {...props}
        {...(value !== undefined && { value })}
        {...(defaultValue !== undefined && { defaultValue })}
        onValueChange={(next) => {
          if (value === undefined) setUncontrolled(next);
          onValueChange?.(next);
        }}
      />
    </TabsContext.Provider>
  );
}

export function TabsList({
  className,
  children,
  ...props
}: ComponentPropsWithRef<typeof TabsPrimitive.List>) {
  const active = useContext(TabsContext);
  if (props.asChild) {
    return (
      <TabsPrimitive.List {...props} className={cx("vr-tabs__list", className)}>
        {children}
      </TabsPrimitive.List>
    );
  }
  return (
    <TabsPrimitive.List {...props} data-glass-host="" className={cx("vr-tabs__list", className)}>
      <GlassLens value={active} />
      {children}
    </TabsPrimitive.List>
  );
}

export function TabsTrigger({
  className,
  value,
  children,
  ...props
}: ComponentPropsWithRef<typeof TabsPrimitive.Trigger>) {
  const active = useContext(TabsContext);
  const selected = active === value;
  if (props.asChild) {
    return (
      <TabsPrimitive.Trigger {...props} value={value} className={cx("vr-tabs__trigger", className)}>
        {children}
      </TabsPrimitive.Trigger>
    );
  }
  return (
    <TabsPrimitive.Trigger {...props} value={value} className={cx("vr-tabs__trigger", className)}>
      {selected && <span aria-hidden="true" data-glass-highlight="" className="vr-tabs__highlight" />}
      <span className="vr-tabs__label">{children}</span>
    </TabsPrimitive.Trigger>
  );
}

export function TabsContent({ className, ...props }: ComponentPropsWithRef<typeof TabsPrimitive.Content>) {
  return <TabsPrimitive.Content {...props} className={cx("vr-tabs__content", className)} />;
}
