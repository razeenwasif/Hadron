import { focusTab, refreshTabs } from "./store";
import { tabCreate } from "./ipc";

/**
 * Open a 1-tab Burner sandbox: ephemeral private session, default container 0
 * (no shared cookie jar), WebRTC disabled, and no-referrer meta tag.
 */
export async function openBurnerTab(url?: string, background = false): Promise<number> {
  const tab = await tabCreate("browser", url, true, 0, background, false, true);
  await refreshTabs();
  if (!background) await focusTab(tab.id);
  return tab.id;
}
