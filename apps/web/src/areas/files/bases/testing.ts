// The ways a person reaches what the bases keep behind a menu, for the tests: the base's "more" menu,
// its view switch, and the drawer a menu item opens.
import { screen } from "@testing-library/react";
import type { App } from "../../../../test/app.tsx";

/** Chooses an item of the screen's "more" menu. */
export async function fromMore(app: App, item: string | RegExp) {
  await app.user.click(screen.getByRole("button", { name: "More actions" }));
  await app.user.click(await screen.findByRole("menuitem", { name: item }));
}

/** Opens a drawer from the "more" menu and gives it back. */
export async function openDrawer(app: App, item: string | RegExp, title: string) {
  await fromMore(app, item);
  return screen.findByRole("dialog", { name: title });
}

/** Opens another saved view from the view switch. */
export async function switchView(app: App, name: string) {
  await app.user.click(screen.getByRole("button", { name: /^View: / }));
  await app.user.click(await screen.findByRole("menuitemradio", { name }));
}

/** Makes a new view of a type from the view switch. */
export async function newView(app: App, type: string) {
  await app.user.click(await screen.findByRole("button", { name: /^View: / }));
  await app.user.click(await screen.findByRole("menuitem", { name: type }));
}
