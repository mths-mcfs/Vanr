import { Check, Minus } from "lucide-react";
import {
  Checkbox as CheckboxPrimitive,
  RadioGroup as RadioPrimitive,
  Switch as SwitchPrimitive,
} from "radix-ui";
import { type ComponentPropsWithRef, type ReactNode, useId, useRef, useState } from "react";
import { cx } from "../internal/cx.ts";
import { drawTrack, roundRect, scaleOptics } from "../liquid-glass/controls/draw.ts";
import {
  PRESS,
  pressedLens,
  type Spring,
  saturate,
  sliderOptics,
  stepSpring,
} from "../liquid-glass/controls/physics.ts";
import { resolveCssColor } from "../liquid-glass/controls/tokens.ts";
import { useGlassCanvas } from "../liquid-glass/controls/useGlassCanvas.ts";
import { joinIds, markFieldControl, useFieldControl } from "./Field.tsx";
import { Icon } from "./Icon.tsx";

const CHECKBOX_SIZE_PX = 16;
const CHECKBOX_BOX = 100;
const CHECKBOX_RADIUS = 25;
const CHECKBOX_MARGIN = { x: 40, top: 40, bottom: 110 };
const CHECKBOX_CAP = 1.18;
const CHECKBOX_SWELL = 1.18;
const CHECKBOX_REST_BEND = 0.55;

const SWITCH_HEIGHT_PX = 22;
const SWITCH_TRACK = { w: 104, h: 60 };
const SWITCH_KNOB = { w: 52, h: 50 };
const SWITCH_PAD = (SWITCH_TRACK.h - SWITCH_KNOB.h) / 2;
const SWITCH_TRAVEL = SWITCH_TRACK.w - SWITCH_KNOB.w - SWITCH_PAD * 2;
const SWITCH_MARGIN = { x: 48, top: 44, bottom: 96 };
const SWITCH_LENS_SCALE = 1.48;
const SWITCH_REFRACTION = 26;
const SWITCH_KNOB_BOUNCE = 0.3;

type Labelled = {
  /** Visible label next to the control. */
  label: ReactNode;
  /** Secondary line under the label. */
  hint?: ReactNode;
};

type ChoiceIds = { id: string; labelId: string; hintId: string };

function ChoiceLabel({ ids, label, hint }: Labelled & { ids: ChoiceIds }) {
  return (
    <span className="vr-choice__text">
      <label className="vr-choice__label" id={ids.labelId} htmlFor={ids.id}>
        {label}
      </label>
      {hint !== undefined && (
        <span className="vr-choice__hint" id={ids.hintId}>
          {hint}
        </span>
      )}
    </span>
  );
}

type OwnAria = { id?: string; "aria-describedby"?: string; "aria-labelledby"?: string };

/**
 * Ids and names for a control with its own inline label. The inline label always names the
 * control; a caller's aria-labelledby (and, inside a Field, the Field label) is added after it.
 * The hint joins the caller's and the Field's descriptions.
 */
function useChoiceWiring<P extends OwnAria & { required?: boolean; disabled?: boolean }>(
  own: P,
  hint: ReactNode,
  options: { inField: boolean },
) {
  const generated = useId();
  const labelId = `${generated}-label`;
  const hintId = `${generated}-hint`;
  const describedBy = joinIds(own["aria-describedby"], hint !== undefined && hintId);
  const field = useFieldControl({ ...own, "aria-describedby": describedBy }, { kind: "choice" });
  const wiring = options.inField ? field : { ...own, "aria-describedby": describedBy };
  const id = wiring.id ?? `${generated}-control`;
  const extra = wiring["aria-labelledby"];
  return {
    ids: { id, labelId, hintId },
    aria: {
      id,
      "aria-describedby": wiring["aria-describedby"],
      "aria-labelledby": extra === undefined ? undefined : joinIds(labelId, extra),
      ...(options.inField && {
        "aria-invalid": field["aria-invalid"],
        required: field.required,
        disabled: field.disabled,
      }),
    },
  };
}

export type CheckboxProps = Omit<ComponentPropsWithRef<typeof CheckboxPrimitive.Root>, "children"> & Labelled;

