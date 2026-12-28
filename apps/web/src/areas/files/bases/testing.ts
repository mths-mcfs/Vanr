import { screen } from "@testing-library/react";
import type { App } from "../../../../test/app.tsx";

export async function fromMore(app: App, item: string | RegExp) {
  await app.user.click(screen.getByRole("button", { name: "More actions" }));
  await app.user.click(await screen.findByRole("menuitem", { name: item }));
}

export async function openDrawer(app: App, item: string | RegExp, title: string) {
  await fromMore(app, item);
  return screen.findByRole("dialog", { name: title });
}

export async function switchView(app: App, name: string) {
  await app.user.click(screen.getByRole("button", { name: /^View: / }));
  await app.user.click(await screen.findByRole("menuitemradio", { name }));
}

export async function newView(app: App, type: string) {
  await app.user.click(await screen.findByRole("button", { name: /^View: / }));
  await app.user.click(await screen.findByRole("menuitem", { name: type }));
}
