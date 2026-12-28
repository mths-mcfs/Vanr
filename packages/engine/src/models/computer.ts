// Model emits per-action tools with `toolset_name: "computer"`; server folds them into `computer`.

export const COMPUTER_TOOLSET = "computer_toolset_20260801";
export const COMPUTER_TOOL = "computer";

export const COMPUTER_ACTIONS = [
  "screenshot",
  "zoom",
  "left_click",
  "right_click",
  "middle_click",
  "double_click",
  "triple_click",
  "left_click_drag",
  "mouse_move",
  "left_mouse_down",
  "left_mouse_up",
  "cursor_position",
  "scroll",
  "type",
  "key",
  "hold_key",
  "wait",
] as const;
export type ComputerAction = (typeof COMPUTER_ACTIONS)[number];

/** Turned off in the request: zoom asks to crop and enlarge the image, which the machine doesn't do. */
export const COMPUTER_OFF: readonly ComputerAction[] = ["zoom"];

export const isComputerAction = (name: string): name is ComputerAction =>
  (COMPUTER_ACTIONS as readonly string[]).includes(name);

/** The machine's screen: 1280×800 fits the model's image limit whole, so clicks need no rescaling. */
export const SCREEN = { width: 1280, height: 800 } as const;

export const COMPUTER_HALTED = "Not executed: an earlier computer action in this turn failed.";
