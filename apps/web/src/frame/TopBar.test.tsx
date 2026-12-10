import { describe, expect, test } from "bun:test";
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Button, MenuItem } from "@vanr/ui";
import { type ReactNode, useState } from "react";
import { newTestRuntime } from "../../test/app.tsx";
import { AppProviders } from "../app/context.tsx";
import { TopBarAction, TopBarMore, TopBarSlotsContext } from "./TopBar.tsx";

const HOME = "/workspace/workspace_birchwood";

/** The two slots of the bar, as the frame lays them out, with a screen beside them. */
function Bar({ children }: { children: ReactNode }) {
  const [action, setAction] = useState<HTMLElement | null>(null);
  const [more, setMore] = useState<HTMLElement | null>(null);
  return (
    <TopBarSlotsContext.Provider value={{ action, more }}>
      <header>
        <div ref={setAction} />
        <div ref={setMore} />
      </header>
      <main>{children}</main>
    </TopBarSlotsContext.Provider>
  );
}

async function show(screenContent: ReactNode, inFrame = true) {
  const { runtime } = newTestRuntime({ path: HOME, signedInAs: "usr_ana" });
  await act(async () =>
    render(
      <AppProviders runtime={runtime}>{inFrame ? <Bar>{screenContent}</Bar> : screenContent}</AppProviders>,
    ),
  );
  return userEvent.setup();
}

const bar = () => screen.getByRole("banner");

describe("a screen's actions in the top bar", () => {
  test("the primary action shows in the bar, not in the screen, and leaves with the screen", async () => {
    function Screen() {
      return (
        <TopBarAction>
          <Button variant="primary">New process</Button>
        </TopBarAction>
      );
    }
    function Toggle() {
      const [open, setOpen] = useState(true);
      return (
        <Bar>
          <button type="button" onClick={() => setOpen(false)}>
            Leave
          </button>
          {open && <Screen />}
        </Bar>
      );
    }
    const { runtime } = newTestRuntime({ path: HOME, signedInAs: "usr_ana" });
    await act(async () =>
      render(
        <AppProviders runtime={runtime}>
          <Toggle />
        </AppProviders>,
      ),
    );
    expect(within(bar()).getByRole("button", { name: "New process" })).toBeDefined();
    expect(within(screen.getByRole("main")).queryByRole("button", { name: "New process" }) === null).toBe(
      true,
    );
    await userEvent.setup().click(screen.getByRole("button", { name: "Leave" }));
    expect(screen.queryByRole("button", { name: "New process" }) === null).toBe(true);
  });

  test("the other actions sit behind one 'more' button, whose menu lists them", async () => {
    const chosen: string[] = [];
    const user = await show(
      <TopBarMore>
        <MenuItem onSelect={() => chosen.push("rename")}>Rename</MenuItem>
        <MenuItem onSelect={() => chosen.push("archive")}>Archive</MenuItem>
      </TopBarMore>,
    );
    const more = within(bar()).getByRole("button", { name: "More actions" });
    await user.click(more);
    const menu = await screen.findByRole("menu");
    expect(
      within(menu)
        .getAllByRole("menuitem")
        .map((item) => item.textContent),
    ).toEqual(["Rename", "Archive"]);
    await user.click(within(menu).getByRole("menuitem", { name: "Archive" }));
    expect(chosen).toEqual(["archive"]);
  });

  test("a screen rendered outside the frame shows neither", async () => {
    await show(
      <>
        <TopBarAction>
          <Button variant="primary">New process</Button>
        </TopBarAction>
        <TopBarMore>
          <MenuItem onSelect={() => {}}>Rename</MenuItem>
        </TopBarMore>
      </>,
      false,
    );
    expect(screen.queryByRole("button", { name: "New process" }) === null).toBe(true);
    expect(screen.queryByRole("button", { name: "More actions" }) === null).toBe(true);
  });
});