export function Checkbox({
  label,
  hint,
  className,
  checked,
  defaultChecked,
  onCheckedChange,
  onPointerDown,
  onPointerUp,
  onPointerLeave,
  onPointerCancel,
  ...props
}: CheckboxProps) {
  const { ids, aria } = useChoiceWiring(props, hint, { inField: true });
  const disabled = aria.disabled ?? props.disabled;
  const invalid = aria["aria-invalid"] === true || aria["aria-invalid"] === "true";
  // Mirror the uncontrolled value so the glyph and WebGL2 cap follow the real state in both modes.
  const [uncontrolled, setUncontrolled] = useState<CheckboxPrimitive.CheckedState>(defaultChecked ?? false);
  const state = checked ?? uncontrolled;
  const active = state === true || state === "indeterminate";

  const unit = CHECKBOX_SIZE_PX / CHECKBOX_BOX;
  const sim = useRef({
    fill: { x: active ? 1 : 0, v: 0 } as Spring,
    press: { x: 0, v: 0 } as Spring,
    pressed: false,
  });

  const { canvasRef, invalidate } = useGlassCanvas({
    width: (CHECKBOX_BOX + CHECKBOX_MARGIN.x * 2) * unit,
    height: (CHECKBOX_BOX + CHECKBOX_MARGIN.top + CHECKBOX_MARGIN.bottom) * unit,
    unit,
    cursorLight: true,
    disabled: Boolean(disabled),
    deps: [state, invalid, className],
    step(dt, reduced) {
      const s = sim.current;
      const target = active ? 1 : 0;
      if (reduced) {
        s.fill = { x: target, v: 0 };
        s.press = { x: s.pressed ? 1 : 0, v: 0 };
        return false;
      }
      const a = stepSpring(s.fill, target, 18, 1, dt);
      const b = stepSpring(s.press, s.pressed ? 1 : 0, PRESS.omega, PRESS.zeta, dt);
      return a || b;
    },
    draw(bg, _fg, tokens, theme) {
      const s = sim.current;
      const canvas = canvasRef.current;
      const x = CHECKBOX_MARGIN.x * unit;
      const y = CHECKBOX_MARGIN.top * unit;
      const r = (CHECKBOX_RADIUS / CHECKBOX_BOX) * CHECKBOX_SIZE_PX;

      const raised = resolveCssColor("--vr-bg-raised", canvas, theme) || tokens.well;
      const edge =
        resolveCssColor(invalid ? "--vr-danger-fg" : "--vr-line-control", canvas, theme) || tokens.textMuted;
      const accent = resolveCssColor("--vr-accent", canvas, theme) || tokens.accent;
      const onAccent = resolveCssColor("--vr-on-accent", canvas, theme) || "#ffffff";

      roundRect(bg, x, y, CHECKBOX_SIZE_PX, CHECKBOX_SIZE_PX, r);
      bg.fillStyle = raised;
      bg.fill();
      roundRect(bg, x + 0.5, y + 0.5, CHECKBOX_SIZE_PX - 1, CHECKBOX_SIZE_PX - 1, Math.max(0, r - 0.5));
      bg.strokeStyle = edge;
      bg.lineWidth = 1;
      bg.stroke();

      const p = saturate(s.fill.x);
      if (p > 0) {
        bg.save();
        bg.globalAlpha = p;
        roundRect(bg, x, y, CHECKBOX_SIZE_PX, CHECKBOX_SIZE_PX, r);
        bg.fillStyle = accent;
        bg.fill();
        if (p > 0.02) {
          const cx = x + CHECKBOX_SIZE_PX / 2;
          const cy = y + CHECKBOX_SIZE_PX / 2;
          bg.strokeStyle = onAccent;
          bg.lineWidth = CHECKBOX_SIZE_PX * 0.13;
          bg.lineCap = "round";
          bg.lineJoin = "round";
          if (state === "indeterminate") {
            const half = CHECKBOX_SIZE_PX * 0.27;
            const len = half * 2;
            bg.setLineDash([len, len]);
            bg.lineDashOffset = len * (1 - p);
            bg.beginPath();
            bg.moveTo(cx - half, cy);
            bg.lineTo(cx + half, cy);
            bg.stroke();
          } else {
            const p0: [number, number] = [cx - 0.27 * CHECKBOX_SIZE_PX, cy + 0.02 * CHECKBOX_SIZE_PX];
            const p1: [number, number] = [cx - 0.08 * CHECKBOX_SIZE_PX, cy + 0.2 * CHECKBOX_SIZE_PX];
            const p2: [number, number] = [cx + 0.29 * CHECKBOX_SIZE_PX, cy - 0.2 * CHECKBOX_SIZE_PX];
            const total = Math.hypot(p1[0] - p0[0], p1[1] - p0[1]) + Math.hypot(p2[0] - p1[0], p2[1] - p1[1]);
            bg.setLineDash([total, total]);
            bg.lineDashOffset = total * (1 - p);
            bg.beginPath();
            bg.moveTo(p0[0], p0[1]);
            bg.lineTo(p1[0], p1[1]);
            bg.lineTo(p2[0], p2[1]);
            bg.stroke();
          }
        }
        bg.restore();
      }

      const scaled = scaleOptics(sliderOptics, (CHECKBOX_BOX * CHECKBOX_CAP * CHECKBOX_SWELL) / 120);
      const optics = {
        ...scaled,
        restRefraction: scaled.refraction * CHECKBOX_REST_BEND,
        cornerRadius: CHECKBOX_RADIUS * CHECKBOX_CAP * CHECKBOX_SWELL,
      };
      const lens = pressedLens(
        s.press.x,
        { w: CHECKBOX_BOX * CHECKBOX_CAP, h: CHECKBOX_BOX * CHECKBOX_CAP },
        { w: CHECKBOX_BOX * CHECKBOX_CAP * CHECKBOX_SWELL, h: CHECKBOX_BOX * CHECKBOX_CAP * CHECKBOX_SWELL },
        0,
        optics,
      );
      lens.radius = CHECKBOX_RADIUS * (lens.hy / (CHECKBOX_BOX / 2));
      return {
        ...lens,
        x: CHECKBOX_MARGIN.x + CHECKBOX_BOX / 2,
        y: CHECKBOX_MARGIN.top + CHECKBOX_BOX / 2,
        stretchX: 1,
        stretchY: 1,
        shiftX: 0,
      };
    },
  });

  return (
    <span className={cx("vr-choice", className)} data-disabled={disabled || undefined}>
      <CheckboxPrimitive.Root
        {...props}
        {...aria}
        {...(checked !== undefined && { checked })}
        {...(defaultChecked !== undefined && { defaultChecked })}
        onCheckedChange={(next) => {
          if (checked === undefined) setUncontrolled(next);
          onCheckedChange?.(next);
        }}
        onPointerDown={(event) => {
          if (!disabled && event.button === 0) {
            sim.current.pressed = true;
            invalidate();
          }
          onPointerDown?.(event);
        }}
        onPointerUp={(event) => {
          sim.current.pressed = false;
          invalidate();
          onPointerUp?.(event);
        }}
        onPointerLeave={(event) => {
          if (sim.current.pressed) {
            sim.current.pressed = false;
            invalidate();
          }
          onPointerLeave?.(event);
        }}
        onPointerCancel={(event) => {
          sim.current.pressed = false;
          invalidate();
          onPointerCancel?.(event);
        }}
        data-glass-host=""
        className="vr-checkbox"
      >
        <canvas
          ref={canvasRef}
          aria-hidden="true"
          tabIndex={-1}
          className="vr-glass-control-canvas"
          style={{
            left: -CHECKBOX_MARGIN.x * unit - 1,
            top: -CHECKBOX_MARGIN.top * unit - 1,
            width: (CHECKBOX_BOX + CHECKBOX_MARGIN.x * 2) * unit,
            height: (CHECKBOX_BOX + CHECKBOX_MARGIN.top + CHECKBOX_MARGIN.bottom) * unit,
          }}
        />
        <CheckboxPrimitive.Indicator data-glass-fallback="" className="vr-checkbox__indicator">
          <Icon icon={state === "indeterminate" ? Minus : Check} size="sm" />
        </CheckboxPrimitive.Indicator>
      </CheckboxPrimitive.Root>
      <ChoiceLabel ids={ids} label={label} hint={hint} />
    </span>
  );
}

