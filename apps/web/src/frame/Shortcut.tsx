// Keyboard shortcut badges: compact inline form for the sidebar (`letter`) and structured `<kbd>`
// chords/sequences (`hotkey`) for the shortcuts dialog.
import { formatForDisplay, type Hotkey, isHotkeySequence } from "@tanstack/react-hotkeys";
import { Fragment } from "react";

const MAC = typeof navigator !== "undefined" && /mac|iphone|ipad/i.test(navigator.platform);
const PLATFORM = MAC ? "mac" : "linux";

type ShortcutProps =
  | { letter: string; hotkey?: never; thenLabel?: never }
  | { hotkey: Hotkey; thenLabel?: string; letter?: never };

function formatStep(step: readonly string[], lowerSingleLetter: boolean): readonly string[] {
  return step.map((token) =>
    lowerSingleLetter && step.length === 1 && /^[A-Z]$/.test(token) ? token.toLowerCase() : token,
  );
}

export function Shortcut(props: ShortcutProps) {
  if ("letter" in props && props.letter !== undefined) {
    return (
      <span className="side__shortcut" aria-hidden="true">
        {MAC ? `⌘${props.letter}` : `Ctrl ${props.letter}`}
      </span>
    );
  }

  const { hotkey, thenLabel = "then" } = props;
  if (isHotkeySequence(hotkey)) {
    const steps = formatForDisplay(hotkey, { parts: true, platform: PLATFORM }) as string[][];
    return (
      <span className="shortcut">
        {steps.map((step, stepIndex) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: sequence steps are positional (e.g. g then g).
          <Fragment key={stepIndex}>
            {stepIndex > 0 && <span className="shortcut__then">{thenLabel}</span>}
            <span className="shortcut__chord">
              {formatStep(step, true).map((token, tokenIndex) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: keycaps within a step are positional.
                <kbd key={tokenIndex} className="shortcut__key">
                  {token}
                </kbd>
              ))}
            </span>
          </Fragment>
        ))}
      </span>
    );
  }

  const parts = formatForDisplay(hotkey, { parts: true, platform: PLATFORM }) as string[];
  return (
    <span className="shortcut">
      <span className="shortcut__chord">
        {formatStep(parts, false).map((token, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: keycaps within a chord are positional.
          <kbd key={index} className="shortcut__key">
            {token}
          </kbd>
        ))}
      </span>
    </span>
  );
}
