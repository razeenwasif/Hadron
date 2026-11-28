import { createSignal } from "solid-js";

export type LauncherMode = "full" | "search";

/** The launcher is up (Launcher.tsx or QuickSearch.tsx). */
export const [launcherOpen, setLauncherShown] = createSignal(false);
export const [launcherMode, setLauncherMode] = createSignal<LauncherMode>("full");
export const [newSpaceOpen, setNewSpaceOpen] = createSignal(false);
/** What its field starts with: ">" lists the commands. */
export const [launcherInitial, setLauncherInitial] = createSignal("");

let opener: (() => Promise<void>) | null = null;
/** How App opens it: a still of each page on screen goes into its card first,
 *  so the launcher floats over the page rather than an empty card. */
export const setLauncherOpener = (fn: () => Promise<void>): void => {
  opener = fn;
};

export function setLauncherOpen(on: boolean, initial = "", mode: LauncherMode = "full"): void {
  if (!on) {
    setLauncherShown(false);
    return;
  }
  setLauncherMode(mode);
  setLauncherInitial(initial);
  if (launcherOpen()) return;
  if (opener) void opener();
  else setLauncherShown(true);
}
