// Screen control through the API's computer toolset, only on the cloud computer. The model calls each
// action as a tool of its own (`left_click`, `type`, `screenshot`...) with `toolset_name: "computer"`; the
// server folds them into one tool, `computer`, with the action in the input.

export const COMPUTER_TOOLSET = "computer_toolset_20260801";
/** The family's name in `tool_use` and `tool_result` blocks, and the tool's name on the server. */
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

/** Actions after one that failed in the same turn don't run (the batch stops at the first failure). */
export const COMPUTER_HALTED = "Not executed: an earlier computer action in this turn failed.";