type SwitchControlProps = Omit<ComponentPropsWithRef<typeof SwitchPrimitive.Root>, "children">;

/** The bare track and thumb. Package-internal: SwitchRow names it with its row title. */
export function SwitchControl({
  className,
  checked,
  defaultChecked,
  onCheckedChange,
  onPointerDown,
  onPointerUp,
  onPointerLeave,
  onPointerCancel,
  disabled,
  ...props
}: SwitchControlProps) {
  const [uncontrolled, setUncontrolled] = useState(defaultChecked ?? false);
  const on = checked ?? uncontrolled;
  const invalid = props["aria-invalid"] === true || props["aria-invalid"] === "true";

  const unit = SWITCH_HEIGHT_PX / SWITCH_TRACK.h;
  const w = SWITCH_TRACK.w * unit;
  const h = SWITCH_TRACK.h * unit;
  const sim = useRef({
    pos: { x: on ? 1 : 0, v: 0 } as Spring,
    press: { x: 0, v: 0 } as Spring,
    pressed: false,
  });

  const { canvasRef, invalidate } = useGlassCanvas({
    width: (SWITCH_TRACK.w + SWITCH_MARGIN.x * 2) * unit,
    height: (SWITCH_TRACK.h + SWITCH_MARGIN.top + SWITCH_MARGIN.bottom) * unit,
    unit,
    cursorLight: true,
    disabled: Boolean(disabled),
    deps: [on, invalid, className],
    step(dt, reduced) {
      const s = sim.current;
      const target = on ? 1 : 0;
      if (reduced) {
        s.pos = { x: target, v: 0 };
        s.press = { x: s.pressed ? 1 : 0, v: 0 };
        return false;
      }
      // The knob swells into a clear lens while it crosses the track, then settles.
      const travelling = Math.abs(s.pos.x - target) > 0.08;
      const a = stepSpring(s.pos, target, 15, 1 - SWITCH_KNOB_BOUNCE, dt);
      const b = stepSpring(s.press, s.pressed || travelling ? 1 : 0, PRESS.omega, PRESS.zeta, dt);
      return a || b;
    },
    draw(bg, _fg, tokens, theme) {
      const s = sim.current;
      const canvas = canvasRef.current;
      const trackColor = resolveCssColor("--vr-line-control", canvas, theme) || tokens.track;
      const onColor = resolveCssColor("--vr-success-fg", canvas, theme) || tokens.accent;
      const knobCenter = resolveCssColor("--vr-bg-raised", canvas, theme) || tokens.frostCenter;
      const knobEdge =
        resolveCssColor(theme === "dark" ? "--vr-bg-canvas" : "--vr-bg-hover", canvas, theme) ||
        tokens.frostEdge;

      drawTrack(bg, {
        x: SWITCH_MARGIN.x * unit,
        y: (SWITCH_MARGIN.top + SWITCH_TRACK.h / 2) * unit,
        length: w,
        height: h,
        fillEnd: (SWITCH_MARGIN.x + SWITCH_TRACK.w) * unit,
        track: trackColor,
        accent: onColor,
        fillOpacity: saturate(s.pos.x),
      });

      if (invalid) {
        const danger = resolveCssColor("--vr-danger-fg", canvas, theme);
        if (danger) {
          roundRect(bg, SWITCH_MARGIN.x * unit + 0.5, SWITCH_MARGIN.top * unit + 0.5, w - 1, h - 1, h / 2);
          bg.strokeStyle = danger;
          bg.lineWidth = 1;
          bg.stroke();
        }
      }

      const k = (SWITCH_KNOB.h * SWITCH_LENS_SCALE) / 120;
      const optics = { ...scaleOptics(sliderOptics, k), refraction: SWITCH_REFRACTION, cornerRadius: 999 };
      const lens = pressedLens(
        s.press.x,
        SWITCH_KNOB,
        { w: SWITCH_KNOB.w * SWITCH_LENS_SCALE, h: SWITCH_KNOB.h * SWITCH_LENS_SCALE },
        1,
        optics,
      );
      return {
        ...lens,
        x: SWITCH_MARGIN.x + SWITCH_PAD + SWITCH_KNOB.w / 2 + s.pos.x * SWITCH_TRAVEL,
        y: SWITCH_MARGIN.top + SWITCH_TRACK.h / 2,
        stretchX: 1,
        stretchY: 1,
        shiftX: 0,
        frostCenter: knobCenter,
        frostEdge: knobEdge,
      };
    },
  });

  return (
    <SwitchPrimitive.Root
      {...props}
      {...(checked !== undefined && { checked })}
      {...(defaultChecked !== undefined && { defaultChecked })}
      disabled={disabled}
      onCheckedChange={(next) => {
        if (checked === undefined) setUncontrolled(next);
        onCheckedChange?.(next);
      }}
      onPointerDown={(event) => {
        if (!disabled && event.button === 0) {
          sim.current.pressed = true;
          invalidate();
        }
        onPointerDown?.(event);
      }}
      onPointerUp={(event) => {
        sim.current.pressed = false;
        invalidate();
        onPointerUp?.(event);
      }}
      onPointerLeave={(event) => {
        if (sim.current.pressed) {
          sim.current.pressed = false;
          invalidate();
        }
        onPointerLeave?.(event);
      }}
      onPointerCancel={(event) => {
        sim.current.pressed = false;
        invalidate();
        onPointerCancel?.(event);
      }}
      data-glass-host=""
      className={cx("vr-switch", className)}
    >
      <canvas
        ref={canvasRef}
        aria-hidden="true"
        tabIndex={-1}
        className="vr-glass-control-canvas"
        style={{
          left: -SWITCH_MARGIN.x * unit - 1,
          top: -SWITCH_MARGIN.top * unit - 1,
          width: (SWITCH_TRACK.w + SWITCH_MARGIN.x * 2) * unit,
          height: (SWITCH_TRACK.h + SWITCH_MARGIN.top + SWITCH_MARGIN.bottom) * unit,
        }}
      />
      <SwitchPrimitive.Thumb data-glass-fallback="" className="vr-switch__thumb" />
    </SwitchPrimitive.Root>
  );
}

