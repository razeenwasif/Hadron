import { createSignal } from "solid-js";

export type ElectronStudioApp = "electron" | "scribe";

const [electronOpen, setElectronOpen] = createSignal(false);
const [electronApp, setElectronApp] = createSignal<ElectronStudioApp>("electron");

export { electronOpen, electronApp, setElectronApp };

export function openElectronStudio(app?: ElectronStudioApp): void {
  if (app) setElectronApp(app);
  setElectronOpen(true);
}

export function closeElectronStudio(): void {
  setElectronOpen(false);
}

export function toggleElectronStudio(): void {
  setElectronOpen((v) => !v);
}