export type SwitchProps = SwitchControlProps &
  Labelled & {
    /**
     * Where the visible label sits. "end" (default): the setting's name after the switch, as in a
     * form. "start": a short state caption before it, as in an identity row ("Running").
     */
    labelPosition?: "start" | "end";
  };

/**
 * On or off, applied at once. The switch is green while on. In a group of settings use SwitchRow,
 * which makes the row title the label; use Checkbox when the choice is only saved by a submit.
 */
export function Switch({ label, hint, labelPosition = "end", className, ...props }: SwitchProps) {
  const { ids, aria } = useChoiceWiring(props, hint, { inField: true });
  const disabled = aria.disabled ?? props.disabled;
  return (
    <span
      className={cx(
        "vr-choice",
        "vr-choice--switch",
        labelPosition === "start" && "vr-choice--label-start",
        className,
      )}
      data-disabled={disabled || undefined}
    >
      <SwitchControl {...props} {...aria} />
      <ChoiceLabel ids={ids} label={label} hint={hint} />
    </span>
  );
}

export type RadioGroupProps = ComponentPropsWithRef<typeof RadioPrimitive.Root>;

/** A set of <Radio /> options. Inside a Field, the Field label names the group. */
export function RadioGroup({ className, ...props }: RadioGroupProps) {
  const wiring = useFieldControl(props, { kind: "group" });
  return <RadioPrimitive.Root {...props} {...wiring} className={cx("vr-radio-group", className)} />;
}

export type RadioProps = Omit<ComponentPropsWithRef<typeof RadioPrimitive.Item>, "children"> & Labelled;

/** One option of a RadioGroup. The group, not the option, takes the Field's id and description. */
export function Radio({ label, hint, className, ...props }: RadioProps) {
  const { ids, aria } = useChoiceWiring(props, hint, { inField: false });
  return (
    <span className={cx("vr-choice", className)} data-disabled={props.disabled || undefined}>
      <RadioPrimitive.Item {...props} {...aria} className="vr-radio">
        <RadioPrimitive.Indicator className="vr-radio__dot" />
      </RadioPrimitive.Item>
      <ChoiceLabel ids={ids} label={label} hint={hint} />
    </span>
  );
}

markFieldControl(Checkbox, "labelable");
markFieldControl(Switch, "labelable");
markFieldControl(RadioGroup, "group");
